-- Migration 005: Replace full-table unique constraints on users/clients with partial unique indexes
-- so soft-deleted accounts (deleted_at IS NOT NULL) do not block re-adding users with the same
-- username, email, or client_code while historical audit records remain intact.

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT n.nspname, c.relname, con.conname
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE con.contype = 'u'
      AND array_length(con.conkey, 1) = 1
      AND (
        (n.nspname = 'app' AND c.relname = 'users' AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attnum = con.conkey[1] AND a.attname IN ('username', 'email')
        ))
        OR
        (n.nspname = 'app' AND c.relname = 'clients' AND EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attnum = con.conkey[1] AND a.attname = 'client_code'
        ))
      )
  LOOP
    EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I', v_con.nspname, v_con.relname, v_con.conname);
  END LOOP;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_username_active
  ON app.users (username)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_email_active
  ON app.users (email)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_clients_client_code_active
  ON app.clients (client_code)
  WHERE deleted_at IS NULL;
