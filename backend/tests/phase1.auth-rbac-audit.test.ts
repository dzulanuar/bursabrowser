import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createMigratorPool } from '../src/db/pools.js';
import { buildApp, type BuiltApp } from '../src/app.js';

const TEST_DB = 'bursabrowser_test';

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const bb = list.find((c) => c.startsWith('bb_session='));
  if (!bb) throw new Error('Missing bb_session cookie in Set-Cookie header');
  return bb.split(';')[0]!;
}

describe('Phase 1 — Database Immutability, Auth, CSRF, and RBAC', () => {
  let tempRepoDir: string;
  let cfg: AppConfig;
  let built: BuiltApp;

  beforeAll(async () => {
    tempRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bursabrowser-p1-'));
    cfg = loadConfig({
      PG_DATABASE: TEST_DB,
      REPO_ROOT: tempRepoDir,
      MAX_FAILED_LOGIN_ATTEMPTS: 3,
      ACCOUNT_LOCKOUT_MINUTES: 15,
      PASSWORD_MIN_LENGTH: 12
    });
    await runMigrations(cfg, TEST_DB);
  });

  beforeEach(async () => {
    // Reset test database cleanly using migrator (without touching immutable audit logs via app roles;
    // test setup uses migrator ONLY to reset test fixture state between tests).
    const migrator = createMigratorPool(cfg, TEST_DB);
    try {
      await migrator.query('ALTER TABLE audit.admin_audit_logs DISABLE TRIGGER trg_admin_audit_logs_immutable');
      await migrator.query('ALTER TABLE audit.authentication_logs DISABLE TRIGGER trg_auth_logs_immutable');
      await migrator.query('ALTER TABLE audit.security_events DISABLE TRIGGER trg_security_events_immutable');
      await migrator.query(`
        UPDATE app.system_settings SET updated_by = NULL;
        DELETE FROM app.download_sessions;
        DELETE FROM app.active_sessions;
        DELETE FROM app.folder_permissions;
        DELETE FROM app.client_folder_assignments;
        DELETE FROM app.folder_registry;
        DELETE FROM app.client_users;
        DELETE FROM app.clients;
        DELETE FROM app.users;
        TRUNCATE TABLE
          audit.admin_audit_logs,
          audit.authentication_logs,
          audit.download_logs,
          audit.file_activity_logs,
          audit.security_events
        RESTART IDENTITY;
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
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
      `);
      await migrator.query('ALTER TABLE audit.admin_audit_logs ENABLE TRIGGER trg_admin_audit_logs_immutable');
      await migrator.query('ALTER TABLE audit.authentication_logs ENABLE TRIGGER trg_auth_logs_immutable');
      await migrator.query('ALTER TABLE audit.security_events ENABLE TRIGGER trg_security_events_immutable');
    } finally {
      await migrator.end();
    }

    built = await buildApp(cfg, { databaseOverride: TEST_DB, enableLogger: false });

    // Seed test super_admin, admin, and active client user
    const { appPool } = built.services.pools;
    const rolesRes = await appPool.query<{ id: string; name: string }>(
      `SELECT id, name FROM app.roles`
    );
    const roleMap = new Map(rolesRes.rows.map((r) => [r.name, r.id]));
    const pwHash = await built.services.auth.hashPassword('StrongPass!2026');

    await appPool.query(
      `INSERT INTO app.users (username, email, password_hash, role_id, full_name, status)
       VALUES
         ('superadmin_t', 'super@test.local', $1, $2, 'Super Admin Test', 'active'),
         ('admin_t', 'admin@test.local', $1, $3, 'Admin Test', 'active')`,
      [pwHash, roleMap.get('super_admin'), roleMap.get('admin')]
    );

    const clientUserRes = await appPool.query<{ id: string }>(
      `INSERT INTO app.users (username, email, password_hash, role_id, full_name, status)
       VALUES ('client_a', 'clienta@test.local', $1, $2, 'Client A User', 'active')
       RETURNING id`,
      [pwHash, roleMap.get('client')]
    );
    const clientRes = await appPool.query<{ id: string }>(
      `INSERT INTO app.clients (client_code, company_name, contact_person, email, status)
       VALUES ('CL-A', 'Alpha Securities Sdn Bhd', 'Alice Tan', 'clienta@test.local', 'active')
       RETURNING id`
    );
    await appPool.query(
      `INSERT INTO app.client_users (client_id, user_id, is_primary) VALUES ($1, $2, TRUE)`,
      [clientRes.rows[0]!.id, clientUserRes.rows[0]!.id]
    );
  });

  afterAll(async () => {
    if (built) {
      await built.app.close();
    }
    await fs.rm(tempRepoDir, { recursive: true, force: true });
  });

  it('returns healthy status from /api/v1/health without exposing physical paths', async () => {
    const res = await built.app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('healthy');
    expect(body.checks).toEqual({ database: 'up', repository: 'readable' });
    expect(JSON.stringify(body)).not.toContain(tempRepoDir);
    await built.app.close();
  });

  it('enforces hash-chained admin audit logs and blocks UPDATE/DELETE by normal app & audit writer roles', async () => {
    const { audit, pools } = built.services;

    const r1 = await audit.recordAdminAction({
      actingUserId: crypto.randomUUID(),
      actingUsername: 'superadmin_t',
      actingRole: 'super_admin',
      action: 'client_created',
      affectedResource: 'client:CL-A',
      previousValue: null,
      newValue: { companyName: 'Alpha', password: 'secret-should-be-redacted' },
      sourceIp: '127.0.0.1',
      result: 'success',
      requestId: crypto.randomUUID()
    });
    const r2 = await audit.recordAdminAction({
      actingUserId: crypto.randomUUID(),
      actingUsername: 'superadmin_t',
      actingRole: 'super_admin',
      action: 'root_assigned',
      affectedResource: 'folder:Client A',
      previousValue: { assigned: false },
      newValue: { assigned: true },
      sourceIp: '127.0.0.1',
      result: 'success',
      requestId: crypto.randomUUID()
    });

    expect(r1.seqNo).toBe(1);
    expect(r2.seqNo).toBe(2);

    const verification = await audit.verifyHashChain();
    expect(verification).toEqual({
      valid: true,
      totalChecked: 2,
      brokenAtSeqNo: null,
      reason: null
    });

    // Verify password redaction in stored audit record
    const stored = await pools.auditPool.query<{ new_value: Record<string, unknown> }>(
      `SELECT new_value FROM audit.admin_audit_logs WHERE seq_no = 1`
    );
    expect(stored.rows[0]!.new_value.password).toBe('[REDACTED]');

    // Verify bursa_app cannot UPDATE or DELETE any audit table
    await expect(
      pools.appPool.query(`UPDATE audit.admin_audit_logs SET action = 'tampered' WHERE seq_no = 1`)
    ).rejects.toThrow();
    await expect(
      pools.appPool.query(`DELETE FROM audit.admin_audit_logs WHERE seq_no = 1`)
    ).rejects.toThrow();
    await expect(
      pools.auditPool.query(`UPDATE audit.admin_audit_logs SET action = 'tampered' WHERE seq_no = 1`)
    ).rejects.toThrow();
    await expect(
      pools.auditPool.query(`DELETE FROM audit.admin_audit_logs WHERE seq_no = 1`)
    ).rejects.toThrow();

    await built.app.close();
  });

  it('handles login, HttpOnly cookie, CSRF enforcement, forced password change, and logout revocation', async () => {
    // 1. Unauthenticated access rejected
    const unauthRes = await built.app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(unauthRes.statusCode).toBe(401);

    // 2. Login as client_a
    const loginRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'client_a', password: 'StrongPass!2026' }
    });
    expect(loginRes.statusCode).toBe(200);
    const setCookie = loginRes.headers['set-cookie'];
    const rawCookieStr = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie);
    expect(rawCookieStr).toContain('HttpOnly');
    expect(rawCookieStr).toContain('SameSite=Lax');

    const sessionCookie = extractSessionCookie(setCookie);
    const { csrfToken, user } = loginRes.json();
    expect(user.username).toBe('client_a');
    expect(user.role).toBe('client');

    // 3. /me returns authenticated profile
    const meRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: sessionCookie }
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.companyName).toBe('Alpha Securities Sdn Bhd');

    // 4. Mutating request without CSRF token is rejected and logged
    const noCsrfRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: sessionCookie }
    });
    expect(noCsrfRes.statusCode).toBe(403);
    expect(noCsrfRes.json().error.code).toBe('CSRF_INVALID');

    // 5. Logout with valid CSRF token revokes session
    const logoutRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: sessionCookie, 'x-csrf-token': csrfToken }
    });
    expect(logoutRes.statusCode).toBe(200);

    // 6. Reusing revoked cookie fails
    const postLogoutMe = await built.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: sessionCookie }
    });
    expect(postLogoutMe.statusCode).toBe(401);

    await built.app.close();
  });

  it('enforces progressive brute-force lockout and logs security events', async () => {
    await built.services.pools.appPool.query(
      `UPDATE app.system_settings SET value = '3'::jsonb WHERE key = 'max_failed_login_attempts'`
    );
    for (let i = 1; i <= 2; i++) {
      const bad = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { identifier: 'client_a', password: 'WrongPassword!' }
      });
      expect(bad.statusCode).toBe(401);
    }

    // 3rd attempt triggers lockout (MAX_FAILED_LOGIN_ATTEMPTS = 3 in test config)
    const lockRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'client_a', password: 'WrongPassword!' }
    });
    expect(lockRes.statusCode).toBe(423);
    expect(lockRes.json().error.code).toBe('ACCOUNT_LOCKED');

    // Even correct password is rejected while locked
    const lockedGoodPw = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'client_a', password: 'StrongPass!2026' }
    });
    expect(lockedGoodPw.statusCode).toBe(423);

    const secLogs = await built.services.pools.appPool.query<{ event_type: string }>(
      `SELECT event_type FROM audit.security_events WHERE event_type = 'brute_force_lockout'`
    );
    expect(secLogs.rowCount).toBe(1);

    await built.app.close();
  });

  it('enforces RBAC across client, admin, and super_admin and blocks forced password-change users', async () => {
    // Client login
    const cLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'client_a', password: 'StrongPass!2026' }
    });
    const cCookie = extractSessionCookie(cLogin.headers['set-cookie']);

    // Client denied admin routes
    const cPing = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/system/ping',
      headers: { cookie: cCookie }
    });
    expect(cPing.statusCode).toBe(403);

    // Admin login
    const aLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'admin_t', password: 'StrongPass!2026' }
    });
    const aCookie = extractSessionCookie(aLogin.headers['set-cookie']);

    // Admin allowed on /admin/system/ping, denied on /admin/settings
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/admin/system/ping',
          headers: { cookie: aCookie }
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/admin/settings',
          headers: { cookie: aCookie }
        })
      ).statusCode
    ).toBe(403);

    // Super Admin allowed on /admin/settings
    const sLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'superadmin_t', password: 'StrongPass!2026' }
    });
    const sCookie = extractSessionCookie(sLogin.headers['set-cookie']);
    const sSettings = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/settings',
      headers: { cookie: sCookie }
    });
    expect(sSettings.statusCode).toBe(200);
    expect(sSettings.json().settings.length).toBeGreaterThanOrEqual(5);

    // Forced password change enforcement
    await built.services.pools.appPool.query(
      `UPDATE app.users SET must_change_password = TRUE WHERE username = 'admin_t'`
    );
    const blockedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/system/ping',
      headers: { cookie: aCookie }
    });
    expect(blockedRes.statusCode).toBe(403);
    expect(blockedRes.json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    // Change password lifts block
    const aCsrf = aLogin.json().csrfToken;
    const cpRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/change-password',
      headers: { cookie: aCookie, 'x-csrf-token': aCsrf },
      payload: { currentPassword: 'StrongPass!2026', newPassword: 'NewStrongPass!2026' }
    });
    expect(cpRes.statusCode).toBe(200);

    const unblockedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/system/ping',
      headers: { cookie: aCookie }
    });
    expect(unblockedRes.statusCode).toBe(200);

    await built.app.close();
  });
});
