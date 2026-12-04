# BursaBrowser — Database Entity Relationship Design

## 1. Schema Separation & Database Roles

PostgreSQL is divided into two schemas to enforce **Principle 5 (Independent Audit Protection)**:

1. **`app` schema:** Operational entities (users, clients, folder registry, permissions, active sessions, settings).
2. **`audit` schema:** Immutable historical logs (`authentication_logs`, `download_logs`, `file_activity_logs`, `admin_audit_logs`, `security_events`).

### Database Roles (Least Privilege)
| DB Role | `app.*` Privileges | `audit.*` Privileges | Purpose |
|---|---|---|---|
| `bursa_migrator` | `ALL` (migrations only) | `ALL` (DDL migrations only) | Used strictly during schema deployment/upgrades. |
| `bursa_app` | `SELECT, INSERT, UPDATE, DELETE` | `SELECT, INSERT` (**NO `UPDATE`, NO `DELETE`, NO `TRUNCATE`**) | Normal application runtime connection pool. |
| `bursa_audit_writer` | `NONE` | `SELECT, INSERT` (via `SECURITY DEFINER` or dedicated pool with serialized advisory lock for hash chaining) | Dedicated connection for tamper-evident audit writes. |
| `bursa_audit_reader` | `NONE` | `SELECT` | Read-only audit export / external SIEM backup account. |

PostgreSQL `BEFORE UPDATE OR DELETE` triggers on all `audit.*` tables unconditionally raise an exception (`audit_immutable_violation`) as defense-in-depth, even against privileged mistakes.

---

## 2. Entity Relationship Diagram

```mermaid
erDiagram
    roles ||--o{ users : "assigned"
    users ||--o| clients : "primary_or_linked_accounts"
    clients ||--o{ client_users : "has_members"
    users ||--o{ client_users : "links_to"
    users ||--o{ active_sessions : "owns"
    clients ||--o{ active_sessions : "scoped_to"

    folder_registry ||--o{ folder_registry : "parent_of"
    clients ||--o{ client_folder_assignments : "assigned_to"
    folder_registry ||--o{ client_folder_assignments : "targets"
    users ||--o{ client_folder_assignments : "granted_by"

    clients ||--o{ folder_permissions : "scoped_rule_for"
    folder_registry ||--o{ folder_permissions : "rule_on"
    users ||--o{ folder_permissions : "modified_by"

    clients ||--o{ download_sessions : "authorized_for"
    users ||--o{ download_sessions : "initiated_by"
    folder_registry ||--o{ download_sessions : "within"

    roles ||--o{ role_permissions : "grants"
    permissions ||--o{ role_permissions : "defined_by"
```

---

## 3. Core Tables (`app` Schema)

### 3.1 `app.roles` & `app.permissions` & `app.role_permissions`
- **`app.roles`**:
  - `id` (`UUID` PK)
  - `name` (`VARCHAR(50)` UNIQUE: `super_admin`, `admin`, `client`)
  - `description` (`TEXT`)
  - `created_at` (`TIMESTAMPTZ` NOT NULL DEFAULT `NOW()`)
- **`app.permissions`**:
  - `id` (`UUID` PK)
  - `code` (`VARCHAR(100)` UNIQUE, e.g., `clients.manage`, `folders.assign`, `folders.hide`, `audit.view`, `audit.export`, `admins.manage`, `settings.manage`, `files.browse`, `files.download`)
  - `description` (`TEXT`)
- **`app.role_permissions`**:
  - `role_id` (`UUID` FK -> `app.roles.id`)
  - `permission_id` (`UUID` FK -> `app.permissions.id`)
  - PK `(role_id, permission_id)`

### 3.2 `app.users`
Stores all login identities (Super Admins, Admins, Client Users).
- `id` (`UUID` PK)
- `username` (`CITEXT` UNIQUE NOT NULL)
- `email` (`CITEXT` UNIQUE NOT NULL)
- `password_hash` (`TEXT` NOT NULL — Argon2id PHC string)
- `role_id` (`UUID` FK -> `app.roles.id` NOT NULL)
- `full_name` (`VARCHAR(150)` NOT NULL)
- `status` (`VARCHAR(20)` NOT NULL CHECK IN `('active', 'suspended', 'disabled', 'locked')`)
- `must_change_password` (`BOOLEAN` NOT NULL DEFAULT `FALSE`)
- `failed_login_attempts` (`INTEGER` NOT NULL DEFAULT `0`)
- `locked_until` (`TIMESTAMPTZ` NULL)
- `last_login_at` (`TIMESTAMPTZ` NULL)
- `last_activity_at` (`TIMESTAMPTZ` NULL)
- `admin_capabilities` (`JSONB` NOT NULL DEFAULT `'{}'` — fine-grained capability flags for `admin` role, e.g. `can_manage_clients`, `can_assign_folders`, `can_view_audit`, `scoped_client_ids`)
- `deleted_at` (`TIMESTAMPTZ` NULL — soft delete)
- `created_at`, `updated_at` (`TIMESTAMPTZ` NOT NULL)

### 3.3 `app.clients` & `app.client_users`
Separates the **Client Organization** from login accounts (supporting 1-to-1 today and multiple client logins per organization cleanly).
- **`app.clients`**:
  - `id` (`UUID` PK)
  - `client_code` (`VARCHAR(50)` UNIQUE NOT NULL — e.g. `CL-0001`)
  - `company_name` (`VARCHAR(200)` NOT NULL)
  - `contact_person` (`VARCHAR(150)` NOT NULL)
  - `email` (`CITEXT` NOT NULL)
  - `status` (`VARCHAR(20)` NOT NULL CHECK IN `('active', 'suspended', 'disabled', 'locked')`)
  - `remarks` (`TEXT` NULL)
  - `last_login_at` (`TIMESTAMPTZ` NULL)
  - `last_activity_at` (`TIMESTAMPTZ` NULL)
  - `created_by` (`UUID` FK -> `app.users.id`)
  - `deleted_at` (`TIMESTAMPTZ` NULL — soft delete; audit rows keep `client_id` & snapshot metadata)
  - `created_at`, `updated_at` (`TIMESTAMPTZ` NOT NULL)
- **`app.client_users`**:
  - `id` (`UUID` PK)
  - `client_id` (`UUID` FK -> `app.clients.id` NOT NULL)
  - `user_id` (`UUID` FK -> `app.users.id` UNIQUE NOT NULL)
  - `is_primary` (`BOOLEAN` NOT NULL DEFAULT `TRUE`)
  - `created_at` (`TIMESTAMPTZ` NOT NULL)

### 3.4 `app.folder_registry`
Mirrors discovered physical directories under `C:\Ftp Services\` without storing files or duplicating data.
- `id` (`UUID` PK)
- `parent_id` (`UUID` FK -> `app.folder_registry.id` NULL)
- `repo_rel_path` (`TEXT` UNIQUE NOT NULL — normalized relative path with forward slashes, e.g., `Client A`, `Client A/Daily`, case-preserving with unique case-insensitive index `LOWER(repo_rel_path)` for Windows NTFS!)
- `name` (`VARCHAR(255)` NOT NULL)
- `depth` (`INTEGER` NOT NULL — `0` for top-level roots under `C:\Ftp Services\`)
- `is_root` (`BOOLEAN` NOT NULL GENERATED/MAINTAINED `depth = 0`)
- `global_status` (`VARCHAR(20)` NOT NULL DEFAULT `'active'` CHECK IN `('active', 'hidden', 'disabled')`)
- `exists_on_disk` (`BOOLEAN` NOT NULL DEFAULT `TRUE`)
- `last_seen_at` (`TIMESTAMPTZ` NOT NULL)
- `created_at`, `updated_at` (`TIMESTAMPTZ` NOT NULL)

> **Windows NTFS Case-Insensitivity Safeguard:** Because Windows NTFS paths are case-insensitive (`Client A/Internal` == `client a/internal`), `folder_registry` enforces a unique index on `LOWER(repo_rel_path)` and all path lookups normalize/resolve canonical disk casing before comparison.

### 3.5 `app.client_folder_assignments`
Explicit positive grants linking a client to one or more roots or individual subfolders.
- `id` (`UUID` PK)
- `client_id` (`UUID` FK -> `app.clients.id` NOT NULL)
- `folder_id` (`UUID` FK -> `app.folder_registry.id` NOT NULL)
- `assignment_scope` (`VARCHAR(20)` NOT NULL CHECK IN `('root_recursive', 'subfolder_recursive', 'folder_only')`)
  - `root_recursive`: root folder + all existing & future descendants
  - `subfolder_recursive`: assigned subfolder + its descendants
  - `folder_only`: strictly that folder (optional future granularity; default for subfolder assignment is `subfolder_recursive` or configurable)
- `virtual_mount_name` (`VARCHAR(255)` NOT NULL — virtual display name shown to client)
- `status` (`VARCHAR(20)` NOT NULL DEFAULT `'active'` CHECK IN `('active', 'revoked')`)
- `assigned_by` (`UUID` FK -> `app.users.id` NOT NULL)
- `revoked_by` (`UUID` FK -> `app.users.id` NULL)
- `assigned_at` (`TIMESTAMPTZ` NOT NULL DEFAULT `NOW()`)
- `revoked_at` (`TIMESTAMPTZ` NULL)
- Partial unique index: `UNIQUE (client_id, folder_id) WHERE status = 'active'`

### 3.6 `app.folder_permissions`
Per-client (and optionally global) explicit restrictions or overrides on specific folders (`hidden`, `disabled`, `explicit_deny`, `revoked`).
- `id` (`UUID` PK)
- `client_id` (`UUID` FK -> `app.clients.id` NULL — `NULL` means global restriction across all clients, non-null means client-specific rule)
- `folder_id` (`UUID` FK -> `app.folder_registry.id` NOT NULL)
- `effect` (`VARCHAR(30)` NOT NULL CHECK IN `('explicit_deny', 'hidden', 'disabled', 'revoked')`)
- `reason` (`TEXT` NULL)
- `is_active` (`BOOLEAN` NOT NULL DEFAULT `TRUE`)
- `created_by` (`UUID` FK -> `app.users.id` NOT NULL)
- `updated_by` (`UUID` FK -> `app.users.id` NOT NULL)
- `created_at`, `updated_at` (`TIMESTAMPTZ` NOT NULL)
- Partial unique index on `(COALESCE(client_id, '00000000-0000-0000-0000-000000000000'::uuid), folder_id, effect) WHERE is_active = TRUE`

### 3.7 `app.active_sessions` & `app.download_sessions` & `app.system_settings`
- **`app.active_sessions`**:
  - `id` (`UUID` PK)
  - `user_id` (`UUID` FK -> `app.users.id` NOT NULL)
  - `client_id` (`UUID` FK -> `app.clients.id` NULL)
  - `session_token_hash` (`CHAR(64)` UNIQUE NOT NULL — SHA-256 of opaque cookie token; never store raw token)
  - `csrf_secret_hash` (`CHAR(64)` NOT NULL)
  - `ip_address` (`INET` NOT NULL)
  - `user_agent` (`TEXT` NOT NULL)
  - `expires_at` (`TIMESTAMPTZ` NOT NULL)
  - `revoked_at` (`TIMESTAMPTZ` NULL)
  - `revoked_reason` (`VARCHAR(100)` NULL)
  - `last_seen_at` (`TIMESTAMPTZ` NOT NULL)
  - `created_at` (`TIMESTAMPTZ` NOT NULL)
- **`app.download_sessions`**:
  - `id` (`UUID` PK)
  - `session_id` (`UUID` FK -> `app.active_sessions.id` NOT NULL)
  - `client_id` (`UUID` FK -> `app.clients.id` NOT NULL)
  - `user_id` (`UUID` FK -> `app.users.id` NOT NULL)
  - `repo_rel_path` (`TEXT` NOT NULL)
  - `virtual_path` (`TEXT` NOT NULL)
  - `expected_size` (`BIGINT` NOT NULL)
  - `expected_mtime_ms` (`BIGINT` NOT NULL)
  - `expires_at` (`TIMESTAMPTZ` NOT NULL — short-lived, e.g., 15 mins; re-evaluated on every Range request)
  - `revoked_at` (`TIMESTAMPTZ` NULL)
  - `created_at` (`TIMESTAMPTZ` NOT NULL)
- **`app.system_settings`**:
  - `key` (`VARCHAR(100)` PK)
  - `value` (`JSONB` NOT NULL)
  - `description` (`TEXT`)
  - `updated_by` (`UUID` FK -> `app.users.id`)
  - `updated_at` (`TIMESTAMPTZ` NOT NULL)

---

## 4. Immutable Audit & Activity Tables (`audit` Schema)

Note: Foreign keys from `audit.*` to `app.*` are intentionally **omitted** (storing immutable `client_id`, `user_id`, `client_code_snapshot`, `username_snapshot`, `company_name_snapshot` instead) so hard/soft deletion or archival in `app` can never cascade or block audit retention!

### 4.1 `audit.authentication_logs`
- `id` (`BIGSERIAL` PK)
- `event_time` (`TIMESTAMPTZ` NOT NULL DEFAULT `NOW()` — stored in UTC)
- `event_type` (`VARCHAR(40)` NOT NULL — `login_success`, `login_failed`, `logout`, `password_changed`, `password_reset`, `account_locked`, `account_suspended`, `session_expired`, `session_revoked`)
- `user_id` (`UUID` NULL)
- `client_id` (`UUID` NULL)
- `username_attempted` (`VARCHAR(150)` NOT NULL)
- `role_name` (`VARCHAR(50)` NULL)
- `session_id` (`UUID` NULL)
- `source_ip` (`INET` NOT NULL)
- `user_agent` (`TEXT` NOT NULL)
- `request_id` (`UUID` NOT NULL)
- `details` (`JSONB` NOT NULL DEFAULT `'{}'`)

### 4.2 `audit.download_logs`
- `id` (`BIGSERIAL` PK)
- `event_time` (`TIMESTAMPTZ` NOT NULL DEFAULT `NOW()`)
- `download_session_id` (`UUID` NULL)
- `client_id` (`UUID` NOT NULL)
- `user_id` (`UUID` NOT NULL)
- `username` (`VARCHAR(150)` NOT NULL)
- `file_name` (`VARCHAR(255)` NOT NULL)
- `virtual_file_path` (`TEXT` NOT NULL)
- `repo_rel_path` (`TEXT` NOT NULL — internal admin/audit reference only; never returned to clients)
- `file_size` (`BIGINT` NULL)
- `range_header` (`VARCHAR(100)` NULL)
- `bytes_transferred` (`BIGINT` NOT NULL DEFAULT `0`)
- `status` (`VARCHAR(30)` NOT NULL CHECK IN `('requested', 'started', 'completed', 'interrupted', 'failed', 'rejected')`)
- `failure_reason` (`TEXT` NULL)
- `requested_at` (`TIMESTAMPTZ` NOT NULL)
- `started_at` (`TIMESTAMPTZ` NULL)
- `completed_at` (`TIMESTAMPTZ` NULL)
- `client_ip` (`INET` NOT NULL)
- `user_agent` (`TEXT` NOT NULL)
- `session_id` (`UUID` NOT NULL)
- `request_id` (`UUID` NOT NULL)

### 4.3 `audit.file_activity_logs`
- `id` (`BIGSERIAL` PK)
- `event_time` (`TIMESTAMPTZ` NOT NULL DEFAULT `NOW()`)
- `activity_type` (`VARCHAR(50)` NOT NULL — `folder_opened`, `folder_listed`, `file_details_viewed`, `file_searched`, `download_requested`, `download_started`, `download_completed`, `download_interrupted`, `unauthorized_access`, `hidden_folder_attempt`, `disabled_folder_attempt`)
- `client_id` (`UUID` NULL)
- `user_id` (`UUID` NULL)
- `username` (`VARCHAR(150)` NOT NULL)
- `virtual_path` (`TEXT` NULL)
- `target_repo_rel_path` (`TEXT` NULL)
- `search_query` (`TEXT` NULL)
- `result` (`VARCHAR(20)` NOT NULL CHECK IN `('allowed', 'denied', 'error')`)
- `source_ip` (`INET` NOT NULL)
- `user_agent` (`TEXT` NOT NULL)
- `session_id` (`UUID` NULL)
- `request_id` (`UUID` NOT NULL)
- `metadata` (`JSONB` NOT NULL DEFAULT `'{}'`)

### 4.4 `audit.admin_audit_logs` (Hash-Chained)
- `id` (`BIGSERIAL` PK)
- `seq_no` (`BIGINT` UNIQUE NOT NULL — monotonic sequence locked on insert)
- `event_time` (`TIMESTAMPTZ` NOT NULL DEFAULT `NOW()`)
- `acting_user_id` (`UUID` NOT NULL)
- `acting_username` (`VARCHAR(150)` NOT NULL)
- `acting_role` (`VARCHAR(50)` NOT NULL)
- `action` (`VARCHAR(60)` NOT NULL — `client_created`, `client_updated`, `client_disabled`, `client_suspended`, `client_deleted`, `root_assigned`, `root_revoked`, `subfolder_assigned`, `subfolder_revoked`, `folder_hidden`, `folder_unhidden`, `folder_enabled`, `folder_disabled`, `permissions_modified`, `admin_created`, `admin_modified`, `config_changed`)
- `affected_client_id` (`UUID` NULL)
- `affected_client_name` (`VARCHAR(200)` NULL)
- `affected_resource` (`TEXT` NOT NULL)
- `previous_value` (`JSONB` NULL)
- `new_value` (`JSONB` NULL)
- `source_ip` (`INET` NOT NULL)
- `result` (`VARCHAR(20)` NOT NULL CHECK IN `('success', 'failure', 'denied')`)
- `request_id` (`UUID` NOT NULL)
- `prev_hash` (`CHAR(64)` NOT NULL — `'0'.repeat(64)` for genesis record)
- `record_hash` (`CHAR(64)` NOT NULL — `SHA-256(seq_no | event_time | acting_user_id | action | affected_resource | canonical_json(prev) | canonical_json(new) | result | prev_hash)`)

### 4.5 `audit.security_events`
- `id` (`BIGSERIAL` PK)
- `event_time` (`TIMESTAMPTZ` NOT NULL DEFAULT `NOW()`)
- `severity` (`VARCHAR(20)` NOT NULL CHECK IN `('low', 'medium', 'high', 'critical')`)
- `event_type` (`VARCHAR(60)` NOT NULL — `path_traversal_attempt`, `symlink_reparse_blocked`, `cross_client_access_attempt`, `hidden_folder_probe`, `disabled_folder_probe`, `brute_force_lockout`, `csrf_validation_failed`, `rate_limit_exceeded`, `audit_tamper_detected`, `session_hijack_suspected`)
- `user_id` (`UUID` NULL)
- `client_id` (`UUID` NULL)
- `username` (`VARCHAR(150)` NULL)
- `source_ip` (`INET` NOT NULL)
- `user_agent` (`TEXT` NULL)
- `target_resource` (`TEXT` NULL)
- `request_id` (`UUID` NOT NULL)
- `details` (`JSONB` NOT NULL DEFAULT `'{}'`)

---

## 5. Indexing Strategy

- `app.folder_registry`: `btree(parent_id)`, `unique(LOWER(repo_rel_path))`, `btree(global_status)`.
- `app.client_folder_assignments`: `btree(client_id, status)`, `btree(folder_id, status)`.
- `app.folder_permissions`: `btree(client_id, folder_id, is_active)`, `btree(folder_id) WHERE is_active = TRUE`.
- `app.active_sessions`: `unique(session_token_hash)`, `btree(user_id) WHERE revoked_at IS NULL`, `btree(expires_at)`.
- `audit.*`: composite indexes `(event_time DESC)`, `(client_id, event_time DESC)`, `(username, event_time DESC)`, `(source_ip, event_time DESC)`, `(status, event_time DESC)` on `download_logs`, and `(action, event_time DESC)` on `admin_audit_logs`.
