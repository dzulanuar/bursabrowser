import type { Pool } from 'pg';
import type {
  AdminBrowseResult,
  AuthenticatedUser,
  ClientFolderTreeNode,
  FolderRegistryNode,
  GlobalFolderStatus,
  PermissionMutationPayload,
  PermissionPreviewItem,
  PermissionRuleEffect
} from '@bursabrowser/shared';
import type { RequestMeta } from './auth.service.js';
import type { AuditService } from './audit.service.js';
import { DomainError } from './errors.js';
import { FilesystemService, PathSecurityError } from './filesystem.service.js';
import type { PermissionEvaluationService } from './permission-evaluation.service.js';

export class FolderManagementService {
  constructor(
    private readonly appPool: Pool,
    private readonly filesystem: FilesystemService,
    private readonly permissionEval: PermissionEvaluationService,
    private readonly auditService: AuditService
  ) {}

  private assertClientScope(actor: AuthenticatedUser, clientId: string): void {
    if (actor.role === 'super_admin') return;
    const scoped = actor.adminCapabilities.scopedClientIds;
    if (Array.isArray(scoped) && scoped.length > 0 && !scoped.includes(clientId)) {
      throw new DomainError(
        'CLIENT_OUT_OF_SCOPE',
        'You are not authorized to manage folders for this client.',
        403
      );
    }
  }

  private async ensureClientExists(clientId: string): Promise<{ id: string; companyName: string }> {
    const res = await this.appPool.query<{ id: string; company_name: string }>(
      `SELECT id, company_name FROM app.clients WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [clientId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new DomainError('CLIENT_NOT_FOUND', 'Client not found.', 404);
    }
    return { id: row.id, companyName: row.company_name };
  }

  /**
   * Synchronizes physical directories under REPO_ROOT into app.folder_registry.
   * Never modifies or deletes physical files/folders; marks missing DB entries exists_on_disk = FALSE.
   */
  async syncRepositoryRegistry(): Promise<{
    discoveredCount: number;
    markedMissingCount: number;
  }> {
    let discovered;
    try {
      discovered = await this.filesystem.scanDirectories();
    } catch (err) {
      if (err instanceof PathSecurityError) {
        throw new DomainError(err.code, err.message, 503);
      }
      throw err;
    }

    const dbClient = await this.appPool.connect();
    try {
      await dbClient.query('BEGIN');
      const idByLowerPath = new Map<string, string>();
      const seenLowerPaths: string[] = [];

      // Sort by depth ascending so parents are always upserted before children
      const sorted = [...discovered].sort(
        (a, b) => a.depth - b.depth || a.repoRelPath.localeCompare(b.repoRelPath)
      );

      for (const dir of sorted) {
        const parentId = dir.parentRelPath
          ? (idByLowerPath.get(dir.parentRelPath.toLowerCase()) ?? null)
          : null;

        const upsertRes = await dbClient.query<{ id: string }>(
          `INSERT INTO app.folder_registry (
            parent_id, repo_rel_path, name, depth, is_root, exists_on_disk, last_seen_at
          ) VALUES ($1, $2, $3, $4, $5, TRUE, NOW())
          ON CONFLICT (LOWER(repo_rel_path)) DO UPDATE SET
            parent_id = EXCLUDED.parent_id,
            repo_rel_path = EXCLUDED.repo_rel_path,
            name = EXCLUDED.name,
            depth = EXCLUDED.depth,
            is_root = EXCLUDED.is_root,
            exists_on_disk = TRUE,
            last_seen_at = NOW()
          RETURNING id`,
          [parentId, dir.repoRelPath, dir.name, dir.depth, dir.depth === 0]
        );

        const lower = dir.repoRelPath.toLowerCase();
        idByLowerPath.set(lower, upsertRes.rows[0]!.id);
        seenLowerPaths.push(lower);
      }

      let markedMissingCount = 0;
      if (seenLowerPaths.length === 0) {
        const missRes = await dbClient.query(
          `UPDATE app.folder_registry SET exists_on_disk = FALSE WHERE exists_on_disk = TRUE`
        );
        markedMissingCount = missRes.rowCount ?? 0;
      } else {
        const missRes = await dbClient.query(
          `UPDATE app.folder_registry
           SET exists_on_disk = FALSE
           WHERE exists_on_disk = TRUE AND NOT (LOWER(repo_rel_path) = ANY($1::text[]))`,
          [seenLowerPaths]
        );
        markedMissingCount = missRes.rowCount ?? 0;
      }

      await dbClient.query('COMMIT');
      return { discoveredCount: discovered.length, markedMissingCount };
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }
  }

  async listRegisteredFolders(includeMissing = false): Promise<FolderRegistryNode[]> {
    const res = await this.appPool.query<{
      id: string;
      parent_id: string | null;
      repo_rel_path: string;
      name: string;
      depth: number;
      is_root: boolean;
      global_status: GlobalFolderStatus;
      exists_on_disk: boolean;
      last_seen_at: Date;
      active_assignment_count: string;
    }>(
      `SELECT f.id, f.parent_id, f.repo_rel_path, f.name, f.depth, f.is_root,
              f.global_status, f.exists_on_disk, f.last_seen_at,
              COALESCE((
                SELECT COUNT(*)::text
                FROM app.client_folder_assignments a
                WHERE a.folder_id = f.id AND a.status = 'active'
              ), '0') AS active_assignment_count
       FROM app.folder_registry f
       ${includeMissing ? '' : 'WHERE f.exists_on_disk = TRUE'}
       ORDER BY f.repo_rel_path ASC`
    );

    return res.rows.map((r) => ({
      id: r.id,
      parentId: r.parent_id,
      repoRelPath: r.repo_rel_path,
      name: r.name,
      depth: r.depth,
      isRoot: r.is_root,
      globalStatus: r.global_status,
      existsOnDisk: r.exists_on_disk,
      lastSeenAt: r.last_seen_at.toISOString(),
      activeAssignmentCount: Number(r.active_assignment_count)
    }));
  }

  async getAdminRepositoryTree(syncFirst = true): Promise<FolderRegistryNode[]> {
    if (syncFirst) {
      await this.syncRepositoryRegistry();
    }
    return this.listRegisteredFolders(false);
  }

  async adminBrowseDirectory(rawRelPath = ''): Promise<AdminBrowseResult> {
    await this.syncRepositoryRegistry();
    let normalized = '';
    try {
      normalized = this.filesystem.normalizeRelativePath(rawRelPath, { allowEmpty: true });
    } catch (err) {
      if (err instanceof PathSecurityError) {
        throw new DomainError(err.code, err.message, 400);
      }
      throw err;
    }

    let listing;
    try {
      listing = await this.filesystem.listDirectory(normalized);
    } catch (err) {
      if (err instanceof PathSecurityError) {
        throw new DomainError(err.code, err.message, err.code === 'NOT_FOUND' ? 404 : 400);
      }
      throw err;
    }

    const allFolders = await this.listRegisteredFolders(false);
    const folderByLowerPath = new Map(allFolders.map((f) => [f.repoRelPath.toLowerCase(), f]));

    const folders: FolderRegistryNode[] = [];
    for (const sub of listing.subfolders) {
      const reg = folderByLowerPath.get(sub.repoRelPath.toLowerCase());
      if (reg) folders.push(reg);
    }

    return {
      rootPath: await this.filesystem.getEffectiveRepoRoot(),
      currentPath: normalized,
      folders,
      files: listing.files
        .filter((f) => !f.isIgnoredTemp)
        .map((f) => ({
          name: f.name,
          extension: f.extension,
          repoRelPath: f.repoRelPath,
          size: f.size,
          modifiedAt: f.modifiedAt,
          isReadyForDownload: f.isReadyForDownload,
          inProgressReason: f.inProgressReason
        }))
    };
  }

  /**
   * Synchronizes caches, active download sessions, and folder registry after a root folder change.
   */
  async onRepoRootChanged(): Promise<void> {
    this.permissionEval.invalidateAll();
    await this.appPool.query(
      `UPDATE app.download_sessions
       SET revoked_at = NOW()
       WHERE revoked_at IS NULL AND expires_at > NOW()`
    );
    await this.syncRepositoryRegistry();
  }

  async getClientFolderTree(
    clientId: string,
    actor: AuthenticatedUser,
    syncFirst = true
  ): Promise<ClientFolderTreeNode[]> {
    this.assertClientScope(actor, clientId);
    await this.ensureClientExists(clientId);
    if (syncFirst) {
      await this.syncRepositoryRegistry();
    }

    const folders = await this.listRegisteredFolders(false);
    const evalMap = await this.permissionEval.evaluateAllFoldersForAdminView(clientId, folders);

    return folders.map((f) => {
      const ev = evalMap.get(f.id)!;
      return {
        ...f,
        effectiveState: ev.state,
        accessible: ev.accessible,
        directAssignment: ev.directAssignment,
        inheritedFromPath: ev.inheritedFromPath,
        activeClientRules: ev.activeClientRules,
        blockingReasonPath: ev.blockingReasonPath
      };
    });
  }

  async previewClientPermissions(
    clientId: string,
    mutations: PermissionMutationPayload,
    actor: AuthenticatedUser
  ): Promise<{ changes: PermissionPreviewItem[]; summary: { granted: number; revoked: number; restricted: number } }> {
    this.assertClientScope(actor, clientId);
    await this.ensureClientExists(clientId);
    await this.syncRepositoryRegistry();

    const folders = await this.listRegisteredFolders(false);
    const results = await this.permissionEval.simulate(clientId, folders, mutations);

    let granted = 0;
    let revoked = 0;
    let restricted = 0;
    for (const item of results) {
      if (!item.changed) continue;
      if (!item.previousAccessible && item.proposedAccessible) granted++;
      else if (item.previousAccessible && !item.proposedAccessible) {
        if (
          item.proposedState === 'HIDDEN' ||
          item.proposedState === 'DISABLED' ||
          item.proposedState === 'EXPLICITLY_DENIED'
        ) {
          restricted++;
        } else {
          revoked++;
        }
      }
    }

    return {
      changes: results,
      summary: { granted, revoked, restricted }
    };
  }

  private async snapshotClientStateForAudit(clientId: string): Promise<{
    assignments: Array<{ folderId: string; path: string; scope: string; mountName: string }>;
    rules: Array<{ folderId: string; path: string; effect: string }>;
  }> {
    const [aRes, rRes] = await Promise.all([
      this.appPool.query<{
        folder_id: string;
        repo_rel_path: string;
        assignment_scope: string;
        virtual_mount_name: string;
      }>(
        `SELECT a.folder_id, f.repo_rel_path, a.assignment_scope, a.virtual_mount_name
         FROM app.client_folder_assignments a
         JOIN app.folder_registry f ON f.id = a.folder_id
         WHERE a.client_id = $1 AND a.status = 'active'
         ORDER BY f.repo_rel_path ASC`,
        [clientId]
      ),
      this.appPool.query<{
        folder_id: string;
        repo_rel_path: string;
        effect: PermissionRuleEffect;
      }>(
        `SELECT fp.folder_id, f.repo_rel_path, fp.effect
         FROM app.folder_permissions fp
         JOIN app.folder_registry f ON f.id = fp.folder_id
         WHERE fp.client_id = $1 AND fp.is_active = TRUE
         ORDER BY f.repo_rel_path ASC, fp.effect ASC`,
        [clientId]
      )
    ]);

    return {
      assignments: aRes.rows.map((r) => ({
        folderId: r.folder_id,
        path: r.repo_rel_path,
        scope: r.assignment_scope,
        mountName: r.virtual_mount_name
      })),
      rules: rRes.rows.map((r) => ({
        folderId: r.folder_id,
        path: r.repo_rel_path,
        effect: r.effect
      }))
    };
  }

  private async invalidateUnauthorizedDownloadSessions(clientId?: string): Promise<void> {
    const res = await this.appPool.query<{
      id: string;
      client_id: string;
      repo_rel_path: string;
      is_archive: boolean;
    }>(
      `SELECT id, client_id, repo_rel_path, is_archive
       FROM app.download_sessions
       WHERE revoked_at IS NULL AND expires_at > NOW()
         ${clientId ? 'AND client_id = $1' : ''}`,
      clientId ? [clientId] : []
    );

    for (const row of res.rows) {
      if (row.is_archive) {
        const itemsRes = await this.appPool.query<{ repo_rel_path: string }>(
          `SELECT repo_rel_path FROM app.download_session_items WHERE download_session_id = $1`,
          [row.id]
        );
        let shouldRevoke = itemsRes.rows.length === 0;
        for (const item of itemsRes.rows) {
          const ev = await this.permissionEval.evaluateFile(row.client_id, item.repo_rel_path);
          if (!ev.accessible) {
            shouldRevoke = true;
            break;
          }
        }
        if (shouldRevoke) {
          await this.appPool.query(
            `UPDATE app.download_sessions SET revoked_at = NOW() WHERE id = $1`,
            [row.id]
          );
        }
        continue;
      }

      const ev = await this.permissionEval.evaluateFile(row.client_id, row.repo_rel_path);
      if (!ev.accessible) {
        await this.appPool.query(
          `UPDATE app.download_sessions SET revoked_at = NOW() WHERE id = $1`,
          [row.id]
        );
      }
    }
  }

  async applyClientPermissions(
    clientId: string,
    mutations: PermissionMutationPayload,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<ClientFolderTreeNode[]> {
    this.assertClientScope(actor, clientId);
    const clientInfo = await this.ensureClientExists(clientId);
    await this.syncRepositoryRegistry();

    const previousState = await this.snapshotClientStateForAudit(clientId);
    const allFolders = await this.listRegisteredFolders(true);
    const folderById = new Map(allFolders.map((f) => [f.id, f]));

    const dbClient = await this.appPool.connect();
    try {
      await dbClient.query('BEGIN');

      // 1. Revoke requested assignments
      for (const folderId of mutations.assignmentsToRevoke ?? []) {
        await dbClient.query(
          `UPDATE app.client_folder_assignments
           SET status = 'revoked', revoked_by = $3, revoked_at = NOW()
           WHERE client_id = $1 AND folder_id = $2 AND status = 'active'`,
          [clientId, folderId, actor.id]
        );
      }

      // Track used virtual mount names to prevent collisions across multiple roots/subfolders
      const activeMountsRes = await dbClient.query<{ folder_id: string; virtual_mount_name: string }>(
        `SELECT folder_id, virtual_mount_name
         FROM app.client_folder_assignments
         WHERE client_id = $1 AND status = 'active'`,
        [clientId]
      );
      const usedNames = new Map<string, string>(); // lowerName -> folderId
      for (const m of activeMountsRes.rows) {
        usedNames.set(m.virtual_mount_name.toLowerCase(), m.folder_id);
      }

      // 2. Add/update requested assignments
      for (const add of mutations.assignmentsToAdd ?? []) {
        const folder = folderById.get(add.folderId);
        if (!folder) {
          throw new DomainError('FOLDER_NOT_FOUND', `Folder ${add.folderId} not found.`, 404);
        }
        const effectiveScope = folder.isRoot && add.scope === 'subfolder_recursive'
          ? 'root_recursive'
          : add.scope;

        let mountName = add.virtualMountName?.trim() || folder.name;
        if (mountName.includes('/') || mountName.includes('\\') || mountName.includes(':')) {
          throw new DomainError('INVALID_MOUNT_NAME', 'Invalid virtual mount name.', 400);
        }

        const existingOwner = usedNames.get(mountName.toLowerCase());
        if (existingOwner && existingOwner !== folder.id) {
          mountName = folder.repoRelPath.replace(/\//g, ' - ');
          let suffix = 2;
          while (
            usedNames.has(mountName.toLowerCase()) &&
            usedNames.get(mountName.toLowerCase()) !== folder.id
          ) {
            mountName = `${folder.repoRelPath.replace(/\//g, ' - ')} (${suffix++})`;
          }
        }
        usedNames.set(mountName.toLowerCase(), folder.id);

        // Revoke any existing active assignment on same folder if scope/mount changed, or insert fresh
        await dbClient.query(
          `UPDATE app.client_folder_assignments
           SET status = 'revoked', revoked_by = $3, revoked_at = NOW()
           WHERE client_id = $1 AND folder_id = $2 AND status = 'active'`,
          [clientId, folder.id, actor.id]
        );

        await dbClient.query(
          `INSERT INTO app.client_folder_assignments (
            client_id, folder_id, assignment_scope, virtual_mount_name, status, assigned_by
          ) VALUES ($1, $2, $3, $4, 'active', $5)`,
          [clientId, folder.id, effectiveScope, mountName, actor.id]
        );

        // Explicitly assigning a folder clears any previous 'revoked' rule on that exact folder
        await dbClient.query(
          `UPDATE app.folder_permissions
           SET is_active = FALSE, updated_by = $3
           WHERE client_id = $1 AND folder_id = $2 AND effect = 'revoked' AND is_active = TRUE`,
          [clientId, folder.id, actor.id]
        );
      }

      // 3. Clear requested rules
      for (const clear of mutations.rulesToClear ?? []) {
        if (clear.effect) {
          await dbClient.query(
            `UPDATE app.folder_permissions
             SET is_active = FALSE, updated_by = $4
             WHERE client_id = $1 AND folder_id = $2 AND effect = $3 AND is_active = TRUE`,
            [clientId, clear.folderId, clear.effect, actor.id]
          );
        } else {
          await dbClient.query(
            `UPDATE app.folder_permissions
             SET is_active = FALSE, updated_by = $3
             WHERE client_id = $1 AND folder_id = $2 AND is_active = TRUE`,
            [clientId, clear.folderId, actor.id]
          );
        }
      }

      // 4. Set requested restriction rules
      for (const rule of mutations.rulesToSet ?? []) {
        if (!folderById.has(rule.folderId)) {
          throw new DomainError('FOLDER_NOT_FOUND', `Folder ${rule.folderId} not found.`, 404);
        }

        if (rule.effect === 'revoked') {
          await dbClient.query(
            `UPDATE app.client_folder_assignments
             SET status = 'revoked', revoked_by = $3, revoked_at = NOW()
             WHERE client_id = $1 AND folder_id = $2 AND status = 'active'`,
            [clientId, rule.folderId, actor.id]
          );
        }

        await dbClient.query(
          `INSERT INTO app.folder_permissions (
            client_id, folder_id, effect, reason, is_active, created_by, updated_by
          ) VALUES ($1, $2, $3, $4, TRUE, $5, $5)
          ON CONFLICT DO NOTHING`,
          [clientId, rule.folderId, rule.effect, rule.reason ?? null, actor.id]
        );
      }

      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }

    // Immediate synchronous cache invalidation + download session pruning
    this.permissionEval.invalidateClient(clientId);
    await this.invalidateUnauthorizedDownloadSessions(clientId);

    const newState = await this.snapshotClientStateForAudit(clientId);
    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'permissions_modified',
      affectedClientId: clientId,
      affectedClientName: clientInfo.companyName,
      affectedResource: `client_permissions:${clientInfo.companyName}`,
      previousValue: previousState,
      newValue: newState,
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return this.getClientFolderTree(clientId, actor, false);
  }

  async setGlobalFolderStatus(
    folderId: string,
    globalStatus: GlobalFolderStatus,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<FolderRegistryNode> {
    const res = await this.appPool.query<{
      id: string;
      repo_rel_path: string;
      global_status: GlobalFolderStatus;
    }>(
      `SELECT id, repo_rel_path, global_status
       FROM app.folder_registry
       WHERE id = $1
       LIMIT 1`,
      [folderId]
    );

    const existing = res.rows[0];
    if (!existing) {
      throw new DomainError('FOLDER_NOT_FOUND', 'Folder not found.', 404);
    }

    await this.appPool.query(
      `UPDATE app.folder_registry SET global_status = $1 WHERE id = $2`,
      [globalStatus, folderId]
    );

    this.permissionEval.invalidateAll();
    await this.invalidateUnauthorizedDownloadSessions();

    const actionMap: Record<GlobalFolderStatus, string> = {
      active: existing.global_status === 'hidden' ? 'folder_unhidden' : 'folder_enabled',
      hidden: 'folder_hidden',
      disabled: 'folder_disabled'
    };

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: actionMap[globalStatus],
      affectedResource: `folder:${existing.repo_rel_path}`,
      previousValue: { globalStatus: existing.global_status },
      newValue: { globalStatus },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    const updated = (await this.listRegisteredFolders(true)).find((f) => f.id === folderId);
    return updated!;
  }
}
