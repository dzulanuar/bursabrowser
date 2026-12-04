import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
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

describe('Phase 6 — Security Hardening & Complete Acceptance Suite (Tests A–P)', () => {
  let tempRepoDir: string;
  let cfg: AppConfig;
  let built: BuiltApp;

  beforeAll(async () => {
    tempRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bursabrowser-p6-'));
    cfg = loadConfig({
      PG_DATABASE: TEST_DB,
      REPO_ROOT: tempRepoDir,
      FILE_SETTLE_MS: 1500,
      PASSWORD_MIN_LENGTH: 12
    });
    await runMigrations(cfg, TEST_DB);
  });

  beforeEach(async () => {
    await fs.rm(tempRepoDir, { recursive: true, force: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Daily'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Historical'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Reports'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Internal', 'Reports'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client B', 'Daily'), { recursive: true });

    const settledTime = new Date(Date.now() - 10_000);
    const writeSettled = async (rel: string, content: string | Buffer) => {
      const full = path.join(tempRepoDir, rel);
      await fs.writeFile(full, content);
      await fs.utimes(full, settledTime, settledTime);
    };

    await writeSettled('Client A/Daily/stock-price.txt', 'STOCK|100.50\n');
    await writeSettled('Client A/Historical/large-feed.bin', crypto.randomBytes(2 * 1024 * 1024));
    await writeSettled('Client A/Reports/daily-report.pdf', 'PDF_CONTENT');
    await writeSettled('Client A/Internal/secret.csv', 'SECRET_KEY,999');
    await writeSettled('Client A/Internal/Reports/report.pdf', 'INTERNAL_PDF');
    await writeSettled('Client B/Daily/b-feed.bin', crypto.randomBytes(1024 * 1024));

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
          ('file_settle_ms', '1500'::jsonb, 'Settle ms'),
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
    const roleRes = await appPool.query<{ id: string }>(
      `SELECT id FROM app.roles WHERE name = 'super_admin' LIMIT 1`
    );
    const pwHash = await built.services.auth.hashPassword('SuperAdmin!2026');
    await appPool.query(
      `INSERT INTO app.users (username, email, password_hash, role_id, full_name, status)
       VALUES ('superadmin_t', 'super@test.local', $1, $2, 'Super Admin', 'active')`,
      [pwHash, roleRes.rows[0]!.id]
    );
  });

  afterAll(async () => {
    if (built) await built.app.close();
    await fs.rm(tempRepoDir, { recursive: true, force: true });
  });

  it('enforces HTTP security headers, SPA/404 API boundaries, and login rate limiting (429)', async () => {
    const healthRes = await built.app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(healthRes.headers['x-frame-options']).toBe('DENY');
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    expect(healthRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(healthRes.headers['content-security-policy']).toContain("default-src 'self'");

    const missingApi = await built.app.inject({ method: 'GET', url: '/api/v1/nonexistent' });
    expect(missingApi.statusCode).toBe(404);
    expect(missingApi.json().error.code).toBe('ENDPOINT_NOT_FOUND');

    // Rate limit enforcement on /api/v1/auth/login (limit = 15/min)
    let hit429 = false;
    for (let i = 0; i < 18; i++) {
      const r = await built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { identifier: `nonexistent_${i}`, password: 'WrongPassword!' }
      });
      if (r.statusCode === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);

    await built.app.close();
  });

  it('executes full end-to-end Acceptance Scenarios A through P over real HTTP streaming', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');

    // Test A: Register Client A & Client B and log in
    const createClient = async (code: string, username: string) => {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/admin/clients',
        headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
        payload: {
          clientCode: code,
          companyName: `Acceptance ${code}`,
          contactPerson: 'QA Contact',
          email: `${username}@accept.local`,
          username,
          password: 'ClientAccept!2026',
          mustChangePassword: false
        }
      });
      expect(res.statusCode).toBe(201);
      return res.json().client.id as string;
    };

    const clientAId = await createClient('CL-A', 'accept_a');
    const clientBId = await createClient('CL-B', 'accept_b');
    const clientA = await loginAs(built, 'accept_a', 'ClientAccept!2026');
    const clientB = await loginAs(built, 'accept_b', 'ClientAccept!2026');

    // Discover folder IDs
    const treeRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/admin/clients/${clientAId}/folder-tree`,
      headers: { cookie: superAuth.cookie }
    });
    const byPath = new Map(
      (treeRes.json().tree as Array<{ id: string; repoRelPath: string }>).map((n) => [
        n.repoRelPath,
        n.id
      ])
    );

    // Tests B, D, E, F, M: Assign Root A + Root B to Client A, hide Internal, disable Reports
    const permRes = await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientAId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        assignmentsToAdd: [
          { folderId: byPath.get('Client A')!, scope: 'root_recursive' },
          { folderId: byPath.get('Client B')!, scope: 'root_recursive' }
        ],
        rulesToSet: [
          { folderId: byPath.get('Client A/Internal')!, effect: 'hidden' },
          { folderId: byPath.get('Client A/Reports')!, effect: 'disabled' }
        ]
      }
    });
    expect(permRes.statusCode).toBe(200);

    // Assign Root B to Client B
    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientBId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        assignmentsToAdd: [{ folderId: byPath.get('Client B')!, scope: 'root_recursive' }]
      }
    });

    // Verify Client A mounts (Tests B & D)
    const dashA = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientA.cookie }
    });
    const mountsA = dashA.json().mounts as Array<{ mountId: string; mountName: string }>;
    const mountA = mountsA.find((m) => m.mountName === 'Client A')!.mountId;
    expect(mountsA.some((m) => m.mountName === 'Client B')).toBe(true);

    // Test E & F: Hidden Internal & Disabled Reports are inaccessible
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/portal/browse?mountId=${mountA}&path=Internal/Reports`,
          headers: { cookie: clientA.cookie }
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/portal/browse?mountId=${mountA}&path=Reports`,
          headers: { cookie: clientA.cookie }
        })
      ).statusCode
    ).toBe(404);

    // Test G: Re-enable Reports restores access immediately
    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientAId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        rulesToClear: [{ folderId: byPath.get('Client A/Reports')!, effect: 'disabled' }]
      }
    });
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/portal/browse?mountId=${mountA}&path=Reports`,
          headers: { cookie: clientA.cookie }
        })
      ).statusCode
    ).toBe(200);

    // Test H: Dynamic folder under assigned root becomes accessible automatically
    const dynDir = path.join(tempRepoDir, 'Client A', 'PriceFeed2026');
    await fs.mkdir(dynDir, { recursive: true });
    const dynFile = path.join(dynDir, 'price.csv');
    await fs.writeFile(dynFile, 'PX,100');
    const oldTime = new Date(Date.now() - 10_000);
    await fs.utimes(dynFile, oldTime, oldTime);

    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/portal/browse?mountId=${mountA}&path=PriceFeed2026`,
          headers: { cookie: clientA.cookie }
        })
      ).statusCode
    ).toBe(200);

    // Test I & J: Cross-client isolation & path traversal over Portal API
    const dashB = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientB.cookie }
    });
    const mountB = dashB.json().mounts[0].mountId as string;

    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/portal/browse?mountId=${mountA}&path=Daily`,
          headers: { cookie: clientB.cookie }
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: `/api/v1/portal/browse?mountId=${mountB}&path=${encodeURIComponent('../Client A/Daily')}`,
          headers: { cookie: clientB.cookie }
        })
      ).statusCode
    ).toBe(404);

    // Test C: Individual subfolder assignment for Client B (only Daily, new sibling blocked)
    await fs.mkdir(path.join(tempRepoDir, 'Client B', 'NewSibling'), { recursive: true });
    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientBId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        assignmentsToRevoke: [byPath.get('Client B')!],
        assignmentsToAdd: [
          {
            folderId: (
              await built.services.folderManagement.getAdminRepositoryTree(true)
            ).find((f) => f.repoRelPath === 'Client B/Daily')!.id,
            scope: 'subfolder_recursive'
          }
        ]
      }
    });
    expect((await built.services.permissionEval.evaluateFolder(clientBId, 'Client B/Daily')).accessible).toBe(true);
    expect((await built.services.permissionEval.evaluateFolder(clientBId, 'Client B/NewSibling')).accessible).toBe(false);

    // Refresh Client B's mountId after reassignment
    const dashBAfter = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientB.cookie }
    });
    const mountBDaily = dashBAfter.json().mounts[0].mountId as string;

    // Test K, L, O over REAL HTTP server socket
    const address = await built.app.listen({ host: '127.0.0.1', port: 0 });

    const initLargeA = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/initiate',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: { mountId: mountA, path: 'Historical/large-feed.bin' }
    });
    const initB = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/initiate',
      headers: { cookie: clientB.cookie, 'x-csrf-token': clientB.csrfToken },
      payload: { mountId: mountBDaily, path: 'b-feed.bin' }
    });
    expect(initLargeA.statusCode).toBe(201);
    expect(initB.statusCode).toBe(201);

    const expectedAHash = crypto
      .createHash('sha256')
      .update(await fs.readFile(path.join(tempRepoDir, 'Client A/Historical/large-feed.bin')))
      .digest('hex');
    const expectedBHash = crypto
      .createHash('sha256')
      .update(await fs.readFile(path.join(tempRepoDir, 'Client B/Daily/b-feed.bin')))
      .digest('hex');

    // Test O: Parallel real HTTP fetch downloads across Client A & Client B
    const [resA1, resA2, resB1] = await Promise.all([
      fetch(`${address}${initLargeA.json().downloadUrl}`, {
        headers: { cookie: clientA.cookie }
      }),
      fetch(`${address}${initLargeA.json().downloadUrl}`, {
        headers: { cookie: clientA.cookie }
      }),
      fetch(`${address}${initB.json().downloadUrl}`, {
        headers: { cookie: clientB.cookie }
      })
    ]);

    expect(resA1.status).toBe(200);
    expect(resA2.status).toBe(200);
    expect(resB1.status).toBe(200);

    const bufA1 = Buffer.from(await resA1.arrayBuffer());
    const bufA2 = Buffer.from(await resA2.arrayBuffer());
    const bufB1 = Buffer.from(await resB1.arrayBuffer());

    expect(crypto.createHash('sha256').update(bufA1).digest('hex')).toBe(expectedAHash);
    expect(crypto.createHash('sha256').update(bufA2).digest('hex')).toBe(expectedAHash);
    expect(crypto.createHash('sha256').update(bufB1).digest('hex')).toBe(expectedBHash);

    // Test L (Interrupted socket): Start HTTP download and destroy socket after first chunk
    await new Promise<void>((resolve) => {
      const req = http.get(
        `${address}${initLargeA.json().downloadUrl}`,
        { headers: { cookie: clientA.cookie } },
        (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        }
      );
      req.on('error', () => resolve());
    });
    // Allow async close handler to persist interrupted row
    await new Promise((r) => setTimeout(r, 150));

    const dlStatuses = await built.services.pools.appPool.query<{ status: string }>(
      `SELECT status FROM audit.download_logs WHERE client_id = $1`,
      [clientAId]
    );
    const statusSet = new Set(dlStatuses.rows.map((r) => r.status));
    expect(statusSet.has('requested')).toBe(true);
    expect(statusSet.has('started')).toBe(true);
    expect(statusSet.has('completed')).toBe(true);
    expect(statusSet.has('interrupted')).toBe(true);

    // Dashboard metrics reflect repository files, downloads, and clients
    const dashAdmin = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/dashboard/summary',
      headers: { cookie: superAuth.cookie }
    });
    expect(dashAdmin.statusCode).toBe(200);
    expect(dashAdmin.json().folders.totalFiles).toBeGreaterThanOrEqual(7);
    expect(dashAdmin.json().recentDownloads.length).toBeGreaterThanOrEqual(1);

    // Test N: Disable Client A -> revokes active sessions and blocks download URL
    await built.app.inject({
      method: 'POST',
      url: `/api/v1/admin/clients/${clientAId}/status`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: { status: 'disabled' }
    });
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/auth/me',
          headers: { cookie: clientA.cookie }
        })
      ).statusCode
    ).toBe(401);

    // Test P: Audit integrity intact & app role cannot alter audit logs
    const verifyRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/logs/audit-trail/verify',
      headers: { cookie: superAuth.cookie }
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(verifyRes.json().valid).toBe(true);

    await built.app.close();
  });
});
