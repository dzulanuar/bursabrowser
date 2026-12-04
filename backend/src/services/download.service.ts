import path from 'node:path';
import { Transform } from 'node:stream';
import type { FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import type { PortalDownloadHistoryItem } from '@bursabrowser/shared';
import type { AppConfig } from '../config/env.js';
import type { RequestMeta, SessionContext } from './auth.service.js';
import { DomainError } from './errors.js';
import type { FileBrowserService } from './file-browser.service.js';
import { FilesystemService, PathSecurityError } from './filesystem.service.js';
import type { LoggingService } from './logging.service.js';
import type { PermissionEvaluationService } from './permission-evaluation.service.js';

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
    }>(
      `SELECT id, session_id, client_id, repo_rel_path, virtual_path,
              expected_size::text, expected_mtime_ms::text, expires_at, revoked_at, created_at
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
        fileName: path.basename(dl.virtual_path),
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
