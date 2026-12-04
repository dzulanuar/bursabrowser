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
): Promise<{ cookie: string; csrfToken: string }> {
  const res = await built.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { identifier, password }
  });
  expect(res.statusCode).toBe(200);
  return {
    cookie: extractCookie(res.headers['set-cookie']),
    csrfToken: res.json().csrfToken
  };
}

describe('Phase 5 — Logging, Audit Trail Integrity (Test P), CSV Export & Settings', () => {
  let tempRepoDir: string;
  let cfg: AppConfig;
  let built: BuiltApp;

  beforeAll(async () => {
    tempRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bursabrowser-p5-'));
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Daily'), { recursive: true });
    const oldTime = new Date(Date.now() - 10_000);
    const f = path.join(tempRepoDir, 'Client A', 'Daily', 'feed.csv');
    await fs.writeFile(f, 'COL\n1\n');
    await fs.utimes(f, oldTime, oldTime);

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
        'ALTER TABLE audit.download_logs DISABLE TRIGGER trg_download_logs_immutable'
      );
      await migrator.query(
        'ALTER TABLE audit.file_activity_logs DISABLE TRIGGER trg_file_activity_logs_immutable'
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
          ('file_settle_ms', '2000'::jsonb, 'Settle window'),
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
        'ALTER TABLE audit.download_logs ENABLE TRIGGER trg_download_logs_immutable'
      );
      await migrator.query(
        'ALTER TABLE audit.file_activity_logs ENABLE TRIGGER trg_file_activity_logs_immutable'
      );
      await migrator.query(
        'ALTER TABLE audit.security_events ENABLE TRIGGER trg_security_events_immutable'
      );
    } finally {
      await migrator.end();
    }

    built = await buildApp(cfg, { databaseOverride: TEST_DB, enableLogger: false });

    const { appPool } = built.services.pools;
    const roles = await appPool.query<{ id: string; name: string }>(
      `SELECT id, name FROM app.roles`
    );
    const roleMap = new Map(roles.rows.map((r) => [r.name, r.id]));
    const pwHash = await built.services.auth.hashPassword('StrongPass!2026');

    await appPool.query(
      `INSERT INTO app.users (username, email, password_hash, role_id, full_name, status)
       VALUES
         ('superadmin_t', 'super@test.local', $1, $2, 'Super Admin', 'active'),
         ('admin_t', 'admin@test.local', $1, $3, 'Regular Admin', 'active')`,
      [pwHash, roleMap.get('super_admin'), roleMap.get('admin')]
    );
  });

  afterAll(async () => {
    if (built) await built.app.close();
    await fs.rm(tempRepoDir, { recursive: true, force: true });
  });

  it('Test P: verifies hash-chained audit integrity, blocks app-account tampering, and detects direct DB modification', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'StrongPass!2026');

    // Generate 3 distinct audited administrative actions
    const c1 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        clientCode: 'CL-P1',
        companyName: '=FORMULA_TEST_CO', // Tests CSV formula injection protection too
        contactPerson: 'Tester',
        email: 'p1@test.local',
        username: 'client_p1',
        password: 'ClientPass!2026',
        mustChangePassword: false
      }
    });
    expect(c1.statusCode).toBe(201);
    const clientId = c1.json().client.id as string;

    await built.app.inject({
      method: 'PATCH',
      url: `/api/v1/admin/clients/${clientId}`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { remarks: 'Updated remark' }
    });

    await built.app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { settings: { file_settle_ms: 3000 } }
    });

    // Verify clean chain via API
    const verifyClean = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/logs/audit-trail/verify',
      headers: { cookie: superAuth.cookie }
    });
    expect(verifyClean.statusCode).toBe(200);
    expect(verifyClean.json()).toEqual({
      valid: true,
      totalChecked: 3,
      brokenAtSeqNo: null,
      reason: null
    });

    // Attempt tampering via normal application & audit writer roles -> must be REJECTED
    const { appPool, auditPool } = built.services.pools;
    await expect(
      appPool.query(`UPDATE audit.admin_audit_logs SET action = 'forged' WHERE seq_no = 2`)
    ).rejects.toThrow();
    await expect(
      appPool.query(`DELETE FROM audit.download_logs`)
    ).rejects.toThrow();
    await expect(
      auditPool.query(`DELETE FROM audit.admin_audit_logs WHERE seq_no = 2`)
    ).rejects.toThrow();

    // Simulate privileged DB tampering on row #2 and verify detection
    const migrator = createMigratorPool(cfg, TEST_DB);
    try {
      await migrator.query(
        'ALTER TABLE audit.admin_audit_logs DISABLE TRIGGER trg_admin_audit_logs_immutable'
      );
      await migrator.query(
        `UPDATE audit.admin_audit_logs SET action = 'tampered_action' WHERE seq_no = 2`
      );
      await migrator.query(
        'ALTER TABLE audit.admin_audit_logs ENABLE TRIGGER trg_admin_audit_logs_immutable'
      );
    } finally {
      await migrator.end();
    }

    const verifyTampered = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/logs/audit-trail/verify',
      headers: { cookie: superAuth.cookie }
    });
    expect(verifyTampered.statusCode).toBe(200);
    expect(verifyTampered.json().valid).toBe(false);
    expect(verifyTampered.json().brokenAtSeqNo).toBe(2);

    await built.app.close();
  });

  it('supports filtering across all log modules, CSV export with MYT timestamps, and Super Admin settings updates', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'StrongPass!2026');
    const adminAuth = await loginAs(built, 'admin_t', 'StrongPass!2026');

    // Create client, assign folder, client browses & downloads
    const cRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        clientCode: 'CL-LOG',
        companyName: '=HYPERLINK("http://evil")',
        contactPerson: 'Log Tester',
        email: 'log@test.local',
        username: 'client_log',
        password: 'ClientPass!2026',
        mustChangePassword: false
      }
    });
    const clientId = cRes.json().client.id as string;

    const treeRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/admin/clients/${clientId}/folder-tree`,
      headers: { cookie: superAuth.cookie }
    });
    const rootId = (treeRes.json().tree as Array<{ id: string; repoRelPath: string }>).find(
      (n) => n.repoRelPath === 'Client A'
    )!.id;

    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { assignmentsToAdd: [{ folderId: rootId, scope: 'root_recursive' }] }
    });

    const clientAuth = await loginAs(built, 'client_log', 'ClientPass!2026');
    const dash = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientAuth.cookie }
    });
    const mountId = dash.json().mounts[0].mountId as string;

    const initDl = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/initiate',
      headers: { cookie: clientAuth.cookie, 'x-csrf-token': clientAuth.csrfToken },
      payload: { mountId, path: 'Daily/feed.csv' }
    });
    await built.app.inject({
      method: 'GET',
      url: initDl.json().downloadUrl,
      headers: { cookie: clientAuth.cookie }
    });

    // Query filtered logs
    const authRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/logs/authentication?username=client_log&eventType=login_success',
      headers: { cookie: adminAuth.cookie }
    });
    expect(authRes.statusCode).toBe(200);
    expect(authRes.json().items.length).toBe(1);

    const dlRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/logs/downloads?fileName=feed.csv&status=completed',
      headers: { cookie: adminAuth.cookie }
    });
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.json().items.length).toBe(1);

    const fileRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/logs/file-activity?username=client_log&activityType=download_completed',
      headers: { cookie: adminAuth.cookie }
    });
    expect(fileRes.statusCode).toBe(200);
    expect(fileRes.json().items.length).toBe(1);

    // Client denied access to admin logs
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/admin/logs/downloads',
          headers: { cookie: clientAuth.cookie }
        })
      ).statusCode
    ).toBe(403);

    // Regular admin without audit.export denied CSV export & audit verify
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/admin/logs/export?type=audit-trail',
          headers: { cookie: adminAuth.cookie }
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/admin/logs/audit-trail/verify',
          headers: { cookie: adminAuth.cookie }
        })
      ).statusCode
    ).toBe(403);

    // Super Admin CSV export includes MYT (+08:00), UTC, and neutralizes formula injection
    const csvRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/logs/export?type=audit-trail',
      headers: { cookie: superAuth.cookie }
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.body).toContain('"MYT Timestamp"');
    expect(csvRes.body).toContain('+08:00');
    expect(csvRes.body).toContain("'=HYPERLINK");

    // Settings update (Super Admin only)
    expect(
      (
        await built.app.inject({
          method: 'PUT',
          url: '/api/v1/admin/settings',
          headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
          payload: { settings: { password_min_length: 14 } }
        })
      ).statusCode
    ).toBe(403);

    const setRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/admin/settings',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { settings: { password_min_length: 14, file_settle_ms: 2500 } }
    });
    expect(setRes.statusCode).toBe(200);
    const updatedSettings = setRes.json().settings as Array<{ key: string; value: unknown }>;
    expect(updatedSettings.find((s) => s.key === 'password_min_length')?.value).toBe(14);

    // Invalid setting value rejected
    expect(
      (
        await built.app.inject({
          method: 'PUT',
          url: '/api/v1/admin/settings',
          headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
          payload: { settings: { password_min_length: 3 } }
        })
      ).statusCode
    ).toBe(400);

    await built.app.close();
  });
});
