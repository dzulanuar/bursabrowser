import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { DashboardSummary, DownloadStatus } from '@bursabrowser/shared';
import type { AuthorizationService } from '../services/authorization.service.js';
import type { FilesystemService } from '../services/filesystem.service.js';

export function registerAdminDashboardRoutes(
  app: FastifyInstance,
  appPool: Pool,
  filesystem: FilesystemService,
  authz: AuthorizationService
): void {
  let cachedRepoStats: { totalFiles: number; totalStorageBytes: number; cachedAt: number } | null =
    null;

  app.get(
    '/api/v1/admin/dashboard/summary',
    {
      preHandler: [
        authz.requireAuth,
        authz.requirePasswordUpdated,
        authz.requireRole(['super_admin', 'admin'])
      ]
    },
    async (_request, reply) => {
      const now = Date.now();
      if (!cachedRepoStats || now - cachedRepoStats.cachedAt > 30_000) {
        const stats = await filesystem.computeRepositoryStats();
        cachedRepoStats = { ...stats, cachedAt: now };
      }

      const [
        clientCounts,
        folderCounts,
        failedLoginsRes,
        recentDownloads,
        recentLogins,
        recentAdmin,
        recentSec
      ] = await Promise.all([
        appPool.query<{
          total: string;
          active: string;
          suspended: string;
          disabled: string;
          locked: string;
        }>(
          `SELECT
            COUNT(*)::text AS total,
            COUNT(*) FILTER (WHERE status = 'active')::text AS active,
            COUNT(*) FILTER (WHERE status = 'suspended')::text AS suspended,
            COUNT(*) FILTER (WHERE status = 'disabled')::text AS disabled,
            COUNT(*) FILTER (WHERE status = 'locked')::text AS locked
           FROM app.clients
           WHERE deleted_at IS NULL`
        ),
        appPool.query<{
          assigned_roots: string;
          assigned_subfolders: string;
          total_registered: string;
        }>(
          `SELECT
            (SELECT COUNT(DISTINCT a.folder_id)::text
             FROM app.client_folder_assignments a
             JOIN app.folder_registry f ON f.id = a.folder_id
             WHERE a.status = 'active' AND f.is_root = TRUE) AS assigned_roots,
            (SELECT COUNT(DISTINCT a.folder_id)::text
             FROM app.client_folder_assignments a
             JOIN app.folder_registry f ON f.id = a.folder_id
             WHERE a.status = 'active' AND f.is_root = FALSE) AS assigned_subfolders,
            (SELECT COUNT(*)::text FROM app.folder_registry WHERE exists_on_disk = TRUE) AS total_registered`
        ),
        appPool.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM audit.authentication_logs
           WHERE event_type IN ('login_failed', 'account_locked')
             AND event_time >= NOW() - INTERVAL '24 hours'`
        ),
        appPool.query<{
          id: string;
          event_time: Date;
          username: string;
          file_name: string;
          status: DownloadStatus;
          bytes_transferred: string;
          client_ip: string;
        }>(
          `SELECT id::text, event_time, username, file_name, status,
                  bytes_transferred::text, host(client_ip) AS client_ip
           FROM audit.download_logs
           ORDER BY event_time DESC
           LIMIT 10`
        ),
        appPool.query<{
          id: string;
          event_time: Date;
          event_type: string;
          username_attempted: string;
          role_name: string | null;
          source_ip: string;
        }>(
          `SELECT id::text, event_time, event_type, username_attempted, role_name, host(source_ip) AS source_ip
           FROM audit.authentication_logs
           ORDER BY event_time DESC
           LIMIT 10`
        ),
        appPool.query<{
          seq_no: string;
          event_time: Date;
          acting_username: string;
          action: string;
          affected_client_name: string | null;
          affected_resource: string;
          result: string;
        }>(
          `SELECT seq_no::text, event_time, acting_username, action, affected_client_name, affected_resource, result
           FROM audit.admin_audit_logs
           ORDER BY seq_no DESC
           LIMIT 10`
        ),
        appPool.query<{
          id: string;
          event_time: Date;
          severity: string;
          event_type: string;
          username: string | null;
          source_ip: string;
          target_resource: string | null;
        }>(
          `SELECT id::text, event_time, severity, event_type, username, host(source_ip) AS source_ip, target_resource
           FROM audit.security_events
           ORDER BY event_time DESC
           LIMIT 10`
        )
      ]);

      const c = clientCounts.rows[0]!;
      const f = folderCounts.rows[0]!;

      const summary: DashboardSummary = {
        clients: {
          total: Number(c.total),
          active: Number(c.active),
          suspended: Number(c.suspended),
          disabled: Number(c.disabled),
          locked: Number(c.locked)
        },
        folders: {
          assignedRoots: Number(f.assigned_roots),
          assignedSubfolders: Number(f.assigned_subfolders),
          totalRegistered: Number(f.total_registered),
          totalFiles: cachedRepoStats.totalFiles,
          totalStorageBytes: cachedRepoStats.totalStorageBytes
        },
        failedLogins24h: Number(failedLoginsRes.rows[0]?.cnt ?? 0),
        recentDownloads: recentDownloads.rows.map((r) => ({
          id: Number(r.id),
          eventTime: r.event_time.toISOString(),
          username: r.username,
          fileName: r.file_name,
          status: r.status,
          bytesTransferred: Number(r.bytes_transferred),
          clientIp: r.client_ip
        })),
        recentLogins: recentLogins.rows.map((r) => ({
          id: Number(r.id),
          eventTime: r.event_time.toISOString(),
          eventType: r.event_type,
          usernameAttempted: r.username_attempted,
          roleName: r.role_name,
          sourceIp: r.source_ip
        })),
        recentAdminActions: recentAdmin.rows.map((r) => ({
          seqNo: Number(r.seq_no),
          eventTime: r.event_time.toISOString(),
          actingUsername: r.acting_username,
          action: r.action,
          affectedClientName: r.affected_client_name,
          affectedResource: r.affected_resource,
          result: r.result
        })),
        recentSecurityEvents: recentSec.rows.map((r) => ({
          id: Number(r.id),
          eventTime: r.event_time.toISOString(),
          severity: r.severity,
          eventType: r.event_type,
          username: r.username,
          sourceIp: r.source_ip,
          targetResource: r.target_resource
        }))
      };

      return reply.code(200).send(summary);
    }
  );
}
