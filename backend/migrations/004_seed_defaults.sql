-- Migration 004: Seed default roles, permissions, and system settings

INSERT INTO app.roles (name, description)
VALUES
  ('super_admin', 'Full system administration, security policy, administrator management, and audit oversight'),
  ('admin', 'Delegated client management, folder assignment, and scoped activity review'),
  ('client', 'Authenticated external client with read-only access to explicitly authorized folders')
ON CONFLICT (name) DO NOTHING;

INSERT INTO app.permissions (code, description)
VALUES
  ('admins.manage', 'Create, edit, disable, and manage administrator accounts'),
  ('settings.manage', 'Modify system and security policies'),
  ('clients.manage', 'Create, update, suspend, disable, and reset passwords for clients'),
  ('clients.delete', 'Soft-delete client accounts while preserving audit records'),
  ('folders.assign', 'Assign and revoke root folders and subfolders for clients'),
  ('folders.toggle', 'Hide, unhide, enable, and disable folders'),
  ('repository.browse', 'View repository directory tree and administrative file listings'),
  ('audit.view', 'View administrative audit trails and security events'),
  ('audit.export', 'Export audit and activity reports to CSV'),
  ('logs.view', 'View authentication, download, and file activity logs'),
  ('files.browse', 'Browse authorized virtual folders'),
  ('files.download', 'Download authorized completed files')
ON CONFLICT (code) DO NOTHING;

-- Super Admin gets all permissions
INSERT INTO app.role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM app.roles r
CROSS JOIN app.permissions p
WHERE r.name = 'super_admin'
ON CONFLICT DO NOTHING;

-- Admin gets operational client/folder/log permissions (admins.manage and settings.manage excluded)
INSERT INTO app.role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM app.roles r
JOIN app.permissions p ON p.code IN (
  'clients.manage',
  'folders.assign',
  'folders.toggle',
  'repository.browse',
  'logs.view',
  'audit.view'
)
WHERE r.name = 'admin'
ON CONFLICT DO NOTHING;

-- Client gets browse and download only
INSERT INTO app.role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM app.roles r
JOIN app.permissions p ON p.code IN ('files.browse', 'files.download')
WHERE r.name = 'client'
ON CONFLICT DO NOTHING;

INSERT INTO app.system_settings (key, value, description)
VALUES
  ('session_ttl_minutes', '720'::jsonb, 'Maximum absolute session lifetime in minutes'),
  ('session_idle_minutes', '30'::jsonb, 'Session idle expiration timeout in minutes'),
  ('max_failed_login_attempts', '5'::jsonb, 'Consecutive failed login attempts before temporary lockout'),
  ('account_lockout_minutes', '15'::jsonb, 'Account lockout duration in minutes'),
  ('password_min_length', '12'::jsonb, 'Minimum required password length'),
  ('file_settle_ms', '2000'::jsonb, 'Quiescence window in milliseconds before newly written files are downloadable'),
  ('audit_retention_days', '2555'::jsonb, 'Recommended retention horizon in days (7 years) for archived audit logs'),
  ('display_timezone', '"Asia/Kuala_Lumpur"'::jsonb, 'Default UI and CSV display timezone (storage always remains UTC)')
ON CONFLICT (key) DO NOTHING;
