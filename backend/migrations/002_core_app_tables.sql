-- Migration 002: Core application tables in app schema

CREATE OR REPLACE FUNCTION app.touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE TABLE app.roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(50) NOT NULL UNIQUE CHECK (name IN ('super_admin', 'admin', 'client')),
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE app.permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(100) NOT NULL UNIQUE,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE app.role_permissions (
  role_id UUID NOT NULL REFERENCES app.roles(id) ON DELETE CASCADE,
  permission_id UUID NOT NULL REFERENCES app.permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE app.users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username CITEXT NOT NULL UNIQUE,
  email CITEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role_id UUID NOT NULL REFERENCES app.roles(id),
  full_name VARCHAR(150) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'disabled', 'locked')),
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
  locked_until TIMESTAMPTZ NULL,
  last_login_at TIMESTAMPTZ NULL,
  last_activity_at TIMESTAMPTZ NULL,
  admin_capabilities JSONB NOT NULL DEFAULT '{}'::jsonb,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_users_role_status ON app.users (role_id, status) WHERE deleted_at IS NULL;

CREATE TRIGGER trg_users_updated_at
  BEFORE UPDATE ON app.users
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

CREATE TABLE app.clients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_code VARCHAR(50) NOT NULL UNIQUE,
  company_name VARCHAR(200) NOT NULL,
  contact_person VARCHAR(150) NOT NULL,
  email CITEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'disabled', 'locked')),
  remarks TEXT NULL,
  last_login_at TIMESTAMPTZ NULL,
  last_activity_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES app.users(id),
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_clients_status ON app.clients (status) WHERE deleted_at IS NULL;
CREATE INDEX idx_clients_company ON app.clients (company_name) WHERE deleted_at IS NULL;

CREATE TRIGGER trg_clients_updated_at
  BEFORE UPDATE ON app.clients
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

CREATE TABLE app.client_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES app.clients(id),
  user_id UUID NOT NULL UNIQUE REFERENCES app.users(id),
  is_primary BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_client_users_client_id ON app.client_users (client_id);

CREATE TABLE app.folder_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id UUID NULL REFERENCES app.folder_registry(id),
  repo_rel_path TEXT NOT NULL,
  name VARCHAR(255) NOT NULL,
  depth INTEGER NOT NULL CHECK (depth >= 0),
  is_root BOOLEAN NOT NULL DEFAULT FALSE,
  global_status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (global_status IN ('active', 'hidden', 'disabled')),
  exists_on_disk BOOLEAN NOT NULL DEFAULT TRUE,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce Windows NTFS case-insensitive uniqueness on repository-relative path
CREATE UNIQUE INDEX uq_folder_registry_rel_path_ci ON app.folder_registry (LOWER(repo_rel_path));
CREATE INDEX idx_folder_registry_parent_id ON app.folder_registry (parent_id);
CREATE INDEX idx_folder_registry_global_status ON app.folder_registry (global_status);

CREATE TRIGGER trg_folder_registry_updated_at
  BEFORE UPDATE ON app.folder_registry
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

CREATE TABLE app.client_folder_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES app.clients(id),
  folder_id UUID NOT NULL REFERENCES app.folder_registry(id),
  assignment_scope VARCHAR(30) NOT NULL CHECK (assignment_scope IN ('root_recursive', 'subfolder_recursive', 'folder_only')),
  virtual_mount_name VARCHAR(255) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  assigned_by UUID NOT NULL REFERENCES app.users(id),
  revoked_by UUID NULL REFERENCES app.users(id),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX uq_active_client_folder_assignment
  ON app.client_folder_assignments (client_id, folder_id)
  WHERE status = 'active';
CREATE INDEX idx_assignments_client_status ON app.client_folder_assignments (client_id, status);
CREATE INDEX idx_assignments_folder_status ON app.client_folder_assignments (folder_id, status);

CREATE TABLE app.folder_permissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NULL REFERENCES app.clients(id),
  folder_id UUID NOT NULL REFERENCES app.folder_registry(id),
  effect VARCHAR(30) NOT NULL CHECK (effect IN ('explicit_deny', 'hidden', 'disabled', 'revoked')),
  reason TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID NOT NULL REFERENCES app.users(id),
  updated_by UUID NOT NULL REFERENCES app.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX uq_active_folder_permission_rule
  ON app.folder_permissions (
    COALESCE(client_id, '00000000-0000-0000-0000-000000000000'::uuid),
    folder_id,
    effect
  )
  WHERE is_active = TRUE;
CREATE INDEX idx_folder_permissions_lookup
  ON app.folder_permissions (folder_id, client_id)
  WHERE is_active = TRUE;

CREATE TRIGGER trg_folder_permissions_updated_at
  BEFORE UPDATE ON app.folder_permissions
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

CREATE TABLE app.active_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app.users(id),
  client_id UUID NULL REFERENCES app.clients(id),
  session_token_hash CHAR(64) NOT NULL UNIQUE,
  csrf_secret_hash CHAR(64) NOT NULL,
  ip_address INET NOT NULL,
  user_agent TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NULL,
  revoked_reason VARCHAR(100) NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_active_sessions_user ON app.active_sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_active_sessions_client ON app.active_sessions (client_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_active_sessions_expires ON app.active_sessions (expires_at);

CREATE TABLE app.download_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES app.active_sessions(id),
  client_id UUID NOT NULL REFERENCES app.clients(id),
  user_id UUID NOT NULL REFERENCES app.users(id),
  repo_rel_path TEXT NOT NULL,
  virtual_path TEXT NOT NULL,
  expected_size BIGINT NOT NULL CHECK (expected_size >= 0),
  expected_mtime_ms BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_download_sessions_session ON app.download_sessions (session_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_download_sessions_client ON app.download_sessions (client_id, created_at DESC);

CREATE TABLE app.system_settings (
  key VARCHAR(100) PRIMARY KEY,
  value JSONB NOT NULL,
  description TEXT NOT NULL,
  updated_by UUID NULL REFERENCES app.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_system_settings_updated_at
  BEFORE UPDATE ON app.system_settings
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

-- Grant operational read/write permissions exclusively to bursa_app on app schema
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO bursa_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app TO bursa_app;
