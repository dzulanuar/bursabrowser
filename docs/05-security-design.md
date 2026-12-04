# BursaBrowser — Security Design Document

## 1. Threat Model & Security Objectives

BursaBrowser distributes sensitive financial data produced by `FileMaker.exe` and `PriceDownloader.exe` under `C:\Ftp Services\` to external clients. Primary threats mitigated:
1. **Unauthorized Data Disclosure:** Cross-client access, hidden/disabled folder discovery, URL/API parameter tampering, path traversal (`..\`, `../`, encoded `%2e%2e`, UNC paths, NTFS alternate data streams `::$DATA`, junctions/symlinks).
2. **Source File Tampering / Process Interference:** Accidental write, delete, rename, or exclusive locking of files produced by `FileMaker.exe` or `PriceDownloader.exe`.
3. **Authentication & Session Compromise:** Credential stuffing, brute force, session fixation, CSRF, XSS token theft.
4. **Audit Evidence Tampering:** Compromised app DB user or rogue administrator modifying or deleting historical audit trails.

---

## 2. Authentication, Sessions & Cryptography

- **Password Hashing:** `argon2id` (memoryCost = 65536 KiB / 64 MiB, timeCost = 3, parallelism = 1; minimum 12-char password policy configurable by Super Admin).
- **Session Management:**
  - Server-side sessions stored in `app.active_sessions`.
  - Browser receives an opaque 256-bit random token (`crypto.randomBytes(32).toString('hex')`) in cookie `bb_session` (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`).
  - Database stores only `SHA-256(token)` (`session_token_hash`). Even a DB read leak cannot replay active sessions.
  - Session ID is rotated upon login and password change.
  - Absolute timeout (e.g., 12h) and idle timeout (e.g., 30m), configurable in `system_settings`.
  - Immediate revocation when client/user is disabled, suspended, locked, deleted, or admin clicks *Revoke Sessions*.
- **CSRF Protection:** Synchronizer token pattern—server ties a per-session CSRF secret to `active_sessions`, exposes signed/derived token via `GET /api/v1/auth/me` (or non-HttpOnly `bb_csrf` double-submit paired with server-side session secret check), and requires `X-CSRF-Token` on all mutating endpoints.
- **Rate Limiting & Brute-Force Lockout:**
  - Per-IP and per-(IP + username) sliding-window rate limits on `/api/v1/auth/login` and `/api/v1/portal/downloads/*`.
  - Progressive account lockout (e.g., 5 consecutive failures -> 15 min lock + `account_locked` auth log + `brute_force_lockout` security event).

---

## 3. Windows Filesystem & Path Security (`FilesystemService`)

Every filesystem access goes through a strict 7-stage guard:

1. **No Client-Supplied Physical Paths:** Clients pass only `(mountId, virtualSubPath)`. Drive letters (`C:`), UNC prefixes (`\\server\share`), and colon-containing segments (blocking Windows ADS like `file.txt::$DATA` or `CON`/`NUL`/`PRN` reserved device names) are immediately rejected and logged as `path_traversal_attempt`.
2. **Lexical Normalization & Segment Validation:**
   - Reject null bytes (`\0`), control characters, backslashes/slashes attempting escape, `.` / `..` segments, and Windows trailing-dot/space ambiguity (`folder.` or `folder `).
   - Decode URI components once strictly before validation; reject double-encoded `%252e` traversal patterns.
3. **Canonical Root Containment:**
   - Resolve `repoRootReal = fs.realpathSync.native(REPO_ROOT)` at startup.
   - Construct target path inside `repoRootReal`.
4. **Symlink, Junction & Reparse Point Protection (Every Path Segment!):**
   - Walk every directory component from `REPO_ROOT` down to the target file using `fs.lstat()` (Node `lstat` inspects the link/reparse point itself without following it!).
   - Reject if `stats.isSymbolicLink()` is true, OR on Windows if `FILE_ATTRIBUTE_REPARSE_POINT` (`0x400`) is detected (via `fs.lstat` + `fs.realpathSync.native` prefix verification: if `realpath(segment) !== expectedSegmentPath`, it is a symlink/junction/mount-point!).
   - Log any violation as `critical` `symlink_reparse_blocked` in `audit.security_events`.
5. **Read-Only Access Enforcement:**
   - Application uses only `fs.promises.opendir`, `fs.promises.readdir`, `fs.promises.lstat`, `fs.promises.stat`, and `fs.createReadStream(path, { flags: 'r' })`. Zero write/unlink/rename/chmod APIs exist anywhere in `FilesystemService`.
   - Windows deployment runs under dedicated local/domain service account `svc_bursabrowser` granted **only** `Read & Execute` NTFS ACL on `C:\Ftp Services\`, with explicit denial/absence of `Write`, `Modify`, `Delete`.
6. **FileMaker.exe / PriceDownloader.exe Concurrent Write Safety:**
   - Ignore temporary/staging filenames (`*.tmp`, `*.part`, `*.partial`, `~$*`, `*.lock`).
   - Check `mtimeMs` quiescence window (`now - mtimeMs >= FILE_SETTLE_MS`) and non-exclusive read probe before marking a file downloadable.
   - Verify `(size, mtimeMs)` consistency at download start and handle read errors cleanly without locking out writers.

---

## 4. Backend Authorization & Anti-Enumeration

- **Default-Deny Middleware:** Every `/api/v1/portal/*` and `/api/v1/admin/*` route requires an authenticated valid session and explicit role/capability assertion before executing any handler logic.
- **No IDOR:** Client routes derive `clientId` solely from `session.clientId`. Any attempt by a client to hit `/api/v1/admin/*` returns `403 Forbidden` and logs a `security_events` alert.
- **Hidden / Disabled / Unassigned Indistinguishability:** When a client requests a path that is hidden, disabled, unassigned, or non-existent, the HTTP response is identically `404 Not Found` with generic message `"The requested resource does not exist or is unavailable."` while the internal `audit.file_activity_logs` and `audit.security_events` record the exact reason (`hidden_folder_attempt`, `disabled_folder_attempt`, `unauthorized_access`).

---

## 5. HTTP Security Headers & Input/Output Protection

- Strict `Content-Security-Policy` (no inline unsafe scripts), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Strict-Transport-Security` (when HTTPS enabled).
- Parameterized SQL queries (`pg` prepared statements / bound `$1, $2` parameters everywhere — zero string concatenation in SQL).
- Strict schema validation (`zod` / Fastify JSON schema) on every query/body/param.
- `Content-Disposition: attachment; filename="..."` (RFC 5987 sanitized filename) + `X-Content-Type-Options: nosniff` on all file downloads so browsers never execute downloaded HTML/SVG/JS inline.
- Sensitive fields (`password`, `passwordHash`, `sessionToken`, `csrfSecret`) are redacted from Pino HTTP logs and excluded from all audit `previous_value` / `new_value` payloads.

---

## 6. Independent Audit Integrity & Tamper Evidence

1. **Dedicated Schema & Restricted DB Account:**
   - `bursa_app` holds only `SELECT, INSERT` on `audit.*` tables.
   - `UPDATE`, `DELETE`, and `TRUNCATE` are revoked from `bursa_app` and `PUBLIC` on `audit.*`.
   - PostgreSQL `BEFORE UPDATE OR DELETE` trigger (`audit.prevent_audit_mutation()`) blocks any modification attempt even by table owners unless an emergency superuser DDL maintenance script explicitly disables triggers (which itself is outside normal operation).
2. **Cryptographic Hash Chaining (`audit.admin_audit_logs`):**
   - Each insert acquires `pg_advisory_xact_lock` on a fixed lock key inside a `SERIALIZABLE`/`READ COMMITTED` transaction, reads the latest `seq_no` and `record_hash` as `prev_hash`, computes `record_hash = SHA-256(...)`, and inserts the new row.
   - Verification endpoint (`GET /api/v1/admin/logs/audit-trail/verify`) recomputes hashes sequentially across the chain to prove zero deletions, insertions, or edits.
3. **Timezone & Retention Discipline:**
   - All `TIMESTAMPTZ` columns store UTC.
   - UI and CSV exports render `Asia/Kuala_Lumpur` (`UTC+08:00`) alongside UTC ISO strings.
   - Retention policy settings govern scheduled **cold-archive export** (by Super Admin/external backup job) rather than allowing `bursa_app` to delete records.
