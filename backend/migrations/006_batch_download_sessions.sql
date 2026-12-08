-- Migration 006: Support multi-file / folder batch ZIP download sessions

ALTER TABLE app.download_sessions
  ADD COLUMN IF NOT EXISTS is_archive BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS archive_name VARCHAR(255) NULL;

CREATE TABLE IF NOT EXISTS app.download_session_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  download_session_id UUID NOT NULL REFERENCES app.download_sessions(id) ON DELETE CASCADE,
  repo_rel_path TEXT NOT NULL,
  virtual_path TEXT NOT NULL,
  archive_entry_path TEXT NOT NULL,
  expected_size BIGINT NOT NULL CHECK (expected_size >= 0),
  expected_mtime_ms BIGINT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_download_session_items_session
  ON app.download_session_items (download_session_id, sort_order);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE app.download_session_items TO bursa_app;
