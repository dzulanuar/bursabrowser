# BursaBrowser — API Endpoint Specification

## 1. API Conventions

- **Base URL:** `/api/v1`
- **Content-Type:** `application/json; charset=utf-8` (except streaming file downloads).
- **Authentication:** `HttpOnly`, `Secure`, `SameSite=Lax` session cookie (`bb_session`) + CSRF header (`X-CSRF-Token`) required on all state-changing (`POST`, `PUT`, `PATCH`, `DELETE`) requests.
- **Request Correlation:** Every request receives/propagates `X-Request-Id` (UUIDv4) used in all audit & activity logs.
- **Timestamps:** Stored & returned in ISO-8601 UTC (`2026-12-03T14:00:00.000Z`); frontend formats to `Asia/Kuala_Lumpur` (UTC+8) for display alongside UTC tooltip/export option.
- **Error Envelope:**
```json
{
  "error": {
    "code": "RESOURCE_NOT_FOUND",
    "message": "The requested resource does not exist or is unavailable.",
    "requestId": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```
*(Generic messages are returned to clients whenever a folder is hidden, disabled, unassigned, or cross-client to prevent resource enumeration.)*

---

## 2. Health & System Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/api/v1/health` | Public (minimal) / Detailed for Admin | Liveness + DB connectivity + `C:\Ftp Services\` read-accessibility check. Public response exposes only `{ status, timestamp }` (no physical paths). |

---

## 3. Authentication & Profile Endpoints (`/api/v1/auth`)

| Method | Path | Role | Description |
|---|---|---|---|
| `POST` | `/api/v1/auth/login` | Public | Authenticates username/email + password (Argon2id), sets session cookie + CSRF token. Enforces rate limit & account lockout. Logs to `authentication_logs`. |
| `POST` | `/api/v1/auth/logout` | Any Authenticated | Revokes current session, clears cookie, logs `logout`. |
| `GET` | `/api/v1/auth/me` | Any Authenticated | Returns current user, role, `mustChangePassword`, client profile (if client), and fresh CSRF token. |
| `POST` | `/api/v1/auth/change-password` | Any Authenticated | Verifies current password, updates Argon2id hash, clears `must_change_password`, optionally revokes other active sessions. |

---

## 4. Client Portal Endpoints (`/api/v1/portal`)

Strictly accessible to `client` role (and previewable via read-only impersonation check only if explicitly enabled—better: **client endpoints strictly bind `clientId = req.auth.clientId`**).

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/v1/portal/dashboard` | Returns company name, welcome summary, top-level virtual mounts, and recent downloads for the authenticated client. |
| `GET` | `/api/v1/portal/tree` | Returns authorized virtual folder tree (strictly omitting `hidden`, `disabled`, `revoked`, `explicit_deny`, `not_assigned` nodes). |
| `GET` | `/api/v1/portal/browse` | Query: `mountId`, `path` (virtual subpath), `page`, `pageSize`, `sortBy` (`name` \| `size` \| `modifiedAt`), `sortDir` (`asc` \| `desc`). Returns breadcrumb, authorized subfolders, and completed files (excluding active-write/temp files). Logs `folder_opened` / `folder_listed`. |
| `GET` | `/api/v1/portal/search` | Query: `q`, `mountId` (optional), `page`, `pageSize`. Searches **only** within authorized subtrees via `PermissionEvaluationService`. Logs `file_searched`. |
| `GET` | `/api/v1/portal/files/details` | Query: `mountId`, `path`. Returns file name, extension, size, MIME/type, `modifiedAt`, `isReadyForDownload`, checksum/etag (if cached/small), never physical path. Logs `file_details_viewed`. |
| `POST` | `/api/v1/portal/downloads/initiate` | Body: `{ mountId, path }`. Re-evaluates permission + file readiness, creates short-lived `download_session` bound to current `active_session`, logs `download_requested`, returns `{ downloadSessionId, downloadUrl, fileName, fileSize }`. |
| `GET` | `/api/v1/portal/downloads/:downloadSessionId/stream` | Supports `Range: bytes=start-end` (`206 Partial Content` & `200 OK`). Re-verifies active session, client status, and `PermissionEvaluationService` on **every** request/chunk resume. Tracks bytes transferred and logs `started` -> `completed` / `interrupted` / `failed` / `rejected`. |
| `GET` | `/api/v1/portal/downloads/history` | Paginated download history strictly for `req.auth.clientId`. |

---

## 5. Administrator & Super-Admin Endpoints (`/api/v1/admin`)

Protected by `AuthorizationService` (`admin` or `super_admin` + granular capability checks).

### 5.1 Dashboard & Repository Overview
| Method | Path | Role | Description |
|---|---|---|---|
| `GET` | `/api/v1/admin/dashboard/summary` | Admin+ | Client counts (total/active/suspended/locked), assigned roots/subfolders, total files & storage, recent logins, downloads, admin actions, security alerts, failed logins. |
| `GET` | `/api/v1/admin/repository/tree` | Admin+ | Full physical repository tree from `C:\Ftp Services\` synced with `folder_registry` (`global_status`, `exists_on_disk`). |
| `POST` | `/api/v1/admin/repository/scan` | Admin+ | Triggers immediate controlled incremental sync of `folder_registry` against `C:\Ftp Services\`. |
| `GET` | `/api/v1/admin/repository/browse` | Admin+ | Browse repository folders/files with administrative visibility (showing `hidden`/`disabled` badges). |

### 5.2 Client Management (`/api/v1/admin/clients`)
| Method | Path | Role | Description |
|---|---|---|---|
| `GET` | `/api/v1/admin/clients` | Admin+ | Search/filter/paginate clients by status, name, code. |
| `POST` | `/api/v1/admin/clients` | Admin+ | Create client + primary client user (Argon2id hash, optional `mustChangePassword`). Audited. |
| `GET` | `/api/v1/admin/clients/:clientId` | Admin+ | Client profile, folder assignments summary, active sessions count, recent activity. |
| `PATCH` | `/api/v1/admin/clients/:clientId` | Admin+ | Edit company name, contact, email, remarks. Audited with before/after diff. |
| `POST` | `/api/v1/admin/clients/:clientId/status` | Admin+ | Set status (`active`, `suspended`, `disabled`, `locked`). Disabling/suspending/locking immediately revokes all active & download sessions in transaction. Audited. |
| `POST` | `/api/v1/admin/clients/:clientId/reset-password` | Admin+ | Set temporary password or generate reset, optionally set `mustChangePassword = true` and revoke sessions. Audited (never logs password). |
| `POST` | `/api/v1/admin/clients/:clientId/revoke-sessions` | Admin+ | Immediately revokes all active sessions for client. Audited. |
| `DELETE` | `/api/v1/admin/clients/:clientId` | Super Admin (or authorized Admin) | Soft-deletes client, revokes all sessions & active assignments, **preserves all historical audit records**. Audited. |

### 5.3 Folder & Permission Management (`/api/v1/admin/folders` & `/api/v1/admin/clients/:clientId/permissions`)
| Method | Path | Role | Description |
|---|---|---|---|
| `GET` | `/api/v1/admin/clients/:clientId/folder-tree` | Admin+ | Returns full folder tree annotated with effective permission state (`EXPLICITLY_GRANTED`, `INHERITED`, `EXPLICITLY_DENIED`, `HIDDEN`, `DISABLED`, `REVOKED`, `NOT_ASSIGNED`) and source rule. |
| `POST` | `/api/v1/admin/clients/:clientId/permissions/preview` | Admin+ | Dry-run simulation of proposed assignment/restriction changes, returning node-by-node before/after access diff. |
| `PUT` | `/api/v1/admin/clients/:clientId/permissions` | Admin+ | Atomically applies root/subfolder assignments, revocations, and client-specific `hidden`/`disabled`/`explicit_deny` rules; invalidates caches & conflicting download sessions; writes `admin_audit_logs`. |
| `PATCH` | `/api/v1/admin/folders/:folderId/global-status` | Admin+ | Globally set folder `active`, `hidden`, or `disabled` (applies across all clients; disabled parent blocks all descendants). Audited. |

### 5.4 Administrator Management & Settings (Super Admin Only)
| Method | Path | Role | Description |
|---|---|---|---|
| `GET` | `/api/v1/admin/administrators` | Super Admin | List `super_admin` and `admin` accounts and capabilities. |
| `POST` | `/api/v1/admin/administrators` | Super Admin | Create administrator with explicit capability flags. Audited. |
| `PATCH` | `/api/v1/admin/administrators/:userId` | Super Admin | Update admin role/capabilities/status; revokes sessions if disabled. Audited. |
| `POST` | `/api/v1/admin/administrators/:userId/revoke-sessions` | Super Admin | Force-revoke admin sessions. Audited. |
| `GET` | `/api/v1/admin/settings` | Super Admin | Read system & security policies (lockout thresholds, session TTL, settle window `FILE_SETTLE_MS`, retention days). |
| `PUT` | `/api/v1/admin/settings` | Super Admin | Update system settings. Audited with before/after diff. |

### 5.5 Logs, Security Events & Audit Trail (`/api/v1/admin/logs`)
| Method | Path | Role | Description |
|---|---|---|---|
| `GET` | `/api/v1/admin/logs/authentication` | Admin+ (scoped) / Super Admin | Filterable by client, username, eventType, IP, date range. |
| `GET` | `/api/v1/admin/logs/downloads` | Admin+ / Super Admin | Filterable by client, username, folder, fileName, status, IP, date range. |
| `GET` | `/api/v1/admin/logs/file-activity` | Admin+ / Super Admin | Filterable by client, username, activityType, path, result, IP, date range. |
| `GET` | `/api/v1/admin/logs/security-events` | Super Admin (or authorized Admin) | Filterable by severity, eventType, IP, date range. |
| `GET` | `/api/v1/admin/logs/audit-trail` | Super Admin (or `audit.view` Admin) | Filterable by acting admin, action, affected client, resource, date range. |
| `GET` | `/api/v1/admin/logs/audit-trail/verify` | Super Admin | Verifies SHA-256 hash chain integrity across `audit.admin_audit_logs`, returning `{ valid, totalChecked, brokenAtSeqNo }`. |
| `GET` | `/api/v1/admin/logs/export` | Super Admin (or `audit.export` Admin) | Exports filtered `audit-trail`, `downloads`, `authentication`, `file-activity`, or `security-events` as RFC 4180 CSV with UTC + `Asia/Kuala_Lumpur` timestamps. |
