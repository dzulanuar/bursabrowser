import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createMigratorPool } from '../src/db/pools.js';
import { buildApp, type BuiltApp } from '../src/app.js';
import { PathSecurityError } from '../src/services/filesystem.service.js';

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

describe('Phase 3 — Filesystem Discovery, Folder Assignment & Permission Engine (Tests B-J, M)', () => {
  let tempRepoDir: string;
  let outsideSecretDir: string;
  let cfg: AppConfig;
  let built: BuiltApp;

  beforeAll(async () => {
    tempRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bursabrowser-p3-repo-'));
    outsideSecretDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bursabrowser-p3-outside-'));
    await fs.writeFile(path.join(outsideSecretDir, 'outside.txt'), 'TOP_SECRET');

    cfg = loadConfig({
      PG_DATABASE: TEST_DB,
      REPO_ROOT: tempRepoDir,
      FILE_SETTLE_MS: 2000,
      PASSWORD_MIN_LENGTH: 12
    });
    await runMigrations(cfg, TEST_DB);
  });

  beforeEach(async () => {
    // Clean physical temp repo and recreate deterministic tree
    await fs.rm(tempRepoDir, { recursive: true, force: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Daily'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Historical'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Reports'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Internal', 'Reports'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Parent', 'Child'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client B', 'Daily'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Shared', 'Daily'), { recursive: true });

    await fs.writeFile(path.join(tempRepoDir, 'Client A', 'Daily', 'stock-price.txt'), 'BURSA|100');
    await fs.writeFile(
      path.join(tempRepoDir, 'Client A', 'Internal', 'secret.csv'),
      'secret,value'
    );
    await fs.writeFile(
      path.join(tempRepoDir, 'Client A', 'Internal', 'Reports', 'report.pdf'),
      'pdfdata'
    );
    await fs.writeFile(path.join(tempRepoDir, 'Client B', 'Daily', 'clientb.txt'), 'CLIENT_B_ONLY');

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
    await fs.rm(outsideSecretDir, { recursive: true, force: true });
  });

  async function createTestClient(
    superAuth: { cookie: string; csrfToken: string },
    code: string,
    username: string
  ): Promise<string> {
    const res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/admin/clients',
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        clientCode: code,
        companyName: `Company ${code}`,
        contactPerson: `Contact ${code}`,
        email: `${username}@test.local`,
        username,
        password: 'ClientPass!2026',
        mustChangePassword: false
      }
    });
    expect(res.statusCode).toBe(201);
    return res.json().client.id as string;
  }

  it('Tests B, D, E, F, G, H, I, M: root/multi-root assignment, hidden/disabled precedence, restoration, dynamic folders, isolation, preview & audit', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');
    const clientAId = await createTestClient(superAuth, 'CL-A', 'client_a');
    const clientBId = await createTestClient(superAuth, 'CL-B', 'client_b');

    // Discover repository tree
    const treeRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/admin/clients/${clientAId}/folder-tree`,
      headers: { cookie: superAuth.cookie }
    });
    expect(treeRes.statusCode).toBe(200);
    const initialNodes = treeRes.json().tree as Array<{ id: string; repoRelPath: string }>;
    const byPath = new Map(initialNodes.map((n) => [n.repoRelPath, n.id]));

    const rootAId = byPath.get('Client A')!;
    const internalAId = byPath.get('Client A/Internal')!;
    const parentAId = byPath.get('Client A/Parent')!;
    const childAId = byPath.get('Client A/Parent/Child')!;
    const dailyAId = byPath.get('Client A/Daily')!;
    const sharedDailyId = byPath.get('Shared/Daily')!;
    const rootBId = byPath.get('Client B')!;

    // Preview impact before saving (Test B + E)
    const previewRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/admin/clients/${clientAId}/permissions/preview`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        assignmentsToAdd: [{ folderId: rootAId, scope: 'root_recursive' }],
        rulesToSet: [{ folderId: internalAId, effect: 'hidden' }]
      }
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.json().summary.granted).toBeGreaterThanOrEqual(5);

    // Apply Root A + Hide Client A/Internal + Multi-mount Shared/Daily & Client B root (Tests B, D, E)
    const applyRes = await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientAId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        assignmentsToAdd: [
          { folderId: rootAId, scope: 'root_recursive' },
          { folderId: sharedDailyId, scope: 'subfolder_recursive' },
          { folderId: rootBId, scope: 'root_recursive' }
        ],
        rulesToSet: [{ folderId: internalAId, effect: 'hidden', reason: 'Internal only' }]
      }
    });
    expect(applyRes.statusCode).toBe(200);

    const { permissionEval } = built.services;

    // Test B: Root A descendants accessible
    expect((await permissionEval.evaluateFolder(clientAId, 'Client A/Daily')).accessible).toBe(true);
    expect((await permissionEval.evaluateFolder(clientAId, 'Client A/Historical')).state).toBe(
      'INHERITED'
    );

    // Test D: Multiple roots + subfolder mount accessible without collision
    const mounts = await permissionEval.getActiveAssignments(clientAId);
    expect(mounts.map((m) => m.repoRelPath).sort()).toEqual([
      'Client A',
      'Client B',
      'Shared/Daily'
    ]);
    expect((await permissionEval.evaluateFolder(clientAId, 'Client B/Daily')).accessible).toBe(true);
    expect((await permissionEval.evaluateFolder(clientAId, 'Shared/Daily')).accessible).toBe(true);

    // Test E: Hidden subfolder & all nested files/folders blocked
    const evalInternal = await permissionEval.evaluateFolder(clientAId, 'Client A/Internal');
    expect(evalInternal.accessible).toBe(false);
    expect(evalInternal.state).toBe('HIDDEN');
    expect(
      (await permissionEval.evaluateFile(clientAId, 'Client A/Internal/secret.csv')).accessible
    ).toBe(false);
    expect(
      (await permissionEval.evaluateFolder(clientAId, 'Client A/Internal/Reports')).accessible
    ).toBe(false);
    expect(
      (await permissionEval.evaluateFile(clientAId, 'Client A/Internal/Reports/report.pdf'))
        .accessible
    ).toBe(false);

    // Test I: Cross-client isolation (Client B has no assignments yet)
    expect((await permissionEval.evaluateFolder(clientBId, 'Client A/Daily')).accessible).toBe(
      false
    );
    expect((await permissionEval.evaluateFolder(clientBId, 'Client B/Daily')).accessible).toBe(
      false
    );

    // Test F: Disabled parent blocks child even if child has direct assignment
    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientAId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        assignmentsToAdd: [{ folderId: childAId, scope: 'subfolder_recursive' }],
        rulesToSet: [{ folderId: parentAId, effect: 'disabled' }]
      }
    });
    const disabledChild = await permissionEval.evaluateFolder(clientAId, 'Client A/Parent/Child');
    expect(disabledChild.accessible).toBe(false);
    expect(disabledChild.state).toBe('DISABLED');

    // Test G: Re-enable Parent -> Child access immediately restored
    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientAId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        rulesToClear: [{ folderId: parentAId, effect: 'disabled' }]
      }
    });
    expect(
      (await permissionEval.evaluateFolder(clientAId, 'Client A/Parent/Child')).accessible
    ).toBe(true);

    // Rule 6: Explicitly revoked subfolder under assigned root is NOT restored by inheritance
    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientAId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        rulesToSet: [{ folderId: dailyAId, effect: 'revoked' }]
      }
    });
    const revokedDaily = await permissionEval.evaluateFolder(clientAId, 'Client A/Daily');
    expect(revokedDaily.accessible).toBe(false);
    expect(revokedDaily.state).toBe('REVOKED');

    // Test H: Dynamic folder created under assigned root inherits immediately
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Dynamic2026', 'Sub'), { recursive: true });
    const dynamicUnderRoot = await permissionEval.evaluateFolder(
      clientAId,
      'Client A/Dynamic2026/Sub'
    );
    expect(dynamicUnderRoot.accessible).toBe(true);
    expect(dynamicUnderRoot.state).toBe('INHERITED');

    // Test M: Audit log captures permission modifications with client, prev/new values & valid hash chain
    const auditRows = await built.services.pools.auditPool.query<{
      action: string;
      affected_client_id: string;
      previous_value: unknown;
      new_value: unknown;
    }>(
      `SELECT action, affected_client_id, previous_value, new_value
       FROM audit.admin_audit_logs
       WHERE action = 'permissions_modified' AND affected_client_id = $1
       ORDER BY seq_no ASC`,
      [clientAId]
    );
    expect(auditRows.rowCount).toBe(4);
    expect(auditRows.rows[0]!.previous_value).toBeTruthy();
    expect(auditRows.rows[0]!.new_value).toBeTruthy();
    expect((await built.services.audit.verifyHashChain()).valid).toBe(true);

    // Clients cannot access admin folder routes
    const clientAuth = await loginAs(built, 'client_a', 'ClientPass!2026');
    const clientProbe = await built.app.inject({
      method: 'GET',
      url: '/api/v1/admin/repository/tree',
      headers: { cookie: clientAuth.cookie }
    });
    expect(clientProbe.statusCode).toBe(403);

    await built.app.close();
  });

  it('Tests C & H: individual subfolder assignment isolates siblings and new sibling folders', async () => {
    const superAuth = await loginAs(built, 'superadmin_t', 'SuperAdmin!2026');
    const clientAId = await createTestClient(superAuth, 'CL-SUB', 'client_sub');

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
        assignmentsToAdd: [
          { folderId: byPath.get('Client A/Daily')!, scope: 'subfolder_recursive' },
          { folderId: byPath.get('Client A/Historical')!, scope: 'subfolder_recursive' }
        ]
      }
    });

    const { permissionEval } = built.services;
    expect((await permissionEval.evaluateFolder(clientAId, 'Client A/Daily')).accessible).toBe(true);
    expect((await permissionEval.evaluateFolder(clientAId, 'Client A/Historical')).accessible).toBe(
      true
    );
    expect((await permissionEval.evaluateFolder(clientAId, 'Client A')).accessible).toBe(false);
    expect((await permissionEval.evaluateFolder(clientAId, 'Client A/Reports')).accessible).toBe(
      false
    );
    expect((await permissionEval.evaluateFolder(clientAId, 'Client A/Internal')).accessible).toBe(
      false
    );

    // Dynamic sibling outside assigned subfolders remains inaccessible
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'NewSiblingFolder'), { recursive: true });
    expect(
      (await permissionEval.evaluateFolder(clientAId, 'Client A/NewSiblingFolder')).accessible
    ).toBe(false);

    await built.app.close();
  });

  it('Test J & Legacy Writer Safety: blocks path traversal, ADS colons, NTFS junctions, and detects active/temp files', async () => {
    const { filesystem } = built.services;

    // Traversal & Windows path smuggling vectors
    const evilPaths = [
      '../Client B/Daily',
      '..\\Client B',
      'Client A/../../etc/passwd',
      '%2e%2e/Client B',
      'C:\\Ftp Services\\Client A',
      'Client A/Daily/stock-price.txt::$DATA',
      'Client A/Internal.',
      'Client A/CON'
    ];

    for (const evil of evilPaths) {
      await expect(filesystem.resolveSafePath(evil)).rejects.toThrow(PathSecurityError);
    }

    // Create an NTFS junction (Windows) or symlink (POSIX) inside Client A pointing outside REPO_ROOT
    const linkPath = path.join(tempRepoDir, 'Client A', 'EscapeJunction');
    if (process.platform === 'win32') {
      execFileSync('cmd.exe', ['/c', 'mklink', '/J', linkPath, outsideSecretDir]);
    } else {
      await fs.symlink(outsideSecretDir, linkPath, 'dir');
    }

    await expect(filesystem.resolveSafePath('Client A/EscapeJunction')).rejects.toThrow(
      PathSecurityError
    );
    await expect(
      filesystem.resolveSafePath('Client A/EscapeJunction/outside.txt', 'file')
    ).rejects.toThrow(PathSecurityError);

    // scanDirectories must NEVER register EscapeJunction
    const scanned = await filesystem.scanDirectories();
    expect(scanned.some((d) => d.repoRelPath.includes('EscapeJunction'))).toBe(false);

    // Legacy writer safety: temp file & recently modified file vs settled file
    const tempFile = path.join(tempRepoDir, 'Client A', 'Daily', 'price.tmp');
    const freshFile = path.join(tempRepoDir, 'Client A', 'Daily', 'fresh.csv');
    const settledFile = path.join(tempRepoDir, 'Client A', 'Daily', 'settled.csv');
    await fs.writeFile(tempFile, 'partial');
    await fs.writeFile(freshFile, 'writing...');
    await fs.writeFile(settledFile, 'complete');
    const oldTime = new Date(Date.now() - 10_000);
    await fs.utimes(settledFile, oldTime, oldTime);

    const listing = await filesystem.listDirectory('Client A/Daily');
    const tmpEntry = listing.files.find((f) => f.name === 'price.tmp')!;
    const freshEntry = listing.files.find((f) => f.name === 'fresh.csv')!;
    const settledEntry = listing.files.find((f) => f.name === 'settled.csv')!;

    expect(tmpEntry.isIgnoredTemp).toBe(true);
    expect(tmpEntry.isReadyForDownload).toBe(false);
    expect(freshEntry.isReadyForDownload).toBe(false);
    expect(freshEntry.inProgressReason).toBe('RECENTLY_MODIFIED_SETTLE_WAIT');
    expect(settledEntry.isReadyForDownload).toBe(true);

    await built.app.close();
  });
});
