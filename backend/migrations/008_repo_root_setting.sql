-- Migration 008: Seed default repository root folder override setting

INSERT INTO app.system_settings (key, value, description)
VALUES
  (
    'repo_root',
    'null'::jsonb,
    'Custom physical repository root folder path overriding REPO_ROOT from environment configuration (null uses .env REPO_ROOT)'
  )
ON CONFLICT (key) DO NOTHING;
