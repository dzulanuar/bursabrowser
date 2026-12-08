import path from 'node:path';
import type { Pool } from 'pg';
import type {
  PortalBrowseResponse,
  PortalDashboardResponse,
  PortalDownloadHistoryItem,
  PortalFileEntry,
  PortalFolderEntry,
  PortalSearchResponse,
  PortalTreeNode
} from '@bursabrowser/shared';
import type { AppConfig } from '../config/env.js';
import type { RequestMeta, SessionContext } from './auth.service.js';
import { DomainError } from './errors.js';
import {
  FilesystemService,
  PathSecurityError,
  type SafeResolvedPath
} from './filesystem.service.js';
import type { LoggingService } from './logging.service.js';
import type {
  ActiveAssignmentRecord,
  PermissionEvaluationService
} from './permission-evaluation.service.js';

export interface ResolvedClientTarget {
  mount: ActiveAssignmentRecord;
  subPath: string;
  virtualPath: string;
  repoRelPath: string;
  safePath: SafeResolvedPath;
}

const MIME_BY_EXT: Record<string, string> = {
  txt: 'Text Document',
  csv: 'CSV Spreadsheet',
  tsv: 'TSV Data',
  json: 'JSON Data',
  xml: 'XML Document',
  pdf: 'PDF Document',
  zip: 'ZIP Archive',
  gz: 'GZIP Archive',
  xlsx: 'Excel Workbook',
  xls: 'Excel 97-2003',
  dat: 'Binary Data File',
  log: 'Log File'
};

export function describeFileType(ext: string): string {
  return MIME_BY_EXT[ext.toLowerCase()] ?? (ext ? `${ext.toUpperCase()} File` : 'File');
}

const GENERIC_NOT_FOUND_MSG = 'The requested resource does not exist or is unavailable.';

export class FileBrowserService {
  constructor(
    private readonly appPool: Pool,
    private readonly filesystem: FilesystemService,
    private readonly permissionEval: PermissionEvaluationService,
    private readonly logging: LoggingService,
    private readonly cfg: AppConfig
  ) {}

  async getFileSettleMs(): Promise<number> {
    const res = await this.appPool.query<{ value: unknown }>(
      `SELECT value FROM app.system_settings WHERE key = 'file_settle_ms' LIMIT 1`
    );
    const val = Number(res.rows[0]?.value);
    return Number.isFinite(val) && val >= 0 ? val : this.cfg.FILE_SETTLE_MS;
  }

  private requireClientId(ctx: SessionContext): string {
    if (!ctx.user.clientId) {
      throw new DomainError('FORBIDDEN', 'Client context is required.', 403);
    }
    return ctx.user.clientId;
  }

  private buildVirtualPath(mountName: string, subPath: string): string {
    return subPath ? `/${mountName}/${subPath}` : `/${mountName}`;
  }

  async resolveClientTarget(
    ctx: SessionContext,
    mountId: string,
    rawSubPath: string,
    expectedKind: 'dir' | 'file',
    meta: RequestMeta
  ): Promise<ResolvedClientTarget> {
    const clientId = this.requireClientId(ctx);
    const mounts = await this.permissionEval.getActiveAssignments(clientId);
    const mount = mounts.find((m) => m.assignmentId === mountId);

    if (!mount) {
      await this.logging.logFileActivity({
        activityType: 'unauthorized_access',
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        virtualPath: `mount:${mountId}/${rawSubPath}`,
        result: 'denied',
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId,
        metadata: { reason: 'unknown_or_unassigned_mount' }
      });
      throw new DomainError('RESOURCE_NOT_FOUND', GENERIC_NOT_FOUND_MSG, 404);
    }

    let subPath: string;
    try {
      subPath = this.filesystem.normalizeRelativePath(rawSubPath, {
        allowEmpty: expectedKind === 'dir'
      });
    } catch (err) {
      if (err instanceof PathSecurityError) {
        await this.logging.logSecurityEvent({
          severity: 'high',
          eventType: err.securityEventType,
          userId: ctx.user.id,
          clientId,
          username: ctx.user.username,
          sourceIp: meta.sourceIp,
          userAgent: meta.userAgent,
          targetResource: `mount:${mount.virtualMountName}/${rawSubPath}`,
          requestId: meta.requestId,
          details: { code: err.code }
        });
        await this.logging.logFileActivity({
          activityType: 'unauthorized_access',
          clientId,
          userId: ctx.user.id,
          username: ctx.user.username,
          virtualPath: `/${mount.virtualMountName}/${rawSubPath}`,
          result: 'denied',
          sourceIp: meta.sourceIp,
          userAgent: meta.userAgent,
          sessionId: ctx.sessionId,
          requestId: meta.requestId,
          metadata: { code: err.code }
        });
      }
      throw new DomainError('RESOURCE_NOT_FOUND', GENERIC_NOT_FOUND_MSG, 404);
    }

    const virtualPath = this.buildVirtualPath(mount.virtualMountName, subPath);
    const candidateRepoRelPath = subPath ? `${mount.repoRelPath}/${subPath}` : mount.repoRelPath;

    const evalRes =
      expectedKind === 'dir'
        ? await this.permissionEval.evaluateFolder(clientId, candidateRepoRelPath)
        : await this.permissionEval.evaluateFile(clientId, candidateRepoRelPath);

    if (!evalRes.accessible) {
      const activityType =
        evalRes.state === 'HIDDEN'
          ? 'hidden_folder_attempt'
          : evalRes.state === 'DISABLED'
            ? 'disabled_folder_attempt'
            : 'unauthorized_access';

      await this.logging.logFileActivity({
        activityType,
        clientId,
        userId: ctx.user.id,
        username: ctx.user.username,
        virtualPath,
        targetRepoRelPath: candidateRepoRelPath,
        result: 'denied',
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        sessionId: ctx.sessionId,
        requestId: meta.requestId,
        metadata: { state: evalRes.state }
      });

      if (evalRes.state === 'HIDDEN' || evalRes.state === 'DISABLED') {
        await this.logging.logSecurityEvent({
          severity: 'medium',
          eventType:
            evalRes.state === 'HIDDEN' ? 'hidden_folder_probe' : 'disabled_folder_probe',
          userId: ctx.user.id,
          clientId,
          username: ctx.user.username,
          sourceIp: meta.sourceIp,
          userAgent: meta.userAgent,
          targetResource: virtualPath,
          requestId: meta.requestId,
          details: { state: evalRes.state }
        });
      }

      // Uniform 404 prevents resource existence enumeration
      throw new DomainError('RESOURCE_NOT_FOUND', GENERIC_NOT_FOUND_MSG, 404);
    }

    let safePath: SafeResolvedPath;
    try {
      safePath = await this.filesystem.resolveSafePath(candidateRepoRelPath, expectedKind);
    } catch (err) {
      if (
        err instanceof PathSecurityError &&
        (err.code === 'SYMLINK_BLOCKED' ||
          err.code === 'REPARSE_POINT_BLOCKED' ||
          err.code === 'PATH_BOUNDARY_VIOLATION')
      ) {
        await this.logging.logSecurityEvent({
          severity: 'critical',
          eventType: err.securityEventType,
          userId: ctx.user.id,
          clientId,
          username: ctx.user.username,
          sourceIp: meta.sourceIp,
          userAgent: meta.userAgent,
          targetResource: virtualPath,
          requestId: meta.requestId,
          details: { code: err.code }
        });
      }
      throw new DomainError('RESOURCE_NOT_FOUND', GENERIC_NOT_FOUND_MSG, 404);
    }

    return {
      mount,
      subPath,
      virtualPath,
      repoRelPath: safePath.canonicalRelPath,
      safePath
    };
  }

  async getDashboard(ctx: SessionContext): Promise<PortalDashboardResponse> {
    const clientId = this.requireClientId(ctx);
    const mounts = await this.permissionEval.getActiveAssignments(clientId);

    const visibleMounts = [];
    for (const m of mounts) {
      const ev = await this.permissionEval.evaluateFolder(clientId, m.repoRelPath);
      if (!ev.accessible) continue;
      try {
        await this.filesystem.resolveSafePath(m.repoRelPath, 'dir');
        visibleMounts.push({
          mountId: m.assignmentId,
          mountName: m.virtualMountName,
          scope: m.scope
        });
      } catch {
        // Skip missing or unsafe physical root
      }
    }

    const recentRes = await this.appPool.query<{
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
       LIMIT 10`,
      [clientId]
    );

    return {
      companyName: ctx.user.companyName ?? 'Client Portal',
      username: ctx.user.username,
      mounts: visibleMounts,
      recentDownloads: recentRes.rows.map((r) => ({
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

  private async countAuthorizedFilesRecursive(
    clientId: string,
    repoRelPath: string,
    settleMs: number,
    depth: number
  ): Promise<{ fileCount: number; readyFileCount: number }> {
    if (depth > 10) return { fileCount: 0, readyFileCount: 0 };
    const ev = await this.permissionEval.evaluateFolder(clientId, repoRelPath);
    if (!ev.accessible) return { fileCount: 0, readyFileCount: 0 };

    let listing;
    try {
      listing = await this.filesystem.listDirectory(repoRelPath, settleMs);
    } catch {
      return { fileCount: 0, readyFileCount: 0 };
    }

    let fileCount = 0;
    let readyFileCount = 0;
    for (const f of listing.files) {
      if (f.isIgnoredTemp) continue;
      fileCount += 1;
      if (f.isReadyForDownload) readyFileCount += 1;
    }

    for (const sub of listing.subfolders) {
      const subCounts = await this.countAuthorizedFilesRecursive(
        clientId,
        sub.repoRelPath,
        settleMs,
        depth + 1
      );
      fileCount += subCounts.fileCount;
      readyFileCount += subCounts.readyFileCount;
    }

    return { fileCount, readyFileCount };
  }

  async getAuthorizedTree(ctx: SessionContext): Promise<PortalTreeNode[]> {
    const clientId = this.requireClientId(ctx);
    const mounts = await this.permissionEval.getActiveAssignments(clientId);
    const settleMs = await this.getFileSettleMs();

    const buildBranch = async (
      mountId: string,
      mountRepoRel: string,
      subPath: string,
      name: string,
      depth: number
    ): Promise<PortalTreeNode | null> => {
      if (depth > 10) return null;
      const fullRel = subPath ? `${mountRepoRel}/${subPath}` : mountRepoRel;
      const ev = await this.permissionEval.evaluateFolder(clientId, fullRel);
      if (!ev.accessible) return null;

      let listing;
      try {
        listing = await this.filesystem.listDirectory(fullRel, settleMs);
      } catch {
        return null;
      }

      let fileCount = 0;
      let readyFileCount = 0;
      for (const f of listing.files) {
        if (f.isIgnoredTemp) continue;
        fileCount += 1;
        if (f.isReadyForDownload) readyFileCount += 1;
      }

      const children: PortalTreeNode[] = [];
      for (const sub of listing.subfolders) {
        const nextSub = subPath ? `${subPath}/${sub.name}` : sub.name;
        const childNode = await buildBranch(mountId, mountRepoRel, nextSub, sub.name, depth + 1);
        if (childNode) {
          children.push(childNode);
          fileCount += childNode.fileCount;
          readyFileCount += childNode.readyFileCount;
        }
      }

      return {
        mountId,
        name,
        virtualPath: subPath,
        fileCount,
        readyFileCount,
        children
      };
    };

    const roots: PortalTreeNode[] = [];
    for (const mount of mounts) {
      const node = await buildBranch(
        mount.assignmentId,
        mount.repoRelPath,
        '',
        mount.virtualMountName,
        0
      );
      if (node) roots.push(node);
    }
    return roots;
  }

  async browse(
    ctx: SessionContext,
    params: {
      mountId: string;
      path: string;
      page: number;
      pageSize: number;
      sortBy: 'name' | 'size' | 'modifiedAt';
      sortDir: 'asc' | 'desc';
    },
    meta: RequestMeta
  ): Promise<PortalBrowseResponse> {
    const clientId = this.requireClientId(ctx);
    const target = await this.resolveClientTarget(ctx, params.mountId, params.path, 'dir', meta);
    const settleMs = await this.getFileSettleMs();

    const listing = await this.filesystem.listDirectory(target.repoRelPath, settleMs);

    // Filter subfolders strictly through centralized PermissionEvaluationService
    const folders: PortalFolderEntry[] = [];
    let subfolderFileCount = 0;
    let subfolderReadyFileCount = 0;
    for (const sub of listing.subfolders) {
      const ev = await this.permissionEval.evaluateFolder(clientId, sub.repoRelPath);
      if (ev.accessible) {
        const counts = await this.countAuthorizedFilesRecursive(
          clientId,
          sub.repoRelPath,
          settleMs,
          1
        );
        subfolderFileCount += counts.fileCount;
        subfolderReadyFileCount += counts.readyFileCount;
        folders.push({
          name: sub.name,
          virtualPath: target.subPath ? `${target.subPath}/${sub.name}` : sub.name,
          fileCount: counts.fileCount,
          readyFileCount: counts.readyFileCount
        });
      }
    }

    // Filter out temp/staging files (e.g. *.tmp, *.part) completely
    const visibleFiles: PortalFileEntry[] = listing.files
      .filter((f) => !f.isIgnoredTemp)
      .map((f) => ({
        name: f.name,
        extension: f.extension,
        virtualPath: target.subPath ? `${target.subPath}/${f.name}` : f.name,
        mountId: target.mount.assignmentId,
        size: f.size,
        modifiedAt: f.modifiedAt,
        fileType: describeFileType(f.extension),
        isReadyForDownload: f.isReadyForDownload
      }));

    const directFileCount = visibleFiles.length;
    const directReadyFileCount = visibleFiles.filter((f) => f.isReadyForDownload).length;

    // Apply sorting
    const dirMult = params.sortDir === 'desc' ? -1 : 1;
    visibleFiles.sort((a, b) => {
      if (params.sortBy === 'size') return (a.size - b.size) * dirMult;
      if (params.sortBy === 'modifiedAt') {
        return (new Date(a.modifiedAt).getTime() - new Date(b.modifiedAt).getTime()) * dirMult;
      }
      return a.name.localeCompare(b.name) * dirMult;
    });

    folders.sort((a, b) =>
      params.sortBy === 'name' ? a.name.localeCompare(b.name) * dirMult : a.name.localeCompare(b.name)
    );

    const totalItems = visibleFiles.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / params.pageSize));
    const safePage = Math.min(params.page, totalPages);
    const start = (safePage - 1) * params.pageSize;
    const pagedFiles = visibleFiles.slice(start, start + params.pageSize);

    const breadcrumbs: Array<{ label: string; path: string }> = [
      { label: target.mount.virtualMountName, path: '' }
    ];
    if (target.subPath) {
      const segs = target.subPath.split('/');
      for (let i = 0; i < segs.length; i++) {
        breadcrumbs.push({
          label: segs[i]!,
          path: segs.slice(0, i + 1).join('/')
        });
      }
    }

    await this.logging.logFileActivity({
      activityType: target.subPath ? 'folder_opened' : 'folder_listed',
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
      metadata: { folderCount: folders.length, fileCount: totalItems }
    });

    return {
      mountId: target.mount.assignmentId,
      mountName: target.mount.virtualMountName,
      currentPath: target.subPath,
      breadcrumbs,
      folders,
      files: pagedFiles,
      folderStats: {
        fileCount: directFileCount + subfolderFileCount,
        readyFileCount: directReadyFileCount + subfolderReadyFileCount,
        directFileCount,
        directReadyFileCount
      },
      pagination: {
        page: safePage,
        pageSize: params.pageSize,
        totalItems,
        totalPages
      },
      sortBy: params.sortBy,
      sortDir: params.sortDir
    };
  }

  async search(
    ctx: SessionContext,
    params: { query: string; mountId?: string; page: number; pageSize: number },
    meta: RequestMeta
  ): Promise<PortalSearchResponse> {
    const clientId = this.requireClientId(ctx);
    const q = params.query.trim();
    const qLower = q.toLowerCase();
    const settleMs = await this.getFileSettleMs();

    const mounts = await this.permissionEval.getActiveAssignments(clientId);
    const targetMounts = params.mountId
      ? mounts.filter((m) => m.assignmentId === params.mountId)
      : mounts;

    const matches: PortalFileEntry[] = [];

    const walkSearch = async (
      mount: ActiveAssignmentRecord,
      subPath: string,
      depth: number
    ): Promise<void> => {
      if (depth > 10 || matches.length >= 1000) return;
      const fullRel = subPath ? `${mount.repoRelPath}/${subPath}` : mount.repoRelPath;
      const ev = await this.permissionEval.evaluateFolder(clientId, fullRel);
      if (!ev.accessible) return;

      let listing;
      try {
        listing = await this.filesystem.listDirectory(fullRel, settleMs);
      } catch {
        return;
      }

      for (const file of listing.files) {
        if (file.isIgnoredTemp) continue;
        if (!qLower || file.name.toLowerCase().includes(qLower)) {
          matches.push({
            name: file.name,
            extension: file.extension,
            virtualPath: subPath ? `${subPath}/${file.name}` : file.name,
            mountId: mount.assignmentId,
            size: file.size,
            modifiedAt: file.modifiedAt,
            fileType: describeFileType(file.extension),
            isReadyForDownload: file.isReadyForDownload
          });
        }
      }

      for (const sub of listing.subfolders) {
        const nextSub = subPath ? `${subPath}/${sub.name}` : sub.name;
        await walkSearch(mount, nextSub, depth + 1);
      }
    };

    for (const m of targetMounts) {
      await walkSearch(m, '', 0);
    }

    matches.sort((a, b) => a.name.localeCompare(b.name));
    const totalItems = matches.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / params.pageSize));
    const safePage = Math.min(params.page, totalPages);
    const start = (safePage - 1) * params.pageSize;

    await this.logging.logFileActivity({
      activityType: 'file_searched',
      clientId,
      userId: ctx.user.id,
      username: ctx.user.username,
      searchQuery: q,
      result: 'allowed',
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      sessionId: ctx.sessionId,
      requestId: meta.requestId,
      metadata: { matchCount: totalItems, mountId: params.mountId ?? null }
    });

    return {
      query: q,
      items: matches.slice(start, start + params.pageSize),
      pagination: {
        page: safePage,
        pageSize: params.pageSize,
        totalItems,
        totalPages
      }
    };
  }

  async getFileDetails(
    ctx: SessionContext,
    mountId: string,
    rawPath: string,
    meta: RequestMeta
  ): Promise<PortalFileEntry> {
    const clientId = this.requireClientId(ctx);
    const target = await this.resolveClientTarget(ctx, mountId, rawPath, 'file', meta);
    const settleMs = await this.getFileSettleMs();
    const fileName = path.basename(target.safePath.absPath);
    const readiness = await this.filesystem.evaluateFileReadiness(
      target.safePath.absPath,
      fileName,
      target.safePath.stats,
      settleMs
    );

    if (readiness.isIgnoredTemp) {
      throw new DomainError('RESOURCE_NOT_FOUND', GENERIC_NOT_FOUND_MSG, 404);
    }

    await this.logging.logFileActivity({
      activityType: 'file_details_viewed',
      clientId,
      userId: ctx.user.id,
      username: ctx.user.username,
      virtualPath: target.virtualPath,
      targetRepoRelPath: target.repoRelPath,
      result: 'allowed',
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      sessionId: ctx.sessionId,
      requestId: meta.requestId
    });

    const ext = path.extname(fileName).replace(/^\./, '').toLowerCase();
    return {
      name: fileName,
      extension: ext,
      virtualPath: target.subPath,
      mountId: target.mount.assignmentId,
      size: target.safePath.stats.size,
      modifiedAt: new Date(target.safePath.stats.mtimeMs).toISOString(),
      fileType: describeFileType(ext),
      isReadyForDownload: readiness.isReadyForDownload
    };
  }
}
