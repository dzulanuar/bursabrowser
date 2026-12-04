# BursaBrowser — Centralized Permission Evaluation Design

## 1. Core Design Goal

All authorization checks for browsing, searching, viewing file metadata, initiating downloads, and continuing HTTP `Range` downloads MUST pass through one centralized module: **`PermissionEvaluationService`**. No route handler or secondary service may implement independent folder/file access logic.

### Default-Deny Invariant
Access is **DENIED** unless:
1. The authenticated user's status is `active`, AND
2. The user's linked client status is `active` (and `deleted_at IS NULL`), AND
3. At least one active assignment (`client_folder_assignments`) covers the target folder or an ancestor of the target folder, AND
4. **No** active restriction (`global_status IN ('hidden', 'disabled')`, or active `folder_permissions` with `effect IN ('explicit_deny', 'hidden', 'disabled', 'revoked')`) exists on the target folder OR any ancestor along the path from the repository root down to the target folder!

---

## 2. Permission States & Precedence

Supported permission states:
1. **`EXPLICITLY_GRANTED`** — Direct active assignment on this folder (`client_folder_assignments.status = 'active'`).
2. **`INHERITED`** — No direct assignment on this folder, but an ancestor folder has an active recursive assignment (`root_recursive` or `subfolder_recursive`) and no restriction intervenes.
3. **`NOT_ASSIGNED`** — No active assignment on this folder or any ancestor.
4. **`REVOKED`** — Previously assigned or explicitly marked `revoked`; blocks access and is not restored by inherited access unless an administrator explicitly re-assigns/clears the revocation.
5. **`HIDDEN`** — Explicitly hidden (globally in `folder_registry.global_status = 'hidden'` or per-client in `folder_permissions.effect = 'hidden'`). Indistinguishable from non-existent to clients.
6. **`DISABLED`** — Explicitly disabled (globally or per-client). Blocks this folder and **all descendants** unconditionally; a child rule cannot override a disabled parent.
7. **`EXPLICITLY_DENIED`** — Client-specific explicit deny rule (`folder_permissions.effect = 'explicit_deny'`). Overrides any inherited root/parent grant.

### Strict Evaluation Precedence (Highest to Lowest)
Given a normalized repository-relative path `P` (e.g., `Client A/Internal/Reports`) with ancestor chain `A_0 = "Client A"`, `A_1 = "Client A/Internal"`, `A_2 = "Client A/Internal/Reports"`:

```text
Step 1: Account & Session Gate
  If user.status != 'active' OR client.status != 'active' OR session.revoked_at IS NOT NULL:
    -> DENY (Reason: ACCOUNT_OR_SESSION_INACTIVE)

Step 2: Filesystem Safety & Registry Sync
  Canonicalize path and verify zero symlinks/junctions/reparse points from root to target.
  Ensure every ancestor folder segment up to the parent directory of a file is resolved in-memory/DB.
  (Note: Newly created physical subfolders under an assigned root are auto-registered or evaluated dynamically by path prefix even before the next background scan!)

Step 3: Ancestor-First Restriction Walk (A_0 -> A_1 -> ... -> A_k)
  For EVERY ancestor A_i (from top-level root down to target folder A_k):
    a. Check global folder_registry status for A_i:
       - If global_status == 'disabled' -> DENY (State: DISABLED, inherited/direct)
       - If global_status == 'hidden'   -> DENY (State: HIDDEN, inherited/direct)
    b. Check active folder_permissions for A_i (both global client_id IS NULL and client_id = C):
       - If effect == 'disabled'      -> DENY (State: DISABLED)
       - If effect == 'hidden'        -> DENY (State: HIDDEN)
       - If effect == 'explicit_deny' -> DENY (State: EXPLICITLY_DENIED)
       - If effect == 'revoked'       -> DENY (State: REVOKED)

Step 4: Grant Walk (A_k -> ... -> A_0)
  a. If A_k has an active assignment in client_folder_assignments:
       -> ALLOW (State: EXPLICITLY_GRANTED)
  b. Else if any ancestor A_i (i < k) has an active assignment with scope IN ('root_recursive', 'subfolder_recursive'):
       -> ALLOW (State: INHERITED)
  c. Else:
       -> DENY (State: NOT_ASSIGNED)
```

---

## 3. Verification Against All Required Scenarios

| Scenario | How the Algorithm Resolves It | Result |
|---|---|---|
| **Root assigned (`Client A`)** | `A_0 = Client A` has active `root_recursive` assignment; no restrictions on `A_0` or `Daily`. | **ALLOW (`INHERITED`)** |
| **Individual subfolder assigned (`Daily`, `Historical`)** | `Client A/Daily` has `subfolder_recursive`. `Client A/Reports` has no assignment on `A_0` or `A_1`. | `Daily` **ALLOW**, `Reports` **DENY (`NOT_ASSIGNED`)** |
| **Multiple roots assigned (`Client A`, `Market Feed`)** | Both have active `root_recursive` rows in `client_folder_assignments` for `client_id`. | Both subtrees **ALLOW** |
| **Explicitly hidden subfolder (`Client A/Internal`)** | Root assigned, `Client A/Internal` has `hidden` rule. Step 3 catches `hidden` on `A_1` (`Internal`) and `A_1` when checking `Internal/Reports` or `Internal/secret.csv`. | **DENY (`HIDDEN`)** — invisible in listings, search, URLs |
| **Disabled parent folder** | Parent `A_i` has `disabled`. Step 3 checks `A_0..A_k` top-down, so any child/descendant hits parent's `disabled` before Step 4 grants are ever considered. Child cannot override. | **DENY (`DISABLED`)** |
| **Permission restoration** | Admin re-enables folder (deactivates `disabled` rule). Existing `client_folder_assignments` remains intact, so Step 4 immediately restores `EXPLICITLY_GRANTED` or `INHERITED`. | **ALLOW (Restored)** |
| **Revoked folder** | Revoking removes/marks `revoked` on the assignment or adds `revoked` rule. Even if an ancestor exists, Step 3 `revoked` blocks inherited access until explicitly restored/cleared by admin. | **DENY (`REVOKED`)** |
| **Dynamic new subfolder under assigned root** | `FileMaker.exe` creates `Client A/2026-12/`. Even before DB registry sync runs, prefix walk checks `A_0 = Client A` (assigned `root_recursive`), checks any DB rules on existing ancestors, and auto-registers the new directory lazily on read. | **ALLOW (`INHERITED`)** |
| **Dynamic new sibling outside assigned subfolders** | Client only has `Client A/Daily` (`subfolder_recursive`). New folder `Client A/NewDir` has no assignment on `Client A` or `Client A/NewDir`. | **DENY (`NOT_ASSIGNED`)** |
| **Cross-client isolation** | `client_id` is derived strictly from the authenticated session, never from request body/query params. Client A has no assignment to `Client B`. | **DENY (`NOT_ASSIGNED`)** |
| **Client account disabled** | Step 1 fails immediately + `ClientManagementService` revokes all `active_sessions` and `download_sessions` in the same DB transaction. | **DENY + Sessions Revoked** |

---

## 4. Virtual Namespace Resolution & Anti-Leakage Rules

### Virtual Mounts (`VirtualPathResolver`)
To support multiple roots and arbitrary individual subfolders cleanly without exposing `C:\Ftp Services\`:
- Each active assignment in `client_folder_assignments` creates a virtual top-level mount for that client (e.g., `mountId = assignment.id`, `mountName = assignment.virtual_mount_name`, pointing to `folder.repo_rel_path`).
- If a client is assigned a root `Client A` AND a specific subfolder `Shared/Indices`, their virtual root `/` displays:
  - `Client A/` (mount 1)
  - `Indices/` (mount 2 — or `Shared - Indices` if colliding)
- When the client accesses `/Client A/Daily/stock-price.txt`, the backend splits `(mountName, subPath)`:
  1. Look up the mount in the client's active assignments.
  2. Normalize `subPath` (reject `..`, null bytes, drive letters, backslashes escaped as traversal, UNC paths, trailing dots/spaces exploits on Windows).
  3. Construct `candidateRepoRelPath = mount.repo_rel_path + '/' + subPath`.
  4. Run `PermissionEvaluationService.evaluate(clientId, candidateRepoRelPath)`.
  5. Run `FilesystemService.resolveSafePath(candidateRepoRelPath)` (checks realpath boundary & reparse points).
  6. If `evaluate()` denies for *any* reason (`NOT_ASSIGNED`, `HIDDEN`, `DISABLED`, `EXPLICITLY_DENIED`, `REVOKED`), return a uniform **`404 Not Found`** (or generic `403/404` policy configured so hidden/disabled folders never confirm their existence!).
  7. Log `hidden_folder_attempt` / `disabled_folder_attempt` / `unauthorized_access` in `audit.file_activity_logs` and `audit.security_events`.

---

## 5. Admin Permission Preview Engine

Before an administrator commits changes in the Folder Management Tree UI:
- Endpoint `POST /api/admin/clients/:clientId/permissions/preview` accepts proposed edits (`assignmentsToAdd`, `assignmentsToRevoke`, `rulesToSet`).
- `PermissionEvaluationService.simulate(clientId, proposedMutations)` runs the exact same precedence engine against an in-memory overlay of the proposed rules (without mutating PostgreSQL), returning for every node in the tree:
  - `previousState` (e.g., `INHERITED`)
  - `proposedState` (e.g., `HIDDEN`)
  - `previousAccessible: boolean`
  - `proposedAccessible: boolean`
  - `affectedDescendantCount` & `changed: boolean`
- The UI displays clear diff badges (`+ Access Granted`, `- Access Revoked`, `⛔ Hidden`, `🚫 Disabled`) before saving.
