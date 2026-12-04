import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthorizationService } from '../services/authorization.service.js';
import type { AdminManagementService } from '../services/admin-management.service.js';
import { handleServiceError } from './admin-clients.routes.js';

const UserParamSchema = z.object({ userId: z.string().uuid() });

const CapabilitiesSchema = z
  .object({
    canManageClients: z.boolean().optional(),
    canAssignFolders: z.boolean().optional(),
    canToggleFolderStatus: z.boolean().optional(),
    canViewAudit: z.boolean().optional(),
    canExportAudit: z.boolean().optional(),
    canViewSecurityEvents: z.boolean().optional(),
    scopedClientIds: z.array(z.string().uuid()).nullable().optional()
  })
  .optional();

const CreateAdminSchema = z.object({
  username: z.string().min(3).max(100).regex(/^[a-zA-Z0-9._-]+$/),
  email: z.string().email().max(255),
  fullName: z.string().min(1).max(150),
  password: z.string().min(1).max(256),
  role: z.enum(['super_admin', 'admin']).default('admin'),
  mustChangePassword: z.boolean().optional(),
  adminCapabilities: CapabilitiesSchema
});

const UpdateAdminSchema = z.object({
  fullName: z.string().min(1).max(150).optional(),
  email: z.string().email().max(255).optional(),
  role: z.enum(['super_admin', 'admin']).optional(),
  status: z.enum(['active', 'suspended', 'disabled', 'locked']).optional(),
  mustChangePassword: z.boolean().optional(),
  adminCapabilities: CapabilitiesSchema
});

export function registerAdminUserRoutes(
  app: FastifyInstance,
  adminService: AdminManagementService,
  authz: AuthorizationService
): void {
  const superAdminPre = [
    authz.requireAuth,
    authz.requirePasswordUpdated,
    authz.requireRole(['super_admin']),
    authz.requirePermission('admins.manage')
  ];

  const superAdminMutatePre = [...superAdminPre, authz.requireCsrf];

  app.get('/api/v1/admin/administrators', { preHandler: superAdminPre }, async (_req, reply) => {
    const administrators = await adminService.listAdministrators();
    return reply.code(200).send({ administrators });
  });

  app.post(
    '/api/v1/admin/administrators',
    { preHandler: superAdminMutatePre },
    async (request, reply) => {
      const parsed = CreateAdminSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid administrator creation payload.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const administrator = await adminService.createAdministrator(
          parsed.data,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(201).send({ administrator });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.patch(
    '/api/v1/admin/administrators/:userId',
    { preHandler: superAdminMutatePre },
    async (request, reply) => {
      const params = UserParamSchema.safeParse(request.params);
      const parsed = UpdateAdminSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid administrator update payload.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const administrator = await adminService.updateAdministrator(
          params.data.userId,
          parsed.data,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send({ administrator });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.post(
    '/api/v1/admin/administrators/:userId/revoke-sessions',
    { preHandler: superAdminMutatePre },
    async (request, reply) => {
      const params = UserParamSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({
          error: {
            code: 'INVALID_ID',
            message: 'Invalid user ID.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const result = await adminService.revokeAdminSessions(
          params.data.userId,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send({ ok: true, ...result });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );
}
