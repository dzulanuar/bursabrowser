import crypto from 'node:crypto';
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

describe('Phase 4 — Client File Browser & Streaming Download Service (Tests K, L, O)', () => {
  let tempRepoDir: string;
  let cfg: AppConfig;
  let built: BuiltApp;

  beforeAll(async () => {
    tempRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bursabrowser-p4-'));
    cfg = loadConfig({
      PG_DATABASE: TEST_DB,
      REPO_ROOT: tempRepoDir,
      FILE_SETTLE_MS: 2000,
      PASSWORD_MIN_LENGTH: 12
    });
    await runMigrations(cfg, TEST_DB);
  });

  beforeEach(async () => {
    await fs.rm(tempRepoDir, { recursive: true, force: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Daily'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Historical'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Internal'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'DisabledDir'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client B', 'Daily'), { recursive: true });

    const settledTime = new Date(Date.now() - 10_000);
    const writeSettled = async (rel: string, content: string | Buffer) => {
      const full = path.join(tempRepoDir, rel);
      await fs.writeFile(full, content);
      await fs.utimes(full, settledTime, settledTime);
    };

    await writeSettled('Client A/Daily/alphabet.txt', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    await writeSettled('Client A/Daily/market-2026.csv', 'SYM,PX\nBURSA,8.90\n');
    await writeSettled('Client A/Historical/archive.zip', crypto.randomBytes(65536));
    await writeSettled('Client A/Internal/secret.csv', 'SECRET_ROW');
    await writeSettled('Client A/DisabledDir/disabled.txt', 'DISABLED_ROW');
    await writeSettled('Client B/Daily/clientb-feed.txt', 'CLIENT_B_DATA_ONLY');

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
        VALUES ('file_settle_ms', '2000'::jsonb, 'Settle ms')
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
       VALUES ('superadmin_t', 'super@test.local', $1, $2, 'Super Admin', 'active')`,
      [pwHash, roleRes.rows[0]!.id]
    );
  });

  afterAll(async () => {
    if (built) await built.app.close();
    await fs.rm(tempRepoDir, { recursive: true, force: true });
  });

  async function setupClientWithMounts() {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');

    const mkClient = async (code: string, username: string) => {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/admin/clients',
        headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
        payload: {
          clientCode: code,
          companyName: `Company ${code}`,
          contactPerson: `Person ${code}`,
          email: `${username}@test.local`,
          username,
          password: 'ClientPass!2026',
          mustChangePassword: false
        }
      });
      return res.json().client.id as string;
    };

    const clientAId = await mkClient('CL-A', 'client_a');
    const clientBId = await mkClient('CL-B', 'client_b');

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

    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientAId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        assignmentsToAdd: [{ folderId: byPath.get('Client A')!, scope: 'root_recursive' }],
        rulesToSet: [
          { folderId: byPath.get('Client A/Internal')!, effect: 'hidden' },
          { folderId: byPath.get('Client A/DisabledDir')!, effect: 'disabled' }
        ]
      }
    });

    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientBId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        assignmentsToAdd: [{ folderId: byPath.get('Client B')!, scope: 'root_recursive' }]
      }
    });

    return { superAuth, clientAId, clientBId, byPath };
  }

  it('browses, searches, sorts, paginates without exposing physical paths or hidden/disabled folders', async () => {
    await setupClientWithMounts();
    const clientA = await loginAs(built, 'client_a', 'ClientPass!2026');

    const dashRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientA.cookie }
    });
    expect(dashRes.statusCode).toBe(200);
    const mountId = dashRes.json().mounts[0].mountId as string;

    // Tree excludes Internal (hidden) and DisabledDir (disabled)
    const treeRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/tree',
      headers: { cookie: clientA.cookie }
    });
    expect(treeRes.statusCode).toBe(200);
    const treeStr = JSON.stringify(treeRes.json());
    expect(treeStr).toContain('Daily');
    expect(treeStr).toContain('Historical');
    expect(treeStr).not.toContain('Internal');
    expect(treeStr).not.toContain('DisabledDir');
    expect(treeStr).not.toContain(tempRepoDir);

    // Browse Daily with sort=size desc & pagination
    const browseRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/portal/browse?mountId=${mountId}&path=Daily&sortBy=size&sortDir=desc&page=1&pageSize=1`,
      headers: { cookie: clientA.cookie }
    });
    expect(browseRes.statusCode).toBe(200);
    expect(browseRes.json().files).toHaveLength(1);
    expect(browseRes.json().pagination.totalItems).toBe(2);
    expect(browseRes.json().pagination.totalPages).toBe(2);

    // Search cannot find secret.csv inside hidden Internal folder
    const searchSecret = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/search?q=secret',
      headers: { cookie: clientA.cookie }
    });
    expect(searchSecret.statusCode).toBe(200);
    expect(searchSecret.json().items).toHaveLength(0);

    // Direct access to hidden / disabled / traversal returns uniform 404
    for (const evil of ['Internal', 'Internal/secret.csv', 'DisabledDir', '../Client B']) {
      const res = await built.app.inject({
        method: 'GET',
        url: `/api/v1/portal/browse?mountId=${mountId}&path=${encodeURIComponent(evil)}`,
        headers: { cookie: clientA.cookie }
      });
      expect(res.statusCode).toBe(404);
    }

    await built.app.close();
  });

  it('Tests K & L & Range Re-Authorization: legacy writer safety, Range 206/416, mid-stream revocation, and complete download lifecycle logs', async () => {
    const { superAuth, clientAId, byPath } = await setupClientWithMounts();
    const clientA = await loginAs(built, 'client_a', 'ClientPass!2026');

    const dashRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientA.cookie }
    });
    const mountId = dashRes.json().mounts[0].mountId as string;

    // Test K: FileMaker.exe / PriceDownloader.exe temp & unsettled files vs completed files
    await fs.writeFile(path.join(tempRepoDir, 'Client A', 'Daily', 'maker.tmp'), 'TEMP');
    await fs.writeFile(path.join(tempRepoDir, 'Client A', 'Daily', 'writing.csv'), 'IN_FLIGHT');

    const browseRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/portal/browse?mountId=${mountId}&path=Daily`,
      headers: { cookie: clientA.cookie }
    });
    const names = (browseRes.json().files as Array<{ name: string; isReadyForDownload: boolean }>).map(
      (f) => [f.name, f.isReadyForDownload]
    );
    expect(names).not.toContainEqual(['maker.tmp', expect.anything()]);
    expect(names).toContainEqual(['writing.csv', false]);
    expect(names).toContainEqual(['alphabet.txt', true]);

    // Initiating download of in-flight file rejected with 409
    const inFlightInit = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/initiate',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: { mountId, path: 'Daily/writing.csv' }
    });
    expect(inFlightInit.statusCode).toBe(409);

    // Initiate download of completed file alphabet.txt (26 bytes)
    const initRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/initiate',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: { mountId, path: 'Daily/alphabet.txt' }
    });
    expect(initRes.statusCode).toBe(201);
    const { downloadSessionId, downloadUrl } = initRes.json();

    // Range part 1: bytes=0-4 -> 206 Partial Content
    const r1 = await built.app.inject({
      method: 'GET',
      url: downloadUrl,
      headers: { cookie: clientA.cookie, range: 'bytes=0-4' }
    });
    expect(r1.statusCode).toBe(206);
    expect(r1.headers['content-range']).toBe('bytes 0-4/26');
    expect(r1.body).toBe('ABCDE');

    // Range out-of-bounds -> 416
    const rBad = await built.app.inject({
      method: 'GET',
      url: downloadUrl,
      headers: { cookie: clientA.cookie, range: 'bytes=100-200' }
    });
    expect(rBad.statusCode).toBe(416);

    // Full download -> 200 OK
    const fullRes = await built.app.inject({
      method: 'GET',
      url: downloadUrl,
      headers: { cookie: clientA.cookie }
    });
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.body).toBe('ABCDEFGHIJKLMNOPQRSTUVWXYZ');

    // Test L: Verify lifecycle logs (requested, started, completed, rejected) & client history
    const logsRes = await built.services.pools.appPool.query<{
      status: string;
      bytes_transferred: string;
    }>(
      `SELECT status, bytes_transferred::text
       FROM audit.download_logs
       WHERE download_session_id = $1
       ORDER BY id ASC`,
      [downloadSessionId]
    );
    const statuses = logsRes.rows.map((r) => r.status);
    expect(statuses).toContain('requested');
    expect(statuses).toContain('started');
    expect(statuses).toContain('completed');
    expect(statuses).toContain('rejected');
    expect(
      logsRes.rows.some((r) => r.status === 'completed' && Number(r.bytes_transferred) === 26)
    ).toBe(true);

    const historyRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/downloads/history',
      headers: { cookie: clientA.cookie }
    });
    expect(historyRes.statusCode).toBe(200);
    expect(historyRes.json().items.length).toBeGreaterThanOrEqual(3);

    // Mid-stream permission revocation: Hide Daily -> Range part 2 must be denied immediately!
    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientAId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        rulesToSet: [{ folderId: byPath.get('Client A/Daily')!, effect: 'hidden' }]
      }
    });

    const r2Revoked = await built.app.inject({
      method: 'GET',
      url: downloadUrl,
      headers: { cookie: clientA.cookie, range: 'bytes=5-' }
    });
    expect(r2Revoked.statusCode).toBe(404);

    await built.app.close();
  });

  it('Test O: handles concurrent downloads across multiple clients safely and blocks cross-client download URLs', async () => {
    await setupClientWithMounts();
    const clientA = await loginAs(built, 'client_a', 'ClientPass!2026');
    const clientB = await loginAs(built, 'client_b', 'ClientPass!2026');

    const dashA = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientA.cookie }
    });
    const dashB = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientB.cookie }
    });
    const mountA = dashA.json().mounts[0].mountId as string;
    const mountB = dashB.json().mounts[0].mountId as string;

    const initA = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/initiate',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: { mountId: mountA, path: 'Historical/archive.zip' }
    });
    const initB = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/initiate',
      headers: { cookie: clientB.cookie, 'x-csrf-token': clientB.csrfToken },
      payload: { mountId: mountB, path: 'Daily/clientb-feed.txt' }
    });

    const urlA = initA.json().downloadUrl as string;
    const urlB = initB.json().downloadUrl as string;

    // Client B attempting to use Client A's downloadUrl is rejected and logged
    const hijackRes = await built.app.inject({
      method: 'GET',
      url: urlA,
      headers: { cookie: clientB.cookie }
    });
    expect(hijackRes.statusCode).toBe(404);

    // Concurrent downloads across Client A (4 concurrent 64KB zip downloads) and Client B (2 concurrent)
    const expectedZip = await fs.readFile(
      path.join(tempRepoDir, 'Client A', 'Historical', 'archive.zip')
    );
    const expectedZipHash = crypto.createHash('sha256').update(expectedZip).digest('hex');

    const results = await Promise.all([
      built.app.inject({ method: 'GET', url: urlA, headers: { cookie: clientA.cookie } }),
      built.app.inject({ method: 'GET', url: urlA, headers: { cookie: clientA.cookie } }),
      built.app.inject({ method: 'GET', url: urlA, headers: { cookie: clientA.cookie } }),
      built.app.inject({ method: 'GET', url: urlA, headers: { cookie: clientA.cookie } }),
      built.app.inject({ method: 'GET', url: urlB, headers: { cookie: clientB.cookie } }),
      built.app.inject({ method: 'GET', url: urlB, headers: { cookie: clientB.cookie } })
    ]);

    for (let i = 0; i < 4; i++) {
      expect(results[i]!.statusCode).toBe(200);
      const hash = crypto.createHash('sha256').update(results[i]!.rawPayload).digest('hex');
      expect(hash).toBe(expectedZipHash);
    }
    for (let i = 4; i < 6; i++) {
      expect(results[i]!.statusCode).toBe(200);
      expect(results[i]!.body).toBe('CLIENT_B_DATA_ONLY');
    }

    await built.app.close();
  });
});
