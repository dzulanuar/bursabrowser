import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuditQueryService, ExportLogType } from '../services/audit-query.service.js';
import type { AuditService } from '../services/audit.service.js';
import type { AuthorizationService } from '../services/authorization.service.js';
import { handleServiceError } from './admin-clients.routes.js';

const LogFilterQuerySchema = z.object({
  clientId: z.string().uuid().optional(),
  username: z.string().max(150).optional(),
  adminUsername: z.string().max(150).optional(),
  folder: z.string().max(255).optional(),
  fileName: z.string().max(255).optional(),
  status: z.string().max(50).optional(),
  eventType: z.string().max(60).optional(),
  activityType: z.string().max(60).optional(),
  action: z.string().max(60).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  ipAddress: z.string().max(64).optional(),
  startDate: z.string().datetime({ offset: true }).optional(),
  endDate: z.string().datetime({ offset: true }).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50)
});

const ExportQuerySchema = LogFilterQuerySchema.omit({ page: true, pageSize: true }).extend({
  type: z.enum([
    'authentication',
    'downloads',
    'file-activity',
    'security-events',
    'audit-trail'
  ])
});

export function registerAdminLogRoutes(
  app: FastifyInstance,
  auditQuery: AuditQueryService,
  auditService: AuditService,
  authz: AuthorizationService
): void {
  const adminBasePre = [
    authz.requireAuth,
    authz.requirePasswordUpdated,
    authz.requireRole(['super_admin', 'admin'])
  ];

  app.get(
    '/api/v1/admin/logs/authentication',
    { preHandler: [...adminBasePre, authz.requirePermission('logs.view')] },
    async (request, reply) => {
      const parsed = LogFilterQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid log filter parameters.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      const res = await auditQuery.queryAuthenticationLogs(
        parsed.data,
        request.authContext!.user
      );
      return reply.code(200).send(res);
    }
  );

  app.get(
    '/api/v1/admin/logs/downloads',
    { preHandler: [...adminBasePre, authz.requirePermission('logs.view')] },
    async (request, reply) => {
      const parsed = LogFilterQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid log filter parameters.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      const res = await auditQuery.queryDownloadLogs(parsed.data, request.authContext!.user);
      return reply.code(200).send(res);
    }
  );

  app.get(
    '/api/v1/admin/logs/file-activity',
    { preHandler: [...adminBasePre, authz.requirePermission('logs.view')] },
    async (request, reply) => {
      const parsed = LogFilterQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid log filter parameters.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      const res = await auditQuery.queryFileActivityLogs(
        parsed.data,
        request.authContext!.user
      );
      return reply.code(200).send(res);
    }
  );

  app.get(
    '/api/v1/admin/logs/security-events',
    { preHandler: [...adminBasePre, authz.requirePermission('audit.view')] },
    async (request, reply) => {
      const parsed = LogFilterQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid log filter parameters.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      const res = await auditQuery.querySecurityEvents(parsed.data);
      return reply.code(200).send(res);
    }
  );

  app.get(
    '/api/v1/admin/logs/audit-trail',
    { preHandler: [...adminBasePre, authz.requirePermission('audit.view')] },
    async (request, reply) => {
      const parsed = LogFilterQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid log filter parameters.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      const res = await auditQuery.queryAdminAuditLogs(parsed.data);
      return reply.code(200).send(res);
    }
  );

  app.get(
    '/api/v1/admin/logs/audit-trail/verify',
    {
      preHandler: [
        authz.requireAuth,
        authz.requirePasswordUpdated,
        authz.requireRole(['super_admin']),
        authz.requirePermission('audit.view')
      ]
    },
    async (_request, reply) => {
      const verification = await auditService.verifyHashChain();
      return reply.code(200).send(verification);
    }
  );

  app.get(
    '/api/v1/admin/logs/export',
    { preHandler: [...adminBasePre, authz.requirePermission('audit.export')] },
    async (request, reply) => {
      const parsed = ExportQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Valid export type and filters are required.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const { type, ...filters } = parsed.data;
        const { filename, csv } = await auditQuery.exportCsv(
          type as ExportLogType,
          filters,
          request.authContext!.user,
          request.requestMeta
        );
        return reply
          .code(200)
          .header('Content-Type', 'text/csv; charset=utf-8')
          .header('Content-Disposition', `attachment; filename="${filename}"`)
          .header('X-Content-Type-Options', 'nosniff')
          .send(csv);
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );
}
