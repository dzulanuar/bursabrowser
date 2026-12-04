-- Migration 003: Immutable audit & activity log tables in audit schema

-- Defense-in-depth trigger preventing modification or deletion of historical audit records
CREATE OR REPLACE FUNCTION audit.prevent_audit_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Audit records are strictly immutable (% on %.% is forbidden)',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

CREATE TABLE audit.authentication_logs (
  id BIGSERIAL PRIMARY KEY,
  event_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_type VARCHAR(40) NOT NULL CHECK (
    event_type IN (
      'login_success',
      'login_failed',
      'logout',
      'password_changed',
      'password_reset',
      'account_locked',
      'account_suspended',
      'session_expired',
      'session_revoked'
    )
  ),
  user_id UUID NULL,
  client_id UUID NULL,
  username_attempted VARCHAR(150) NOT NULL,
  role_name VARCHAR(50) NULL,
  session_id UUID NULL,
  source_ip INET NOT NULL,
  user_agent TEXT NOT NULL,
  request_id UUID NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX idx_auth_logs_time ON audit.authentication_logs (event_time DESC);
CREATE INDEX idx_auth_logs_user ON audit.authentication_logs (username_attempted, event_time DESC);
CREATE INDEX idx_auth_logs_client ON audit.authentication_logs (client_id, event_time DESC);
CREATE INDEX idx_auth_logs_ip ON audit.authentication_logs (source_ip, event_time DESC);

CREATE TRIGGER trg_auth_logs_immutable
  BEFORE UPDATE OR DELETE ON audit.authentication_logs
  FOR EACH ROW EXECUTE FUNCTION audit.prevent_audit_mutation();

CREATE TABLE audit.download_logs (
  id BIGSERIAL PRIMARY KEY,
  event_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  download_session_id UUID NULL,
  client_id UUID NOT NULL,
  user_id UUID NOT NULL,
  username VARCHAR(150) NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  virtual_file_path TEXT NOT NULL,
  repo_rel_path TEXT NOT NULL,
  file_size BIGINT NULL,
  range_header VARCHAR(100) NULL,
  bytes_transferred BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(30) NOT NULL CHECK (
    status IN ('requested', 'started', 'completed', 'interrupted', 'failed', 'rejected')
  ),
  failure_reason TEXT NULL,
  requested_at TIMESTAMPTZ NOT NULL,
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  client_ip INET NOT NULL,
  user_agent TEXT NOT NULL,
  session_id UUID NOT NULL,
  request_id UUID NOT NULL
);

CREATE INDEX idx_download_logs_time ON audit.download_logs (event_time DESC);
CREATE INDEX idx_download_logs_client ON audit.download_logs (client_id, event_time DESC);
CREATE INDEX idx_download_logs_status ON audit.download_logs (status, event_time DESC);
CREATE INDEX idx_download_logs_session ON audit.download_logs (download_session_id);

CREATE TRIGGER trg_download_logs_immutable
  BEFORE UPDATE OR DELETE ON audit.download_logs
  FOR EACH ROW EXECUTE FUNCTION audit.prevent_audit_mutation();

CREATE TABLE audit.file_activity_logs (
  id BIGSERIAL PRIMARY KEY,
  event_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activity_type VARCHAR(50) NOT NULL CHECK (
    activity_type IN (
      'folder_opened',
      'folder_listed',
      'file_details_viewed',
      'file_searched',
      'download_requested',
      'download_started',
      'download_completed',
      'download_interrupted',
      'unauthorized_access',
      'hidden_folder_attempt',
      'disabled_folder_attempt'
    )
  ),
  client_id UUID NULL,
  user_id UUID NULL,
  username VARCHAR(150) NOT NULL,
  virtual_path TEXT NULL,
  target_repo_rel_path TEXT NULL,
  search_query TEXT NULL,
  result VARCHAR(20) NOT NULL CHECK (result IN ('allowed', 'denied', 'error')),
  source_ip INET NOT NULL,
  user_agent TEXT NOT NULL,
  session_id UUID NULL,
  request_id UUID NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX idx_file_activity_time ON audit.file_activity_logs (event_time DESC);
CREATE INDEX idx_file_activity_client ON audit.file_activity_logs (client_id, event_time DESC);
CREATE INDEX idx_file_activity_type ON audit.file_activity_logs (activity_type, event_time DESC);

CREATE TRIGGER trg_file_activity_logs_immutable
  BEFORE UPDATE OR DELETE ON audit.file_activity_logs
  FOR EACH ROW EXECUTE FUNCTION audit.prevent_audit_mutation();

CREATE TABLE audit.admin_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  seq_no BIGINT NOT NULL UNIQUE,
  event_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acting_user_id UUID NOT NULL,
  acting_username VARCHAR(150) NOT NULL,
  acting_role VARCHAR(50) NOT NULL,
  action VARCHAR(60) NOT NULL,
  affected_client_id UUID NULL,
  affected_client_name VARCHAR(200) NULL,
  affected_resource TEXT NOT NULL,
  previous_value JSONB NULL,
  new_value JSONB NULL,
  source_ip INET NOT NULL,
  result VARCHAR(20) NOT NULL CHECK (result IN ('success', 'failure', 'denied')),
  request_id UUID NOT NULL,
  prev_hash CHAR(64) NOT NULL,
  record_hash CHAR(64) NOT NULL UNIQUE
);

CREATE INDEX idx_admin_audit_time ON audit.admin_audit_logs (event_time DESC);
CREATE INDEX idx_admin_audit_seq ON audit.admin_audit_logs (seq_no DESC);
CREATE INDEX idx_admin_audit_client ON audit.admin_audit_logs (affected_client_id, event_time DESC);
CREATE INDEX idx_admin_audit_action ON audit.admin_audit_logs (action, event_time DESC);

CREATE TRIGGER trg_admin_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON audit.admin_audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit.prevent_audit_mutation();

CREATE TABLE audit.security_events (
  id BIGSERIAL PRIMARY KEY,
  event_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  severity VARCHAR(20) NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  event_type VARCHAR(60) NOT NULL,
  user_id UUID NULL,
  client_id UUID NULL,
  username VARCHAR(150) NULL,
  source_ip INET NOT NULL,
  user_agent TEXT NULL,
  target_resource TEXT NULL,
  request_id UUID NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX idx_security_events_time ON audit.security_events (event_time DESC);
CREATE INDEX idx_security_events_severity ON audit.security_events (severity, event_time DESC);
CREATE INDEX idx_security_events_ip ON audit.security_events (source_ip, event_time DESC);

CREATE TRIGGER trg_security_events_immutable
  BEFORE UPDATE OR DELETE ON audit.security_events
  FOR EACH ROW EXECUTE FUNCTION audit.prevent_audit_mutation();

-- Enforce append-only access for application and audit roles
REVOKE ALL ON ALL TABLES IN SCHEMA audit FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA audit FROM bursa_app, bursa_audit_writer, bursa_audit_reader;

-- bursa_app can read and insert operational logs, never update/delete
GRANT SELECT, INSERT ON audit.authentication_logs, audit.download_logs, audit.file_activity_logs, audit.security_events TO bursa_app;
GRANT SELECT ON audit.admin_audit_logs TO bursa_app;
GRANT USAGE, SELECT ON SEQUENCE audit.authentication_logs_id_seq, audit.download_logs_id_seq, audit.file_activity_logs_id_seq, audit.security_events_id_seq TO bursa_app;

-- Dedicated audit writer role writes tamper-evident admin audit logs (and can also log security events)
GRANT SELECT, INSERT ON audit.admin_audit_logs, audit.security_events TO bursa_audit_writer;
GRANT USAGE, SELECT ON SEQUENCE audit.admin_audit_logs_id_seq, audit.security_events_id_seq TO bursa_audit_writer;

-- Audit reader role has read-only access for external verification/backup
GRANT SELECT ON ALL TABLES IN SCHEMA audit TO bursa_audit_reader;
