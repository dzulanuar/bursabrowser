import path from 'node:path';
import { Transform } from 'node:stream';
import type { FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import type {
  BatchDownloadInitiateRequest,
  BatchDownloadInitiateResponse,
  BatchDownloadResolvedFile,
  PortalDownloadHistoryItem
} from '@bursabrowser/shared';
import type { AppConfig } from '../config/env.js';
import type { RequestMeta, SessionContext } from './auth.service.js';
import { DomainError } from './errors.js';
import type { FileBrowserService } from './file-browser.service.js';
import { FilesystemService, PathSecurityError } from './filesystem.service.js';
import type { LoggingService } from './logging.service.js';
import type { PermissionEvaluationService } from './permission-evaluation.service.js';
import { createStreamingZipArchive, type ZipEntryInput } from './zip-stream.js';

export interface ParsedByteRange {
  start: number;
  end: number;
  isRange: boolean;
}

export function parseByteRange(
  rangeHeader: string | undefined,
  totalSize: number
): ParsedByteRange | 'unsatisfiable' {
  if (!rangeHeader) {
    return { start: 0, end: totalSize > 0 ? totalSize - 1 : 0, isRange: false };
  }

  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match || totalSize === 0) {
    return 'unsatisfiable';
  }

  const startStr = match[1] ?? '';
  const endStr = match[2] ?? '';

  if (startStr === '' && endStr === '') {
    return 'unsatisfiable';
  }

  let start: number;
  let end: number;

  if (startStr === '') {
    // Suffix range: bytes=-N
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return 'unsatisfiable';
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === '' ? totalSize - 1 : Number(endStr);
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      return 'unsatisfiable';
    }
    end = Math.min(end, totalSize - 1);
  }

  return { start, end, isRange: true };
}

function sanitizeDownloadFilename(name: string): string {
  return name.replace(/["\\\r\n;]/g, '_');
}

const MAX_BATCH_FILES = 1000;
const MAX_INDIVIDUAL_BATCH_FILES = 50;
const MAX_BATCH_ZIP_BYTES = 2 * 1024 * 1024 * 1024 - 1; // ~2 GiB

function sanitizeArchiveName(raw: string | undefined, fallback: string): string {
  const base = (raw ?? '').trim().replace(/[\\/:*?"<>|\r\n;]/g, '_') || fallback;
  const withExt = base.toLowerCase().endsWith('.zip') ? base : `${base}.zip`;
  return withExt.slice(0, 200);
}

function deduplicateArchiveEntryPath(candidate: string, usedLower: Set<string>): string {
  const clean = candidate.replace(/^\/+/, '');
  if (!usedLower.has(clean.toLowerCase())) {
    usedLower.add(clean.toLowerCase());
    return clean;
  }
  const slash = clean.lastIndexOf('/');
  const dir = slash >= 0 ? clean.slice(0, slash + 1) : '';
  const file = slash >= 0 ? clean.slice(slash + 1) : clean;
  const dot = file.lastIndexOf('.');
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : '';

  let counter = 2;
  while (true) {
    const attempt = `${dir}${stem} (${counter})${ext}`;
    if (!usedLower.has(attempt.toLowerCase())) {
      usedLower.add(attempt.toLowerCase());
      return attempt;
    }
    counter += 1;
  }
}

export class DownloadService {
  constructor(
    private readonly appPool: Pool,
    private readonly fileBrowser: FileBrowserService,
    private readonly filesystem: FilesystemService,
    private readonly permissionEval: PermissionEvaluationService,
    private readonly logging: LoggingService,
    private readonly cfg: AppConfig
  ) {}

  private async getDownloadSessionTtlMinutes(): Promise<number> {
    const res = await this.appPool.query<{ value: unknown }>(
      `SELECT value FROM app.system_settings WHERE key = 'download_session_ttl_minutes' LIMIT 1`
    );
    const val = Number(res.rows[0]?.value);
    return Number.isFinite(val) && val >= 1 ? val : this.cfg.DOWNLOAD_SESSION_TTL_MINUTES;
  }

  async initiateDownload(
    ctx: SessionContext,
    mountId: string,
    rawSubPath: string,
    meta: RequestMeta
  ): Promise<{
    downloadSessionId: string;
    downloadUrl: string;
    fileName: string;
    fileSize: number;
    modifiedAt: string;
    expiresAt: string;
  }> {
    const clientId = ctx.user.clientId;
    if (!clientId) {
      throw new DomainError('FORBIDDEN', 'Client context is required.', 403);
    }

    const requestedAt = new Date();
    const target = await this.fileBrowser.resolveClientTarget(ctx, mountId, rawSubPath, 'file', meta);
    const settleMs = await this.fileBrowser.getFileSettleMs();
    const fileName = path.basename(target.safePath.absPath);
    const readiness = await this.filesystem.evaluateFileReadiness(
      target.safePath.absPath,
      fileName,
      target.safePath.stats,
      settleMs
    );

    if (readiness.isIgnoredTemp) {
      throw new DomainError(
        'RESOURCE_NOT_FOUND',
        'The requested resource does not exist or is unavailable.',
        404
      );
    }

    if (!readiness.isReadyForDownload) {
      await this.logging.logDownload({
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName,
        virtualFilePath: target.virtualPath,
        repoRelPath: target.repoRelPath,
        fileSize: target.safePath.stats.size,
        status: 'rejected',
        failureReason: readiness.inProgressReason ?? 'FILE_IN_PROGRESS',
        requestedAt,
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });
      throw new DomainError(
        'FILE_IN_PROGRESS',
        'This file is currently being generated and is not yet available for download.',
        409
      );
    }

    const ttlMinutes = await this.getDownloadSessionTtlMinutes();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);
    const expectedMtimeMs = Math.trunc(target.safePath.stats.mtimeMs);

    const insertRes = await this.appPool.query<{ id: string }>(
      `INSERT INTO app.download_sessions (
        session_id, client_id, user_id, repo_rel_path, virtual_path,
        expected_size, expected_mtime_ms, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING id`,
      [
        ctx.sessionId,
        clientId,
        ctx.user.id,
        target.repoRelPath,
        target.virtualPath,
        target.safePath.stats.size,
        expectedMtimeMs,
        expiresAt
      ]
    );
    const downloadSessionId = insertRes.rows[0]!.id;

    await this.logging.logDownload({
      downloadSessionId,
      clientId,
      userId: ctx.user.id,
      username: ctx.user.username,
      fileName,
      virtualFilePath: target.virtualPath,
      repoRelPath: target.repoRelPath,
      fileSize: target.safePath.stats.size,
      status: 'requested',
      requestedAt,
      clientIp: meta.sourceIp,
      userAgent: meta.userAgent,
      sessionId: ctx.sessionId,
      requestId: meta.requestId
    });

    await this.logging.logFileActivity({
      activityType: 'download_requested',
      clientId,
      userId: ctx.user.id,
      username: ctx.user.username,
      virtualPath: target.virtualPath,
      targetRepoRelPath: target.repoRelPath,
      result: 'allowed',
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      sessionId: ctx.sessionId,
      requestId: meta.requestId,
      metadata: { downloadSessionId, fileSize: target.safePath.stats.size }
    });

    return {
      downloadSessionId,
      downloadUrl: `/api/v1/portal/downloads/${downloadSessionId}/stream`,
      fileName,
      fileSize: target.safePath.stats.size,
      modifiedAt: new Date(target.safePath.stats.mtimeMs).toISOString(),
      expiresAt: expiresAt.toISOString()
    };
  }

  async initiateBatchDownload(
    ctx: SessionContext,
    req: BatchDownloadInitiateRequest,
    meta: RequestMeta
  ): Promise<BatchDownloadInitiateResponse> {
    const clientId = ctx.user.clientId;
    if (!clientId) {
      throw new DomainError('FORBIDDEN', 'Client context is required.', 403);
    }
    if (!req.items || req.items.length === 0) {
      throw new DomainError('VALIDATION_ERROR', 'At least one file or folder must be selected.', 400);
    }

    const requestedAt = new Date();
    const settleMs = await this.fileBrowser.getFileSettleMs();

    interface InternalResolvedItem {
      mountId: string;
      mountName: string;
      subPath: string;
      virtualPath: string;
      repoRelPath: string;
      absPath: string;
      fileName: string;
      fileSize: number;
      mtimeMs: number;
      modifiedAt: string;
    }

    const seenRepoRel = new Set<string>();
    const resolved: InternalResolvedItem[] = [];
    const skippedFiles: Array<{ virtualPath: string; reason: string }> = [];
    let singleSelectedFolderName: string | null = null;
    let singleSelectedFolderPrefix: string | null = null;

    const pushResolvedFile = (item: InternalResolvedItem) => {
      const key = item.repoRelPath.toLowerCase();
      if (seenRepoRel.has(key)) return;
      if (resolved.length >= MAX_BATCH_FILES) {
        throw new DomainError(
          'BATCH_TOO_MANY_FILES',
          `Selected download exceeds maximum of ${MAX_BATCH_FILES} files.`,
          400
        );
      }
      seenRepoRel.add(key);
      resolved.push(item);
    };

    const walkFolderRecursive = async (
      mountId: string,
      mountName: string,
      mountRepoRel: string,
      subPath: string,
      depth: number
    ): Promise<void> => {
      if (depth > 10) return;
      const fullRel = subPath ? `${mountRepoRel}/${subPath}` : mountRepoRel;
      const ev = await this.permissionEval.evaluateFolder(clientId, fullRel);
      if (!ev.accessible) return;

      let listing;
      try {
        listing = await this.filesystem.listDirectory(fullRel, settleMs);
      } catch {
        return;
      }

      for (const f of listing.files) {
        if (f.isIgnoredTemp) continue;
        const fileSubPath = subPath ? `${subPath}/${f.name}` : f.name;
        const fileVirtualPath = `/${mountName}/${fileSubPath}`;
        if (!f.isReadyForDownload) {
          skippedFiles.push({
            virtualPath: fileVirtualPath,
            reason: f.inProgressReason ?? 'FILE_IN_PROGRESS'
          });
          continue;
        }
        const safe = await this.filesystem.resolveSafePath(f.repoRelPath, 'file');
        pushResolvedFile({
          mountId,
          mountName,
          subPath: fileSubPath,
          virtualPath: fileVirtualPath,
          repoRelPath: safe.canonicalRelPath,
          absPath: safe.absPath,
          fileName: f.name,
          fileSize: safe.stats.size,
          mtimeMs: Math.trunc(safe.stats.mtimeMs),
          modifiedAt: new Date(safe.stats.mtimeMs).toISOString()
        });
      }

      for (const sub of listing.subfolders) {
        const nextSub = subPath ? `${subPath}/${sub.name}` : sub.name;
        await walkFolderRecursive(mountId, mountName, mountRepoRel, nextSub, depth + 1);
      }
    };

    for (const item of req.items) {
      if (item.kind === 'file') {
        const target = await this.fileBrowser.resolveClientTarget(
          ctx,
          item.mountId,
          item.path,
          'file',
          meta
        );
        const fileName = path.basename(target.safePath.absPath);
        const readiness = await this.filesystem.evaluateFileReadiness(
          target.safePath.absPath,
          fileName,
          target.safePath.stats,
          settleMs
        );
        if (readiness.isIgnoredTemp) {
          throw new DomainError(
            'RESOURCE_NOT_FOUND',
            'The requested resource does not exist or is unavailable.',
            404
          );
        }
        if (!readiness.isReadyForDownload) {
          await this.logging.logDownload({
            clientId,
            userId: ctx.user.id,
            username: ctx.user.username,
            fileName,
            virtualFilePath: target.virtualPath,
            repoRelPath: target.repoRelPath,
            fileSize: target.safePath.stats.size,
            status: 'rejected',
            failureReason: readiness.inProgressReason ?? 'FILE_IN_PROGRESS',
            requestedAt,
            clientIp: meta.sourceIp,
            userAgent: meta.userAgent,
            sessionId: ctx.sessionId,
            requestId: meta.requestId
          });
          throw new DomainError(
            'FILE_IN_PROGRESS',
            `File "${fileName}" is currently being generated and is not yet available for download.`,
            409
          );
        }
        pushResolvedFile({
          mountId: target.mount.assignmentId,
          mountName: target.mount.virtualMountName,
          subPath: target.subPath,
          virtualPath: target.virtualPath,
          repoRelPath: target.repoRelPath,
          absPath: target.safePath.absPath,
          fileName,
          fileSize: target.safePath.stats.size,
          mtimeMs: Math.trunc(target.safePath.stats.mtimeMs),
          modifiedAt: new Date(target.safePath.stats.mtimeMs).toISOString()
        });
      } else {
        const target = await this.fileBrowser.resolveClientTarget(
          ctx,
          item.mountId,
          item.path,
          'dir',
          meta
        );
        if (req.items.length === 1) {
          singleSelectedFolderName = target.subPath
            ? path.posix.basename(target.subPath)
            : target.mount.virtualMountName;
          singleSelectedFolderPrefix = target.virtualPath.replace(/^\/+/, '');
        }
        await walkFolderRecursive(
          target.mount.assignmentId,
          target.mount.virtualMountName,
          target.mount.repoRelPath,
          target.subPath,
          0
        );
      }
    }

    if (resolved.length === 0) {
      if (skippedFiles.length > 0) {
        throw new DomainError(
          'FILE_IN_PROGRESS',
          'Files in the selection are currently being generated and are not yet ready for download.',
          409
        );
      }
      throw new DomainError(
        'NO_FILES_AVAILABLE',
        'The selected folder or items contain no downloadable files.',
        400
      );
    }

    const fullVirtualDirs = resolved.map((r) => {
      const parts = r.virtualPath.replace(/^\/+/, '').split('/');
      parts.pop();
      return parts;
    });

    let commonPrefixSegs = fullVirtualDirs[0] ? [...fullVirtualDirs[0]] : [];
    for (let i = 1; i < fullVirtualDirs.length; i++) {
      const dirSegs = fullVirtualDirs[i]!;
      let k = 0;
      while (k < commonPrefixSegs.length && k < dirSegs.length && commonPrefixSegs[k] === dirSegs[k]) {
        k++;
      }
      commonPrefixSegs = commonPrefixSegs.slice(0, k);
    }

    const usedEntryPaths = new Set<string>();
    const resolvedWithEntryPaths = resolved.map((r) => {
      let rawEntryPath: string;
      const noLeading = r.virtualPath.replace(/^\/+/, '');
      if (singleSelectedFolderPrefix && noLeading.startsWith(singleSelectedFolderPrefix + '/')) {
        rawEntryPath = noLeading.slice(singleSelectedFolderPrefix.length + 1);
      } else if (commonPrefixSegs.length > 0) {
        const prefix = commonPrefixSegs.join('/') + '/';
        rawEntryPath = noLeading.startsWith(prefix) ? noLeading.slice(prefix.length) : noLeading;
      } else {
        rawEntryPath = noLeading;
      }
      const archiveEntryPath = deduplicateArchiveEntryPath(rawEntryPath || r.fileName, usedEntryPaths);
      return { ...r, archiveEntryPath };
    });

    const totalSize = resolvedWithEntryPaths.reduce((acc, f) => acc + f.fileSize, 0);

    if (req.format === 'zip') {
      if (resolvedWithEntryPaths.length < 2) {
        throw new DomainError(
          'ZIP_REQUIRES_MULTIPLE_FILES',
          'ZIP archive option is only available when more than one file is selected.',
          400
        );
      }
      if (totalSize > MAX_BATCH_ZIP_BYTES) {
        throw new DomainError(
          'ARCHIVE_TOO_LARGE',
          'Selected files exceed the maximum ZIP archive size limit (2 GB).',
          400
        );
      }

      const fallbackBase =
        singleSelectedFolderName ??
        (commonPrefixSegs.length > 0 ? commonPrefixSegs[commonPrefixSegs.length - 1]! : 'files');
      const archiveName = sanitizeArchiveName(req.archiveName, fallbackBase);
      const ttlMinutes = await this.getDownloadSessionTtlMinutes();
      const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);
      const summaryVirtualPath = singleSelectedFolderPrefix
        ? `/${singleSelectedFolderPrefix} (${resolvedWithEntryPaths.length} files)`
        : `/${commonPrefixSegs.join('/') || 'Archive'} (${resolvedWithEntryPaths.length} files)`;
      const primaryRepoRelPath = resolvedWithEntryPaths[0]!.repoRelPath;

      const dbClient = await this.appPool.connect();
      let downloadSessionId: string;
      try {
        await dbClient.query('BEGIN');
        const insertRes = await dbClient.query<{ id: string }>(
          `INSERT INTO app.download_sessions (
            session_id, client_id, user_id, repo_rel_path, virtual_path,
            expected_size, expected_mtime_ms, expires_at, is_archive, archive_name
          ) VALUES ($1, $2, $3, $4, $5, $6, 0, $7, TRUE, $8)
          RETURNING id`,
          [
            ctx.sessionId,
            clientId,
            ctx.user.id,
            primaryRepoRelPath,
            summaryVirtualPath,
            totalSize,
            expiresAt,
            archiveName
          ]
        );
        downloadSessionId = insertRes.rows[0]!.id;

        for (let idx = 0; idx < resolvedWithEntryPaths.length; idx++) {
          const item = resolvedWithEntryPaths[idx]!;
          await dbClient.query(
            `INSERT INTO app.download_session_items (
              download_session_id, repo_rel_path, virtual_path, archive_entry_path,
              expected_size, expected_mtime_ms, sort_order
            ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              downloadSessionId,
              item.repoRelPath,
              item.virtualPath,
              item.archiveEntryPath,
              item.fileSize,
              item.mtimeMs,
              idx
            ]
          );
        }
        await dbClient.query('COMMIT');
      } catch (err) {
        await dbClient.query('ROLLBACK');
        throw err;
      } finally {
        dbClient.release();
      }

      await this.logging.logDownload({
        downloadSessionId,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName: archiveName,
        virtualFilePath: summaryVirtualPath,
        repoRelPath: primaryRepoRelPath,
        fileSize: totalSize,
        status: 'requested',
        requestedAt,
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });

      await this.logging.logFileActivity({
        activityType: 'download_requested',
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        virtualPath: summaryVirtualPath,
        targetRepoRelPath: primaryRepoRelPath,
        result: 'allowed',
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId,
        metadata: {
          downloadSessionId,
          isArchive: true,
          archiveName,
          fileCount: resolvedWithEntryPaths.length,
          totalUncompressedBytes: totalSize,
          includedFiles: resolvedWithEntryPaths.map((i) => i.virtualPath)
        }
      });

      return {
        mode: 'zip',
        totalFiles: resolvedWithEntryPaths.length,
        totalSize,
        downloadSessionId,
        downloadUrl: `/api/v1/portal/downloads/${downloadSessionId}/stream`,
        archiveName,
        expiresAt: expiresAt.toISOString(),
        files: resolvedWithEntryPaths.map((f) => ({
          mountId: f.mountId,
          virtualPath: f.virtualPath,
          archiveEntryPath: f.archiveEntryPath,
          fileName: f.fileName,
          fileSize: f.fileSize,
          modifiedAt: f.modifiedAt
        })),
        skippedFiles
      };
    }

    if (resolvedWithEntryPaths.length > MAX_INDIVIDUAL_BATCH_FILES) {
      throw new DomainError(
        'BATCH_TOO_MANY_INDIVIDUAL_FILES',
        `Individual file download is limited to ${MAX_INDIVIDUAL_BATCH_FILES} files at once. Please choose "Download as ZIP" instead.`,
        400
      );
    }

    const ttlMinutes = await this.getDownloadSessionTtlMinutes();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);
    const outFiles: BatchDownloadResolvedFile[] = [];

    for (const item of resolvedWithEntryPaths) {
      const insertRes = await this.appPool.query<{ id: string }>(
        `INSERT INTO app.download_sessions (
          session_id, client_id, user_id, repo_rel_path, virtual_path,
          expected_size, expected_mtime_ms, expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id`,
        [
          ctx.sessionId,
          clientId,
          ctx.user.id,
          item.repoRelPath,
          item.virtualPath,
          item.fileSize,
          item.mtimeMs,
          expiresAt
        ]
      );
      const downloadSessionId = insertRes.rows[0]!.id;

      await this.logging.logDownload({
        downloadSessionId,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName: item.fileName,
        virtualFilePath: item.virtualPath,
        repoRelPath: item.repoRelPath,
        fileSize: item.fileSize,
        status: 'requested',
        requestedAt,
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });

      await this.logging.logFileActivity({
        activityType: 'download_requested',
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        virtualPath: item.virtualPath,
        targetRepoRelPath: item.repoRelPath,
        result: 'allowed',
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId,
        metadata: { downloadSessionId, fileSize: item.fileSize, batchIndividual: true }
      });

      outFiles.push({
        mountId: item.mountId,
        virtualPath: item.virtualPath,
        archiveEntryPath: item.archiveEntryPath,
        fileName: item.fileName,
        fileSize: item.fileSize,
        modifiedAt: item.modifiedAt,
        downloadSessionId,
        downloadUrl: `/api/v1/portal/downloads/${downloadSessionId}/stream`
      });
    }

    return {
      mode: 'individual',
      totalFiles: outFiles.length,
      totalSize,
      files: outFiles,
      skippedFiles
    };
  }

  async streamDownload(
    ctx: SessionContext,
    downloadSessionId: string,
    rangeHeader: string | undefined,
    meta: RequestMeta,
    reply: FastifyReply
  ): Promise<void> {
    const clientId = ctx.user.clientId;
    if (!clientId) {
      throw new DomainError('FORBIDDEN', 'Client context is required.', 403);
    }

    const requestedAt = new Date();
    const res = await this.appPool.query<{
      id: string;
      session_id: string;
      client_id: string;
      repo_rel_path: string;
      virtual_path: string;
      expected_size: string;
      expected_mtime_ms: string;
      expires_at: Date;
      revoked_at: Date | null;
      created_at: Date;
      is_archive: boolean;
      archive_name: string | null;
    }>(
      `SELECT id, session_id, client_id, repo_rel_path, virtual_path,
              expected_size::text, expected_mtime_ms::text, expires_at, revoked_at, created_at,
              is_archive, archive_name
       FROM app.download_sessions
       WHERE id = $1
       LIMIT 1`,
      [downloadSessionId]
    );

    const dl = res.rows[0];
    if (!dl) {
      throw new DomainError(
        'RESOURCE_NOT_FOUND',
        'The requested download session does not exist or has expired.',
        404
      );
    }

    // Cross-client or cross-session download URL misuse check
    if (dl.client_id !== clientId || dl.session_id !== ctx.sessionId) {
      await this.logging.logSecurityEvent({
        severity: 'high',
        eventType: 'cross_client_access_attempt',
        userId: ctx.user.id,
        clientId,
        username: ctx.user.username,
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        targetResource: `download_session:${downloadSessionId}`,
        requestId: meta.requestId
      });
      await this.logging.logDownload({
        downloadSessionId: dl.id,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName: path.basename(dl.virtual_path),
        virtualFilePath: dl.virtual_path,
        repoRelPath: dl.repo_rel_path,
        rangeHeader: rangeHeader ?? null,
        status: 'rejected',
        failureReason: 'DOWNLOAD_SESSION_OWNER_MISMATCH',
        requestedAt,
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });
      throw new DomainError(
        'RESOURCE_NOT_FOUND',
        'The requested download session does not exist or has expired.',
        404
      );
    }

    if (dl.revoked_at || dl.expires_at <= new Date()) {
      await this.logging.logDownload({
        downloadSessionId: dl.id,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName: dl.is_archive ? (dl.archive_name ?? 'archive.zip') : path.basename(dl.virtual_path),
        virtualFilePath: dl.virtual_path,
        repoRelPath: dl.repo_rel_path,
        rangeHeader: rangeHeader ?? null,
        status: 'rejected',
        failureReason: dl.revoked_at ? 'DOWNLOAD_SESSION_REVOKED' : 'DOWNLOAD_SESSION_EXPIRED',
        requestedAt,
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });
      throw new DomainError(
        'DOWNLOAD_EXPIRED',
        'This download session has expired or been revoked.',
        404
      );
    }

    if (dl.is_archive) {
      await this.streamArchiveDownload(ctx, dl, requestedAt, meta, reply);
      return;
    }

    // Re-evaluate centralized permission on EVERY download/Range request
    const perm = await this.permissionEval.evaluateFile(clientId, dl.repo_rel_path);
    if (!perm.accessible) {
      await this.appPool.query(`UPDATE app.download_sessions SET revoked_at = NOW() WHERE id = $1`, [
        dl.id
      ]);
      await this.logging.logDownload({
        downloadSessionId: dl.id,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName: path.basename(dl.virtual_path),
        virtualFilePath: dl.virtual_path,
        repoRelPath: dl.repo_rel_path,
        rangeHeader: rangeHeader ?? null,
        status: 'rejected',
        failureReason: `PERMISSION_${perm.state}`,
        requestedAt,
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });
      throw new DomainError(
        'RESOURCE_NOT_FOUND',
        'The requested resource does not exist or is unavailable.',
        404
      );
    }

    // Re-verify physical path safety & file state
    let safePath;
    try {
      safePath = await this.filesystem.resolveSafePath(dl.repo_rel_path, 'file');
    } catch (err) {
      const reason = err instanceof PathSecurityError ? err.code : 'FILE_UNAVAILABLE';
      await this.logging.logDownload({
        downloadSessionId: dl.id,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName: path.basename(dl.virtual_path),
        virtualFilePath: dl.virtual_path,
        repoRelPath: dl.repo_rel_path,
        rangeHeader: rangeHeader ?? null,
        status: 'failed',
        failureReason: reason,
        requestedAt,
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });
      throw new DomainError(
        'RESOURCE_NOT_FOUND',
        'The requested resource does not exist or is unavailable.',
        404
      );
    }

    const fileName = path.basename(safePath.absPath);
    const settleMs = await this.fileBrowser.getFileSettleMs();
    const readiness = await this.filesystem.evaluateFileReadiness(
      safePath.absPath,
      fileName,
      safePath.stats,
      settleMs
    );

    const actualSize = safePath.stats.size;
    const actualMtimeMs = Math.trunc(safePath.stats.mtimeMs);
    const fileChanged =
      actualSize !== Number(dl.expected_size) || actualMtimeMs !== Number(dl.expected_mtime_ms);

    if (!readiness.isReadyForDownload || fileChanged) {
      const reason = fileChanged
        ? 'SOURCE_FILE_MODIFIED_REINITIATE'
        : (readiness.inProgressReason ?? 'FILE_IN_PROGRESS');
      await this.logging.logDownload({
        downloadSessionId: dl.id,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName,
        virtualFilePath: dl.virtual_path,
        repoRelPath: dl.repo_rel_path,
        fileSize: actualSize,
        rangeHeader: rangeHeader ?? null,
        status: 'failed',
        failureReason: reason,
        requestedAt,
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });
      throw new DomainError(
        'FILE_CHANGED_OR_IN_PROGRESS',
        'The file is currently changing or being written; please refresh and retry.',
        409
      );
    }

    const parsedRange = parseByteRange(rangeHeader, actualSize);
    if (parsedRange === 'unsatisfiable') {
      await this.logging.logDownload({
        downloadSessionId: dl.id,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName,
        virtualFilePath: dl.virtual_path,
        repoRelPath: dl.repo_rel_path,
        fileSize: actualSize,
        rangeHeader: rangeHeader ?? null,
        status: 'rejected',
        failureReason: 'RANGE_NOT_SATISFIABLE',
        requestedAt,
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });
      reply
        .code(416)
        .header('Content-Range', `bytes */${actualSize}`)
        .send({
          error: {
            code: 'RANGE_NOT_SATISFIABLE',
            message: 'Requested byte range is outside file bounds.',
            requestId: meta.requestId
          }
        });
      return;
    }

    const contentLength =
      actualSize === 0 ? 0 : parsedRange.end - parsedRange.start + 1;

    const startedAt = new Date();
    await this.logging.logDownload({
      downloadSessionId: dl.id,
      clientId,
      userId: ctx.user.id,
      username: ctx.user.username,
      fileName,
      virtualFilePath: dl.virtual_path,
      repoRelPath: dl.repo_rel_path,
      fileSize: actualSize,
      rangeHeader: rangeHeader ?? null,
      bytesTransferred: 0,
      status: 'started',
      requestedAt,
      startedAt,
      clientIp: meta.sourceIp,
      userAgent: meta.userAgent,
      sessionId: ctx.sessionId,
      requestId: meta.requestId
    });

    await this.logging.logFileActivity({
      activityType: 'download_started',
      clientId,
      userId: ctx.user.id,
      username: ctx.user.username,
      virtualPath: dl.virtual_path,
      targetRepoRelPath: dl.repo_rel_path,
      result: 'allowed',
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      sessionId: ctx.sessionId,
      requestId: meta.requestId,
      metadata: {
        downloadSessionId: dl.id,
        start: parsedRange.start,
        end: parsedRange.end,
        isRange: parsedRange.isRange
      }
    });

    const safeFileHeader = sanitizeDownloadFilename(fileName);
    const encodedFileName = encodeURIComponent(fileName);

    reply.header('Accept-Ranges', 'bytes');
    reply.header('Content-Type', 'application/octet-stream');
    reply.header(
      'Content-Disposition',
      `attachment; filename="${safeFileHeader}"; filename*=UTF-8''${encodedFileName}`
    );
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Length', String(contentLength));

    if (parsedRange.isRange) {
      reply.code(206);
      reply.header('Content-Range', `bytes ${parsedRange.start}-${parsedRange.end}/${actualSize}`);
    } else {
      reply.code(200);
    }

    if (actualSize === 0) {
      await this.logging.logDownload({
        downloadSessionId: dl.id,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        fileName,
        virtualFilePath: dl.virtual_path,
        repoRelPath: dl.repo_rel_path,
        fileSize: 0,
        rangeHeader: rangeHeader ?? null,
        bytesTransferred: 0,
        status: 'completed',
        requestedAt,
        startedAt,
        completedAt: new Date(),
        clientIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId
      });
      reply.send(Buffer.alloc(0));
      return;
    }

    const readStream = this.filesystem.createReadOnlyStream(safePath.absPath, {
      start: parsedRange.start,
      end: parsedRange.end
    });

    let bytesTransferred = 0;
    let outcomeLogged = false;

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, cb) {
        bytesTransferred += chunk.length;
        cb(null, chunk);
      },
      flush: (cb) => {
        if (outcomeLogged) {
          cb();
          return;
        }
        outcomeLogged = true;
        const completedAt = new Date();
        Promise.all([
          this.logging.logDownload({
            downloadSessionId: dl.id,
            clientId,
            userId: ctx.user.id,
            username: ctx.user.username,
            fileName,
            virtualFilePath: dl.virtual_path,
            repoRelPath: dl.repo_rel_path,
            fileSize: actualSize,
            rangeHeader: rangeHeader ?? null,
            bytesTransferred,
            status: 'completed',
            requestedAt,
            startedAt,
            completedAt,
            clientIp: meta.sourceIp,
            userAgent: meta.userAgent,
            sessionId: ctx.sessionId,
            requestId: meta.requestId
          }),
          this.logging.logFileActivity({
            activityType: 'download_completed',
            clientId,
            userId: ctx.user.id,
            username: ctx.user.username,
            virtualPath: dl.virtual_path,
            targetRepoRelPath: dl.repo_rel_path,
            result: 'allowed',
            sourceIp: meta.sourceIp,
            userAgent: meta.userAgent,
            sessionId: ctx.sessionId,
            requestId: meta.requestId,
            metadata: { downloadSessionId: dl.id, bytesTransferred }
          }),
          this.appPool.query(`UPDATE app.clients SET last_activity_at = NOW() WHERE id = $1`, [
            clientId
          ]),
          this.appPool.query(`UPDATE app.users SET last_activity_at = NOW() WHERE id = $1`, [
            ctx.user.id
          ])
        ])
          .then(() => cb())
          .catch((err) => cb(err instanceof Error ? err : new Error(String(err))));
      }
    });

    readStream.on('error', (err) => {
      if (!outcomeLogged) {
        outcomeLogged = true;
        void this.logging.logDownload({
          downloadSessionId: dl.id,
          clientId,
          userId: ctx.user.id,
          username: ctx.user.username,
          fileName,
          virtualFilePath: dl.virtual_path,
          repoRelPath: dl.repo_rel_path,
          fileSize: actualSize,
          rangeHeader: rangeHeader ?? null,
          bytesTransferred,
          status: 'failed',
          failureReason: err.message,
          requestedAt,
          startedAt,
          completedAt: new Date(),
          clientIp: meta.sourceIp,
          userAgent: meta.userAgent,
          sessionId: ctx.sessionId,
          requestId: meta.requestId
        });
      }
      meter.destroy(err);
    });

    reply.raw.on('close', () => {
      if (!outcomeLogged && !reply.raw.writableEnded) {
        outcomeLogged = true;
        readStream.destroy();
        void Promise.all([
          this.logging.logDownload({
            downloadSessionId: dl.id,
            clientId,
            userId: ctx.user.id,
            username: ctx.user.username,
            fileName,
            virtualFilePath: dl.virtual_path,
            repoRelPath: dl.repo_rel_path,
            fileSize: actualSize,
            rangeHeader: rangeHeader ?? null,
            bytesTransferred,
            status: 'interrupted',
            failureReason: 'CLIENT_CONNECTION_CLOSED',
            requestedAt,
            startedAt,
            completedAt: new Date(),
            clientIp: meta.sourceIp,
            userAgent: meta.userAgent,
            sessionId: ctx.sessionId,
            requestId: meta.requestId
          }),
          this.logging.logFileActivity({
            activityType: 'download_interrupted',
            clientId,
            userId: ctx.user.id,
            username: ctx.user.username,
            virtualPath: dl.virtual_path,
            targetRepoRelPath: dl.repo_rel_path,
            result: 'error',
            sourceIp: meta.sourceIp,
            userAgent: meta.userAgent,
            sessionId: ctx.sessionId,
            requestId: meta.requestId,
            metadata: { downloadSessionId: dl.id, bytesTransferred }
          })
        ]).catch(() => undefined);
      }
    });

    readStream.pipe(meter);
    await reply.send(meter);
  }

  private async streamArchiveDownload(
    ctx: SessionContext,
    dl: {
      id: string;
      session_id: string;
      client_id: string;
      repo_rel_path: string;
      virtual_path: string;
      expected_size: string;
      archive_name: string | null;
    },
    requestedAt: Date,
    meta: RequestMeta,
    reply: FastifyReply
  ): Promise<void> {
    const clientId = ctx.user.clientId!;
    const archiveName = dl.archive_name ?? 'archive.zip';
    const itemsRes = await this.appPool.query<{
      repo_rel_path: string;
      virtual_path: string;
      archive_entry_path: string;
      expected_size: string;
      expected_mtime_ms: string;
    }>(
      `SELECT repo_rel_path, virtual_path, archive_entry_path,
              expected_size::text, expected_mtime_ms::text
       FROM app.download_session_items
       WHERE download_session_id = $1
       ORDER BY sort_order ASC`,
      [dl.id]
    );

    if (itemsRes.rows.length === 0) {
      throw new DomainError(
        'RESOURCE_NOT_FOUND',
        'The requested download session does not exist or has expired.',
        404
      );
    }

    const settleMs = await this.fileBrowser.getFileSettleMs();
    const zipEntries: ZipEntryInput[] = [];
    let totalUncompressedSize = 0;

    for (const item of itemsRes.rows) {
      const perm = await this.permissionEval.evaluateFile(clientId, item.repo_rel_path);
      if (!perm.accessible) {
        await this.appPool.query(`UPDATE app.download_sessions SET revoked_at = NOW() WHERE id = $1`, [
          dl.id
        ]);
        await this.logging.logDownload({
          downloadSessionId: dl.id,
          clientId,
          userId: ctx.user.id,
          username: ctx.user.username,
          fileName: archiveName,
          virtualFilePath: dl.virtual_path,
          repoRelPath: item.repo_rel_path,
          status: 'rejected',
          failureReason: `PERMISSION_${perm.state}`,
          requestedAt,
          clientIp: meta.sourceIp,
          userAgent: meta.userAgent,
          sessionId: ctx.sessionId,
          requestId: meta.requestId
        });
        throw new DomainError(
          'RESOURCE_NOT_FOUND',
          'The requested resource does not exist or is unavailable.',
          404
        );
      }

      let safePath;
      try {
        safePath = await this.filesystem.resolveSafePath(item.repo_rel_path, 'file');
      } catch (err) {
        const reason = err instanceof PathSecurityError ? err.code : 'FILE_UNAVAILABLE';
        await this.logging.logDownload({
          downloadSessionId: dl.id,
          clientId,
          userId: ctx.user.id,
          username: ctx.user.username,
          fileName: archiveName,
          virtualFilePath: dl.virtual_path,
          repoRelPath: item.repo_rel_path,
          status: 'failed',
          failureReason: reason,
          requestedAt,
          clientIp: meta.sourceIp,
          userAgent: meta.userAgent,
          sessionId: ctx.sessionId,
          requestId: meta.requestId
        });
        throw new DomainError(
          'RESOURCE_NOT_FOUND',
          'The requested resource does not exist or is unavailable.',
          404
        );
      }

      const itemFileName = path.basename(safePath.absPath);
      const readiness = await this.filesystem.evaluateFileReadiness(
        safePath.absPath,
        itemFileName,
        safePath.stats,
        settleMs
      );
      const actualSize = safePath.stats.size;
      const actualMtimeMs = Math.trunc(safePath.stats.mtimeMs);
      const fileChanged =
        actualSize !== Number(item.expected_size) || actualMtimeMs !== Number(item.expected_mtime_ms);

      if (!readiness.isReadyForDownload || fileChanged) {
        const reason = fileChanged
          ? 'SOURCE_FILE_MODIFIED_REINITIATE'
          : (readiness.inProgressReason ?? 'FILE_IN_PROGRESS');
        await this.logging.logDownload({
          downloadSessionId: dl.id,
          clientId,
          userId: ctx.user.id,
          username: ctx.user.username,
          fileName: archiveName,
          virtualFilePath: dl.virtual_path,
          repoRelPath: item.repo_rel_path,
          fileSize: Number(dl.expected_size),
          status: 'failed',
          failureReason: reason,
          requestedAt,
          clientIp: meta.sourceIp,
          userAgent: meta.userAgent,
          sessionId: ctx.sessionId,
          requestId: meta.requestId
        });
        throw new DomainError(
          'FILE_CHANGED_OR_IN_PROGRESS',
          'One or more files are currently changing or being written; please refresh and retry.',
          409
        );
      }

      totalUncompressedSize += actualSize;
      zipEntries.push({
        archiveEntryPath: item.archive_entry_path,
        absPath: safePath.absPath,
        mtime: safePath.stats.mtime,
        size: actualSize
      });
    }

    const startedAt = new Date();
    await this.logging.logDownload({
      downloadSessionId: dl.id,
      clientId,
      userId: ctx.user.id,
      username: ctx.user.username,
      fileName: archiveName,
      virtualFilePath: dl.virtual_path,
      repoRelPath: dl.repo_rel_path,
      fileSize: totalUncompressedSize,
      bytesTransferred: 0,
      status: 'started',
      requestedAt,
      startedAt,
      clientIp: meta.sourceIp,
      userAgent: meta.userAgent,
      sessionId: ctx.sessionId,
      requestId: meta.requestId
    });

    await this.logging.logFileActivity({
      activityType: 'download_started',
      clientId,
      userId: ctx.user.id,
      username: ctx.user.username,
      virtualPath: dl.virtual_path,
      targetRepoRelPath: dl.repo_rel_path,
      result: 'allowed',
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      sessionId: ctx.sessionId,
      requestId: meta.requestId,
      metadata: {
        downloadSessionId: dl.id,
        isArchive: true,
        archiveName,
        fileCount: zipEntries.length
      }
    });

    const safeFileHeader = sanitizeDownloadFilename(archiveName);
    const encodedFileName = encodeURIComponent(archiveName);

    reply.code(200);
    reply.header('Accept-Ranges', 'none');
    reply.header('Content-Type', 'application/zip');
    reply.header(
      'Content-Disposition',
      `attachment; filename="${safeFileHeader}"; filename*=UTF-8''${encodedFileName}`
    );
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, no-store');

    const abortController = new AbortController();
    const { stream: zipStream, completion } = createStreamingZipArchive(zipEntries, {
      signal: abortController.signal
    });
    // Prevent unhandled rejection if aborted or errored; errors propagate through stream error event
    void completion.catch(() => undefined);

    let bytesTransferred = 0;
    let outcomeLogged = false;

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, cb) {
        bytesTransferred += chunk.length;
        cb(null, chunk);
      },
      flush: (cb) => {
        if (outcomeLogged) {
          cb();
          return;
        }
        outcomeLogged = true;
        const completedAt = new Date();
        Promise.all([
          this.logging.logDownload({
            downloadSessionId: dl.id,
            clientId,
            userId: ctx.user.id,
            username: ctx.user.username,
            fileName: archiveName,
            virtualFilePath: dl.virtual_path,
            repoRelPath: dl.repo_rel_path,
            fileSize: totalUncompressedSize,
            bytesTransferred,
            status: 'completed',
            requestedAt,
            startedAt,
            completedAt,
            clientIp: meta.sourceIp,
            userAgent: meta.userAgent,
            sessionId: ctx.sessionId,
            requestId: meta.requestId
          }),
          this.logging.logFileActivity({
            activityType: 'download_completed',
            clientId,
            userId: ctx.user.id,
            username: ctx.user.username,
            virtualPath: dl.virtual_path,
            targetRepoRelPath: dl.repo_rel_path,
            result: 'allowed',
            sourceIp: meta.sourceIp,
            userAgent: meta.userAgent,
            sessionId: ctx.sessionId,
            requestId: meta.requestId,
            metadata: {
              downloadSessionId: dl.id,
              isArchive: true,
              archiveName,
              fileCount: zipEntries.length,
              bytesTransferred,
              includedFiles: itemsRes.rows.map((r) => r.virtual_path)
            }
          }),
          this.appPool.query(`UPDATE app.clients SET last_activity_at = NOW() WHERE id = $1`, [
            clientId
          ]),
          this.appPool.query(`UPDATE app.users SET last_activity_at = NOW() WHERE id = $1`, [
            ctx.user.id
          ])
        ])
          .then(() => cb())
          .catch((err) => cb(err instanceof Error ? err : new Error(String(err))));
      }
    });

    zipStream.on('error', (err) => {
      if (!outcomeLogged) {
        outcomeLogged = true;
        void this.logging.logDownload({
          downloadSessionId: dl.id,
          clientId,
          userId: ctx.user.id,
          username: ctx.user.username,
          fileName: archiveName,
          virtualFilePath: dl.virtual_path,
          repoRelPath: dl.repo_rel_path,
          fileSize: totalUncompressedSize,
          bytesTransferred,
          status: 'failed',
          failureReason: err.message,
          requestedAt,
          startedAt,
          completedAt: new Date(),
          clientIp: meta.sourceIp,
          userAgent: meta.userAgent,
          sessionId: ctx.sessionId,
          requestId: meta.requestId
        });
      }
      meter.destroy(err);
    });

    reply.raw.on('close', () => {
      if (!outcomeLogged && !reply.raw.writableEnded) {
        outcomeLogged = true;
        abortController.abort();
        if (!zipStream.destroyed) zipStream.destroy();
        void Promise.all([
          this.logging.logDownload({
            downloadSessionId: dl.id,
            clientId,
            userId: ctx.user.id,
            username: ctx.user.username,
            fileName: archiveName,
            virtualFilePath: dl.virtual_path,
            repoRelPath: dl.repo_rel_path,
            fileSize: totalUncompressedSize,
            bytesTransferred,
            status: 'interrupted',
            failureReason: 'CLIENT_CONNECTION_CLOSED',
            requestedAt,
            startedAt,
            completedAt: new Date(),
            clientIp: meta.sourceIp,
            userAgent: meta.userAgent,
            sessionId: ctx.sessionId,
            requestId: meta.requestId
          }),
          this.logging.logFileActivity({
            activityType: 'download_interrupted',
            clientId,
            userId: ctx.user.id,
            username: ctx.user.username,
            virtualPath: dl.virtual_path,
            targetRepoRelPath: dl.repo_rel_path,
            result: 'error',
            sourceIp: meta.sourceIp,
            userAgent: meta.userAgent,
            sessionId: ctx.sessionId,
            requestId: meta.requestId,
            metadata: { downloadSessionId: dl.id, isArchive: true, bytesTransferred }
          })
        ]).catch(() => undefined);
      }
    });

    zipStream.pipe(meter);
    await reply.send(meter);
  }

  async getClientDownloadHistory(
    clientId: string,
    page: number,
    pageSize: number
  ): Promise<{ items: PortalDownloadHistoryItem[]; total: number; page: number; pageSize: number }> {
    const countRes = await this.appPool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM audit.download_logs WHERE client_id = $1`,
      [clientId]
    );
    const total = Number(countRes.rows[0]?.total ?? 0);
    const offset = (page - 1) * pageSize;

    const rowsRes = await this.appPool.query<{
      id: string;
      file_name: string;
      virtual_file_path: string;
      file_size: string | null;
      bytes_transferred: string;
      status: PortalDownloadHistoryItem['status'];
      requested_at: Date;
      started_at: Date | null;
      completed_at: Date | null;
    }>(
      `SELECT id::text, file_name, virtual_file_path, file_size::text, bytes_transferred::text,
              status, requested_at, started_at, completed_at
       FROM audit.download_logs
       WHERE client_id = $1
       ORDER BY event_time DESC
       LIMIT $2 OFFSET $3`,
      [clientId, pageSize, offset]
    );

    return {
      total,
      page,
      pageSize,
      items: rowsRes.rows.map((r) => ({
        id: Number(r.id),
        fileName: r.file_name,
        virtualFilePath: r.virtual_file_path,
        fileSize: r.file_size !== null ? Number(r.file_size) : null,
        bytesTransferred: Number(r.bytes_transferred),
        status: r.status,
        requestedAt: r.requested_at.toISOString(),
        startedAt: r.started_at ? r.started_at.toISOString() : null,
        completedAt: r.completed_at ? r.completed_at.toISOString() : null
      }))
    };
  }
}
