import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createMigratorPool } from '../src/db/pools.js';
import { buildApp, type BuiltApp } from '../src/app.js';

const TEST_DB = 'bursabrowser_test';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const bb = list.find((c) => c.startsWith('bb_session='));
  if (!bb) throw new Error('Missing bb_session cookie');
  return bb.split(';')[0]!;
}

async function loginAs(
  built: BuiltApp,
  identifier: string,
  password: string
): Promise<{ cookie: string; csrfToken: string; user: Record<string, unknown> }> {
  const res = await built.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { identifier, password }
  });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  return {
    cookie: extractCookie(res.headers['set-cookie']),
    csrfToken: body.csrfToken,
    user: body.user
  };
}

describe('Phase 2 — Client & Administrator Management (Acceptance Tests A & N)', () => {
  let tempRepoDir: string;
  let cfg: AppConfig;
  let built: BuiltApp;

  beforeAll(async () => {
    tempRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bursabrowser-p2-'));
    cfg = loadConfig({
      PG_DATABASE: TEST_DB,
      REPO_ROOT: tempRepoDir,
      PASSWORD_MIN_LENGTH: 12
    });
    await runMigrations(cfg, TEST_DB);
  });

  beforeEach(async () => {
    const migrator = createMigratorPool(cfg, TEST_DB);
    try {
      await migrator.query(
        'ALTER TABLE audit.admin_audit_logs DISABLE TRIGGER trg_admin_audit_logs_immutable'
      );
      await migrator.query(
        'ALTER TABLE audit.authentication_logs DISABLE TRIGGER trg_auth_logs_immutable'
      );
      await migrator.query(
        'ALTER TABLE audit.security_events DISABLE TRIGGER trg_security_events_immutable'
      );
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
          ('session_ttl_minutes', '720'::jsonb, 'Max session lifetime'),
          ('session_idle_minutes', '30'::jsonb, 'Session idle timeout'),
          ('max_failed_login_attempts', '5'::jsonb, 'Lockout threshold'),
          ('account_lockout_minutes', '15'::jsonb, 'Lockout minutes'),
          ('password_min_length', '12'::jsonb, 'Min password length')
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
      `);
      await migrator.query(
        'ALTER TABLE audit.admin_audit_logs ENABLE TRIGGER trg_admin_audit_logs_immutable'
      );
      await migrator.query(
        'ALTER TABLE audit.authentication_logs ENABLE TRIGGER trg_auth_logs_immutable'
      );
      await migrator.query(
        'ALTER TABLE audit.security_events ENABLE TRIGGER trg_security_events_immutable'
      );
    } finally {
      await migrator.end();
    }

    built = await buildApp(cfg, { databaseOverride: TEST_DB, enableLogger: false });

    const { appPool } = built.services.pools;
    const roleRes = await appPool.query<{ id: string }>(
      `SELECT id FROM app.roles WHERE name = 'super_admin' LIMIT 1`
    );
    const pwHash = await built.services.auth.hashPassword('SuperAdmin!2026');
    await appPool.query(
      `INSERT INTO app.users (username, email, password_hash, role_id, full_name, status)
       VALUES ('superadmin_t', 'super@test.local', $1, $2, 'Primary Super Admin', 'active')`,
      [pwHash, roleRes.rows[0]!.id]
    );
  });

  afterAll(async () => {
    if (built) await built.app.close();
    await fs.rm(tempRepoDir, { recursive: true, force: true });
  });

  it('Acceptance Test A: registers Client A via Admin API and allows Client A to log in', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');

    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        clientCode: 'CL-ALPHA',
        companyName: 'Alpha Brokerage Sdn Bhd',
        contactPerson: 'Ahmad Razak',
        email: 'ahmad@alpha.local',
        username: 'client_alpha',
        password: 'ClientAlpha!2026',
        mustChangePassword: false,
        remarks: 'Primary equities data feed client'
      }
    });
    expect(createRes.statusCode).toBe(201);
    const createdClient = createRes.json().client;
    expect(createdClient.companyName).toBe('Alpha Brokerage Sdn Bhd');
    expect(createdClient.status).toBe('active');

    // Client A logs in
    const clientAuth = await loginAs(built, 'client_alpha', 'ClientAlpha!2026');
    expect(clientAuth.user.role).toBe('client');
    expect(clientAuth.user.companyName).toBe('Alpha Brokerage Sdn Bhd');

    const meRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { cookie: clientAuth.cookie }
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.clientId).toBe(createdClient.id);

    await built.app.close();
  });

  it('Acceptance Test N: disabling Client A immediately revokes all active sessions and blocks login', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');

    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        companyName: 'Beta Capital',
        contactPerson: 'Mei Lin',
        email: 'meilin@beta.local',
        username: 'client_beta',
        password: 'ClientBeta!2026',
        mustChangePassword: false
      }
    });
    const clientId = createRes.json().client.id as string;

    // Client Beta logs in on two concurrent sessions
    const sess1 = await loginAs(built, 'client_beta', 'ClientBeta!2026');
    const sess2 = await loginAs(built, 'client_beta', 'ClientBeta!2026');

    // Disable Client Beta
    const disableRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/admin/clients/${clientId}/status`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { status: 'disabled', reason: 'Contract terminated' }
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json().revokedSessions).toBe(2);
    expect(disableRes.json().client.status).toBe('disabled');

    // Existing active sessions immediately fail
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { cookie: sess1.cookie }
        })
      ).statusCode
    ).toBe(401);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { cookie: sess2.cookie }
        })
      ).statusCode
    ).toBe(401);

    // New login rejected
    const newLoginRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'client_beta', password: 'ClientBeta!2026' }
    });
    expect(newLoginRes.statusCode).toBe(403);
    expect(newLoginRes.json().error.code).toBe('ACCOUNT_INACTIVE');

    // Re-activating restores login
    const activateRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/admin/clients/${clientId}/status`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { status: 'active' }
    });
    expect(activateRes.statusCode).toBe(200);
    await loginAs(built, 'client_beta', 'ClientBeta!2026');

    await built.app.close();
  });

  it('supports edit, password reset, and soft-deletion while preserving historical audit records', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');

    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        clientCode: 'CL-GAMMA',
        companyName: 'Gamma Trading',
        contactPerson: 'Siti Nur',
        email: 'siti@gamma.local',
        username: 'client_gamma',
        password: 'ClientGamma!2026',
        mustChangePassword: false
      }
    });
    const clientId = createRes.json().client.id as string;

    // Client logs in once so authentication_logs records exist
    const clientSess = await loginAs(built, 'client_gamma', 'ClientGamma!2026');

    // Edit client
    const editRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/clients/${clientId}`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { companyName: 'Gamma Trading Berhad', remarks: 'Verified KYC' }
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.json().client.companyName).toBe('Gamma Trading Berhad');

    // Reset password with mustChangePassword=true
    const resetRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/admin/clients/${clientId}/reset-password`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        newPassword: 'TempResetPass!2026',
        mustChangePassword: true,
        revokeSessions: true
      }
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().revokedSessions).toBe(1);

    // Old session revoked
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { cookie: clientSess.cookie }
        })
      ).statusCode
    ).toBe(401);

    // Login with temp password has mustChangePassword=true
    const tempSess = await loginAs(built, 'client_gamma', 'TempResetPass!2026');
    expect(tempSess.user.mustChangePassword).toBe(true);

    // Soft-delete client
    const delRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/clients/${clientId}`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken }
    });
    expect(delRes.statusCode).toBe(200);

    // Client cannot log in and no longer appears in active list
    const postDelLogin = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'client_gamma', password: 'TempResetPass!2026' }
    });
    expect(postDelLogin.statusCode).toBe(401);

    const listRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie }
    });
    expect(listRes.json().total).toBe(0);

    // Historical audit & auth records are preserved and hash chain remains valid
    const authLogsCount = await built.services.pools.appPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM audit.authentication_logs WHERE client_id = $1`,
      [clientId]
    );
    expect(Number(authLogsCount.rows[0]!.cnt)).toBeGreaterThanOrEqual(2);

    const auditLogsCount = await built.services.pools.appPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM audit.admin_audit_logs WHERE affected_client_id = $1`,
      [clientId]
    );
    expect(Number(auditLogsCount.rows[0]!.cnt)).toBe(4); // created, updated, password_reset, deleted

    const chain = await built.services.audit.verifyHashChain();
    expect(chain.valid).toBe(true);

    await built.app.close();
  });

  it('allows re-adding a client with the same username, email, and clientCode after soft-deletion', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');

    const payload = {
      clientCode: 'CL-REUSE',
      companyName: 'Reuse Capital Sdn Bhd',
      contactPerson: 'Farah Ali',
      email: 'farah@reuse.local',
      username: 'client_reuse',
      password: 'ClientReuse!2026',
      mustChangePassword: false
    };

    const firstCreate = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload
    });
    expect(firstCreate.statusCode).toBe(201);
    const firstId = firstCreate.json().client.id as string;

    // Duplicate while active is still rejected
    const dupWhileActive = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload
    });
    expect(dupWhileActive.statusCode).toBe(409);

    // Soft-delete the client
    const delRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/admin/clients/${firstId}`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken }
    });
    expect(delRes.statusCode).toBe(200);

    // Re-adding with the exact same username, email, and clientCode succeeds
    const secondCreate = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        ...payload,
        password: 'ClientReuseNew!2026'
      }
    });
    expect(secondCreate.statusCode).toBe(201);
    const secondId = secondCreate.json().client.id as string;
    expect(secondId).not.toBe(firstId);

    // Re-added client can log in with the new password
    const newLogin = await loginAs(built, 'client_reuse', 'ClientReuseNew!2026');
    expect(newLogin.user.clientId).toBe(secondId);

    // Active duplicate check still rejects a second active account with same details
    const dupSecondActive = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        ...payload,
        clientCode: 'CL-REUSE-2'
      }
    });
    expect(dupSecondActive.statusCode).toBe(409);
    expect(dupSecondActive.json().error.code).toBe('DUPLICATE_USER');

    await built.app.close();
  });

  it('manages administrators, enforces delegated scope, and protects the last super_admin', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');

    // Create two clients
    const cARes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        companyName: 'Delta A',
        contactPerson: 'A',
        email: 'a@delta.local',
        username: 'delta_a',
        password: 'DeltaPass!2026'
      }
    });
    const clientAId = cARes.json().client.id as string;

    const cBRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        companyName: 'Delta B',
        contactPerson: 'B',
        email: 'b@delta.local',
        username: 'delta_b',
        password: 'DeltaPass!2026'
      }
    });
    const clientBId = cBRes.json().client.id as string;

    // Create delegated admin scoped strictly to Client A
    const createAdminRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/administrators',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        fullName: 'Scoped Admin',
        username: 'scoped_admin',
        email: 'scoped@test.local',
        password: 'ScopedAdmin!2026',
        role: 'admin',
        mustChangePassword: false,
        adminCapabilities: {
          canManageClients: true,
          scopedClientIds: [clientAId]
        }
      }
    });
    expect(createAdminRes.statusCode).toBe(201);
    const adminId = createAdminRes.json().administrator.id as string;

    const adminAuth = await loginAs(built, 'scoped_admin', 'ScopedAdmin!2026');

    // Scoped admin can see Client A, cannot see Client B
    const listRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/clients',
      headers: { cookie: adminAuth.cookie }
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().items).toHaveLength(1);
    expect(listRes.json().items[0].id).toBe(clientAId);

    const outOfScopeRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/admin/clients/${clientBId}`,
      headers: { cookie: adminAuth.cookie }
    });
    expect(outOfScopeRes.statusCode).toBe(403);

    // Delegated admin cannot delete clients or manage administrators
    expect(
      (
        await built.app.inject({
          method: 'DELETE',
          url: `/api/v1/admin/clients/${clientAId}`,
          headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken }
        })
      ).statusCode
    ).toBe(403);

    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/admin/administrators',
          headers: { cookie: adminAuth.cookie }
        })
      ).statusCode
    ).toBe(403);

    // Super Admin disables scoped_admin -> sessions immediately revoked
    const disableAdminRes = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/administrators/${adminId}`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { status: 'disabled' }
    });
    expect(disableAdminRes.statusCode).toBe(200);

    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { cookie: adminAuth.cookie }
        })
      ).statusCode
    ).toBe(401);

    // Cannot disable the last active super_admin
    const superAdminId = String(superAuth.user.id);
    const selfDisable = await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/administrators/${superAdminId}`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { status: 'disabled' }
    });
    expect(selfDisable.statusCode).toBe(409);
    expect(selfDisable.json().error.code).toBe('LAST_SUPERADMIN_PROTECTED');

    // Dashboard summary returns accurate counts
    const dashRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/dashboard/summary',
      headers: { cookie: superAuth.cookie }
    });
    expect(dashRes.statusCode).toBe(200);
    expect(dashRes.json().clients.total).toBe(2);
    expect(dashRes.json().clients.active).toBe(2);

    await built.app.close();
  });

  it('surfaces brute-force locked clients in admin endpoints and allows unlocking via active status', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');

    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        clientCode: 'CL-UXERA',
        companyName: 'Uxera Client',
        contactPerson: 'Uxera Ops',
        email: 'ops@uxera.local',
        username: 'uxera',
        password: 'UxeraStrong!2026',
        mustChangePassword: false
      }
    });
    expect(createRes.statusCode).toBe(201);
    const clientId = createRes.json().client.id as string;

    // Trigger brute-force lockout (5 failed login attempts by default)
    for (let i = 1; i <= 4; i++) {
      const bad = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { identifier: 'uxera', password: 'WrongPassword!' }
      });
      expect(bad.statusCode).toBe(401);
    }
    const lockRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'uxera', password: 'WrongPassword!' }
    });
    expect(lockRes.statusCode).toBe(423);
    expect(lockRes.json().error.code).toBe('ACCOUNT_LOCKED');

    // Admin list, status filter, detail, and dashboard summary all report the client as locked
    const lockedListRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/clients?status=locked',
      headers: { cookie: superAuth.cookie }
    });
    expect(lockedListRes.statusCode).toBe(200);
    expect(lockedListRes.json().items).toHaveLength(1);
    expect(lockedListRes.json().items[0].id).toBe(clientId);
    expect(lockedListRes.json().items[0].status).toBe('locked');
    expect(lockedListRes.json().items[0].failedLoginAttempts).toBe(5);
    expect(lockedListRes.json().items[0].lockedUntil).toBeTruthy();

    const activeListRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/clients?status=active',
      headers: { cookie: superAuth.cookie }
    });
    expect(activeListRes.statusCode).toBe(200);
    expect(activeListRes.json().items).toHaveLength(0);

    const detailRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/admin/clients/${clientId}`,
      headers: { cookie: superAuth.cookie }
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().client.status).toBe('locked');
    expect(detailRes.json().client.failedLoginAttempts).toBe(5);
    expect(detailRes.json().client.lockedUntil).toBeTruthy();

    const dashLockedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/dashboard/summary',
      headers: { cookie: superAuth.cookie }
    });
    expect(dashLockedRes.statusCode).toBe(200);
    expect(dashLockedRes.json().clients.locked).toBe(1);
    expect(dashLockedRes.json().clients.active).toBe(0);

    // Admin unlocks client by setting status to active
    const unlockRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/admin/clients/${clientId}/status`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { status: 'active' }
    });
    expect(unlockRes.statusCode).toBe(200);
    expect(unlockRes.json().client.status).toBe('active');
    expect(unlockRes.json().client.failedLoginAttempts).toBe(0);
    expect(unlockRes.json().client.lockedUntil).toBeNull();

    // Dashboard reflects active client and client can log in again
    const dashUnlockedRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/dashboard/summary',
      headers: { cookie: superAuth.cookie }
    });
    expect(dashUnlockedRes.statusCode).toBe(200);
    expect(dashUnlockedRes.json().clients.locked).toBe(0);
    expect(dashUnlockedRes.json().clients.active).toBe(1);

    await loginAs(built, 'uxera', 'UxeraStrong!2026');

    await built.app.close();
  });
});
