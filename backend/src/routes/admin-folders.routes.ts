import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthorizationService } from '../services/authorization.service.js';
import type { FolderManagementService } from '../services/folder-management.service.js';
import { handleServiceError } from './admin-clients.routes.js';

const ClientParamSchema = z.object({ clientId: z.string().uuid() });
const FolderParamSchema = z.object({ folderId: z.string().uuid() });

const PermissionMutationSchema = z.object({
  assignmentsToAdd: z
    .array(
      z.object({
        folderId: z.string().uuid(),
        scope: z.enum(['root_recursive', 'subfolder_recursive', 'folder_only']),
        virtualMountName: z.string().min(1).max(255).optional()
      })
    )
    .optional(),
  assignmentsToRevoke: z.array(z.string().uuid()).optional(),
  rulesToSet: z
    .array(
      z.object({
        folderId: z.string().uuid(),
        effect: z.enum(['explicit_deny', 'hidden', 'disabled', 'revoked']),
        reason: z.string().max(500).nullable().optional()
      })
    )
    .optional(),
  rulesToClear: z
    .array(
      z.object({
        folderId: z.string().uuid(),
        effect: z.enum(['explicit_deny', 'hidden', 'disabled', 'revoked']).optional()
      })
    )
    .optional()
});

const GlobalStatusSchema = z.object({
  globalStatus: z.enum(['active', 'hidden', 'disabled'])
});

export function registerAdminFolderRoutes(
  app: FastifyInstance,
  folderService: FolderManagementService,
  authz: AuthorizationService
): void {
  const adminBasePre = [
    authz.requireAuth,
    authz.requirePasswordUpdated,
    authz.requireRole(['super_admin', 'admin'])
  ];

  app.get(
    '/api/v1/admin/repository/tree',
    { preHandler: [...adminBasePre, authz.requirePermission('repository.browse')] },
    async (_request, reply) => {
      try {
        const folders = await folderService.getAdminRepositoryTree(true);
        return reply.code(200).send({ folders });
      } catch (err) {
        return handleServiceError(err, reply, _request.requestMeta.requestId);
      }
    }
  );

  app.post(
    '/api/v1/admin/repository/scan',
    {
      preHandler: [
        ...adminBasePre,
        authz.requirePermission('repository.browse'),
        authz.requireCsrf
      ]
    },
    async (request, reply) => {
      try {
        const result = await folderService.syncRepositoryRegistry();
        return reply.code(200).send(result);
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.get(
    '/api/v1/admin/repository/browse',
    { preHandler: [...adminBasePre, authz.requirePermission('repository.browse')] },
    async (request, reply) => {
      const q = (request.query as { path?: string }).path ?? '';
      try {
        const result = await folderService.adminBrowseDirectory(q);
        return reply.code(200).send(result);
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.get(
    '/api/v1/admin/clients/:clientId/folder-tree',
    { preHandler: [...adminBasePre, authz.requirePermission('folders.assign')] },
    async (request, reply) => {
      const params = ClientParamSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({
          error: {
            code: 'INVALID_ID',
            message: 'Invalid client ID.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const tree = await folderService.getClientFolderTree(
          params.data.clientId,
          request.authContext!.user
        );
        return reply.code(200).send({ tree });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.post(
    '/api/v1/admin/clients/:clientId/permissions/preview',
    {
      preHandler: [
        ...adminBasePre,
        authz.requirePermission('folders.assign'),
        authz.requireCsrf
      ]
    },
    async (request, reply) => {
      const params = ClientParamSchema.safeParse(request.params);
      const parsed = PermissionMutationSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid permission preview payload.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const preview = await folderService.previewClientPermissions(
          params.data.clientId,
          parsed.data,
          request.authContext!.user
        );
        return reply.code(200).send(preview);
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.put(
    '/api/v1/admin/clients/:clientId/permissions',
    {
      preHandler: [
        ...adminBasePre,
        authz.requirePermission('folders.assign'),
        authz.requireCsrf
      ]
    },
    async (request, reply) => {
      const params = ClientParamSchema.safeParse(request.params);
      const parsed = PermissionMutationSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid permission update payload.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const tree = await folderService.applyClientPermissions(
          params.data.clientId,
          parsed.data,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send({ tree });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.patch(
    '/api/v1/admin/folders/:folderId/global-status',
    {
      preHandler: [
        ...adminBasePre,
        authz.requirePermission('folders.toggle'),
        authz.requireCsrf
      ]
    },
    async (request, reply) => {
      const params = FolderParamSchema.safeParse(request.params);
      const parsed = GlobalStatusSchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid folder global status payload.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const folder = await folderService.setGlobalFolderStatus(
          params.data.folderId,
          parsed.data.globalStatus,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send({ folder });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );
}
