import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type AppConfig } from '../src/config/env.js';
import { runMigrations } from '../src/db/migrate.js';
import { createMigratorPool } from '../src/db/pools.js';
import { buildApp, type BuiltApp } from '../src/app.js';
import { updateCrc32 } from '../src/services/zip-stream.js';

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

function parseAndExtractZip(zipBuf: Buffer): Map<string, Buffer> {
  // Locate End of Central Directory (0x06054b50)
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP: EOCD signature not found');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralDirOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const files = new Map<string, Buffer>();
  let cursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP: bad Central Directory signature at ${cursor}`);
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const crcExpected = zipBuf.readUInt32LE(cursor + 16);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);
    const entryName = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP: bad Local Header signature at ${localHeaderOffset}`);
    }
    const lfhNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const compressedSlice = zipBuf.subarray(dataStart, dataStart + compressedSize);

    let rawData: Buffer;
    if (method === 0) {
      rawData = Buffer.from(compressedSlice);
    } else if (method === 8) {
      rawData = zlib.inflateRawSync(compressedSlice);
    } else {
      throw new Error(`Unsupported compression method ${method}`);
    }

    expect(rawData.length).toBe(uncompressedSize);
    expect(updateCrc32(0, rawData)).toBe(crcExpected);
    files.set(entryName, rawData);
  }

  return files;
}

describe('Batch Selection & Streaming ZIP Downloads', () => {
  let tempRepoDir: string;
  let cfg: AppConfig;
  let built: BuiltApp;

  beforeAll(async () => {
    tempRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bursabrowser-zip-'));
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
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Daily', 'Nested'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Single'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'Internal'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client A', 'DisabledDir'), { recursive: true });
    await fs.mkdir(path.join(tempRepoDir, 'Client B', 'Daily'), { recursive: true });

    const settledTime = new Date(Date.now() - 10_000);
    const writeSettled = async (rel: string, content: string | Buffer) => {
      const full = path.join(tempRepoDir, rel);
      await fs.writeFile(full, content);
      await fs.utimes(full, settledTime, settledTime);
    };

    // Root folder files (>1)
    await writeSettled('Client A/readme.txt', 'ROOT_README_CONTENT');
    await writeSettled('Client A/summary.csv', 'COL1,COL2\n1,2\n');
    // Subfolder Daily (>1 files including nested, 0-byte, and binary/zip)
    await writeSettled('Client A/Daily/report-a.txt', 'REPORT_A_DATA_12345');
    await writeSettled('Client A/Daily/report-b.csv', 'SYM,VOL\nKLCI,1000\n');
    await writeSettled('Client A/Daily/empty.txt', '');
    await writeSettled('Client A/Daily/Nested/deep.json', JSON.stringify({ ok: true }));
    await writeSettled('Client A/Daily/Nested/precompressed.zip', crypto.randomBytes(4096));
    // Subfolder Single (only 1 file)
    await writeSettled('Client A/Single/only-one.txt', 'ONLY_ONE_FILE');
    // Restricted folders & temp file
    await writeSettled('Client A/Internal/hidden-secret.csv', 'SECRET');
    await writeSettled('Client A/DisabledDir/disabled-file.txt', 'DISABLED');
    await fs.writeFile(path.join(tempRepoDir, 'Client A', 'Daily', 'staging.tmp'), 'TEMP_IGNORE');
    // Client B
    await writeSettled('Client B/Daily/b1.txt', 'CLIENT_B_1');
    await writeSettled('Client B/Daily/b2.txt', 'CLIENT_B_2');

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
       VALUES ('superadmin_zip', 'superzip@test.local', $1, $2, 'Super Admin', 'active')`,
      [pwHash, roleRes.rows[0]!.id]
    );
  });

  afterAll(async () => {
    if (built) await built.app.close();
    await fs.rm(tempRepoDir, { recursive: true, force: true });
  });

  async function setupClients() {
    const superAuth = await loginAs(built, 'superadmin_zip', 'SuperAdmin!2026');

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

  it('exposes authorized ready file counts on tree and browse, supports multi-file ZIP & individual downloads, and excludes hidden/disabled/temp files', async () => {
    await setupClients();
    const clientA = await loginAs(built, 'client_a', 'ClientPass!2026');

    const dashRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientA.cookie }
    });
    const mountA = dashRes.json().mounts[0].mountId as string;

    // Add an unsettled in-flight file inside Daily
    await fs.writeFile(path.join(tempRepoDir, 'Client A', 'Daily', 'writing.csv'), 'IN_FLIGHT');

    // Browse root folder: 2 direct ready files + Daily (5 ready, 6 total) + Single (1 ready) = 8 ready
    const rootBrowse = await built.app.inject({
      method: 'GET',
      url: `/api/v1/portal/browse?mountId=${mountA}&path=`,
      headers: { cookie: clientA.cookie }
    });
    expect(rootBrowse.statusCode).toBe(200);
    const rootJson = rootBrowse.json();
    expect(rootJson.folderStats).toEqual({
      fileCount: 9,
      readyFileCount: 8,
      directFileCount: 2,
      directReadyFileCount: 2
    });
    const dailyFolder = rootJson.folders.find((f: { name: string }) => f.name === 'Daily');
    const singleFolder = rootJson.folders.find((f: { name: string }) => f.name === 'Single');
    expect(dailyFolder.readyFileCount).toBe(5);
    expect(dailyFolder.fileCount).toBe(6);
    expect(singleFolder.readyFileCount).toBe(1);

    // 1. Selecting only 1 file with format='zip' is rejected (ZIP requires >1 files)
    const singleZipReject = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/batch',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: {
        items: [{ mountId: mountA, path: 'Single/only-one.txt', kind: 'file' }],
        format: 'zip'
      }
    });
    expect(singleZipReject.statusCode).toBe(400);
    expect(singleZipReject.json().error.code).toBe('ZIP_REQUIRES_MULTIPLE_FILES');

    // 2. Selecting 2 files in Root Folder with format='zip' produces valid extractable ZIP
    const rootFilesZipInit = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/batch',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: {
        items: [
          { mountId: mountA, path: 'readme.txt', kind: 'file' },
          { mountId: mountA, path: 'summary.csv', kind: 'file' }
        ],
        format: 'zip'
      }
    });
    expect(rootFilesZipInit.statusCode).toBe(201);
    expect(rootFilesZipInit.json().mode).toBe('zip');
    expect(rootFilesZipInit.json().totalFiles).toBe(2);

    const rootZipStream = await built.app.inject({
      method: 'GET',
      url: rootFilesZipInit.json().downloadUrl,
      headers: { cookie: clientA.cookie }
    });
    expect(rootZipStream.statusCode).toBe(200);
    expect(rootZipStream.headers['content-type']).toBe('application/zip');
    expect(rootZipStream.headers['accept-ranges']).toBe('none');

    const extractedRootFiles = parseAndExtractZip(rootZipStream.rawPayload);
    expect(Array.from(extractedRootFiles.keys()).sort()).toEqual(['readme.txt', 'summary.csv']);
    expect(extractedRootFiles.get('readme.txt')?.toString('utf8')).toBe('ROOT_README_CONTENT');
    expect(extractedRootFiles.get('summary.csv')?.toString('utf8')).toBe('COL1,COL2\n1,2\n');

    // 3. Selecting entire Root Folder as ZIP includes authorized subfolders/files, skips writing.csv, excludes Internal/DisabledDir/staging.tmp
    const entireRootInit = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/batch',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: {
        items: [{ mountId: mountA, path: '', kind: 'folder' }],
        format: 'zip'
      }
    });
    expect(entireRootInit.statusCode).toBe(201);
    const entireRootJson = entireRootInit.json();
    expect(entireRootJson.archiveName).toBe('Client A.zip');
    expect(entireRootJson.totalFiles).toBe(8);
    expect(entireRootJson.skippedFiles).toEqual([
      expect.objectContaining({ virtualPath: '/Client A/Daily/writing.csv' })
    ]);

    const entireRootZip = await built.app.inject({
      method: 'GET',
      url: entireRootJson.downloadUrl,
      headers: { cookie: clientA.cookie }
    });
    expect(entireRootZip.statusCode).toBe(200);
    const extractedAll = parseAndExtractZip(entireRootZip.rawPayload);
    expect(Array.from(extractedAll.keys()).sort()).toEqual([
      'Daily/Nested/deep.json',
      'Daily/Nested/precompressed.zip',
      'Daily/empty.txt',
      'Daily/report-a.txt',
      'Daily/report-b.csv',
      'Single/only-one.txt',
      'readme.txt',
      'summary.csv'
    ]);
    expect(extractedAll.get('Daily/empty.txt')?.length).toBe(0);
    expect(extractedAll.get('Daily/Nested/deep.json')?.toString('utf8')).toBe('{"ok":true}');
    const origBin = await fs.readFile(
      path.join(tempRepoDir, 'Client A', 'Daily', 'Nested', 'precompressed.zip')
    );
    expect(extractedAll.get('Daily/Nested/precompressed.zip')?.equals(origBin)).toBe(true);

    // 4. Individual download option for multiple selected files
    const individualInit = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/batch',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: {
        items: [
          { mountId: mountA, path: 'Daily/report-a.txt', kind: 'file' },
          { mountId: mountA, path: 'Daily/report-b.csv', kind: 'file' }
        ],
        format: 'individual'
      }
    });
    expect(individualInit.statusCode).toBe(201);
    const indJson = individualInit.json();
    expect(indJson.mode).toBe('individual');
    expect(indJson.files).toHaveLength(2);
    for (const f of indJson.files as Array<{ downloadUrl: string; fileName: string }>) {
      const r = await built.app.inject({
        method: 'GET',
        url: f.downloadUrl,
        headers: { cookie: clientA.cookie }
      });
      expect(r.statusCode).toBe(200);
      if (f.fileName === 'report-a.txt') expect(r.body).toBe('REPORT_A_DATA_12345');
    }

    // 5. Verify audit logs recorded archive download lifecycle
    const dlLogs = await built.services.pools.appPool.query<{
      status: string;
      file_name: string;
      bytes_transferred: string;
    }>(
      `SELECT status, file_name, bytes_transferred::text
       FROM audit.download_logs
       WHERE download_session_id = $1
       ORDER BY id ASC`,
      [entireRootJson.downloadSessionId]
    );
    expect(dlLogs.rows.map((r) => r.status)).toEqual(['requested', 'started', 'completed']);
    expect(dlLogs.rows[2]!.file_name).toBe('Client A.zip');
    expect(Number(dlLogs.rows[2]!.bytes_transferred)).toBe(entireRootZip.rawPayload.length);

    await built.app.close();
  });

  it('enforces cross-client isolation, mid-flight permission revocation, and source-change protection on ZIP sessions', async () => {
    const { superAuth, clientAId, byPath } = await setupClients();
    const clientA = await loginAs(built, 'client_a', 'ClientPass!2026');
    const clientB = await loginAs(built, 'client_b', 'ClientPass!2026');

    const dashA = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/dashboard',
      headers: { cookie: clientA.cookie }
    });
    const mountA = dashA.json().mounts[0].mountId as string;

    // Client A initiates subfolder ZIP for Daily
    const zipInit = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/batch',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: {
        items: [{ mountId: mountA, path: 'Daily', kind: 'folder' }],
        format: 'zip'
      }
    });
    expect(zipInit.statusCode).toBe(201);
    const zipUrl = zipInit.json().downloadUrl as string;

    // Cross-client hijack attempt is blocked (404) and logged
    const hijack = await built.app.inject({
      method: 'GET',
      url: zipUrl,
      headers: { cookie: clientB.cookie }
    });
    expect(hijack.statusCode).toBe(404);

    // Modifying one of the files after initiation causes 409 conflict on ZIP stream
    await fs.writeFile(
      path.join(tempRepoDir, 'Client A', 'Daily', 'report-a.txt'),
      'MODIFIED_IN_FLIGHT'
    );
    const changedRes = await built.app.inject({
      method: 'GET',
      url: zipUrl,
      headers: { cookie: clientA.cookie }
    });
    expect(changedRes.statusCode).toBe(409);

    // Re-settle and initiate a new ZIP, then revoke Daily/Nested via admin permissions
    const settledTime = new Date(Date.now() - 10_000);
    await fs.utimes(
      path.join(tempRepoDir, 'Client A', 'Daily', 'report-a.txt'),
      settledTime,
      settledTime
    );
    const zipInit2 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/downloads/batch',
      headers: { cookie: clientA.cookie, 'x-csrf-token': clientA.csrfToken },
      payload: {
        items: [{ mountId: mountA, path: 'Daily', kind: 'folder' }],
        format: 'zip'
      }
    });
    expect(zipInit2.statusCode).toBe(201);

    await built.app.inject({
      method: 'PUT',
      url: `/api/v1/admin/clients/${clientAId}/permissions`,
      headers: { cookie: superAuth.cookie, 'x-csrf-token': superAuth.csrfToken },
      payload: {
        rulesToSet: [{ folderId: byPath.get('Client A/Daily/Nested')!, effect: 'hidden' }]
      }
    });

    // Existing ZIP session containing a now-hidden subfolder must be immediately blocked (404)
    const revokedStream = await built.app.inject({
      method: 'GET',
      url: zipInit2.json().downloadUrl,
      headers: { cookie: clientA.cookie }
    });
    expect(revokedStream.statusCode).toBe(404);

    await built.app.close();
  });
});
