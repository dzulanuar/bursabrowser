-- Migration 001: Initialize extensions, schemas, and least-privilege roles

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE SCHEMA IF NOT EXISTS app;
CREATE SCHEMA IF NOT EXISTS audit;

-- Harden public schema
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Create restricted runtime roles if they do not exist.
-- Passwords can be supplied via SET LOCAL app.* before executing this migration.
DO $$
DECLARE
  v_app_pw text := COALESCE(NULLIF(current_setting('bursa.app_password', true), ''), 'bursa_app_dev_pw_change_me');
  v_audit_writer_pw text := COALESCE(NULLIF(current_setting('bursa.audit_writer_password', true), ''), 'bursa_audit_dev_pw_change_me');
  v_audit_reader_pw text := COALESCE(NULLIF(current_setting('bursa.audit_reader_password', true), ''), 'bursa_audit_reader_dev_pw_change_me');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bursa_app') THEN
    EXECUTE format('CREATE ROLE bursa_app LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT', v_app_pw);
  ELSE
    EXECUTE format('ALTER ROLE bursa_app WITH PASSWORD %L', v_app_pw);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bursa_audit_writer') THEN
    EXECUTE format('CREATE ROLE bursa_audit_writer LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT', v_audit_writer_pw);
  ELSE
    EXECUTE format('ALTER ROLE bursa_audit_writer WITH PASSWORD %L', v_audit_writer_pw);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bursa_audit_reader') THEN
    EXECUTE format('CREATE ROLE bursa_audit_reader LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT', v_audit_reader_pw);
  ELSE
    EXECUTE format('ALTER ROLE bursa_audit_reader WITH PASSWORD %L', v_audit_reader_pw);
  END IF;
END
$$;

GRANT USAGE ON SCHEMA app TO bursa_app;
GRANT USAGE ON SCHEMA audit TO bursa_app;
GRANT USAGE ON SCHEMA audit TO bursa_audit_writer;
GRANT USAGE ON SCHEMA audit TO bursa_audit_reader;

-- Ensure future objects do not leak privileges to PUBLIC
REVOKE ALL ON SCHEMA app FROM PUBLIC;
REVOKE ALL ON SCHEMA audit FROM PUBLIC;
