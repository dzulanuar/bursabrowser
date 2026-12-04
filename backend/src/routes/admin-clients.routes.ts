import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { AuthError } from '../services/auth.service.js';
import { DomainError } from '../services/errors.js';
import type { AuthorizationService } from '../services/authorization.service.js';
import type { ClientManagementService } from '../services/client-management.service.js';

const UuidParamSchema = z.object({ clientId: z.string().uuid() });

const ListQuerySchema = z.object({
  search: z.string().optional(),
  status: z.enum(['active', 'suspended', 'disabled', 'locked']).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20)
});

const CreateClientBodySchema = z.object({
  clientCode: z.string().min(2).max(50).optional(),
  companyName: z.string().min(1).max(200),
  contactPerson: z.string().min(1).max(150),
  email: z.string().email().max(255),
  username: z.string().min(3).max(100).regex(/^[a-zA-Z0-9._-]+$/),
  password: z.string().min(1).max(256),
  mustChangePassword: z.boolean().optional(),
  remarks: z.string().max(2000).nullable().optional()
});

const UpdateClientBodySchema = z.object({
  companyName: z.string().min(1).max(200).optional(),
  contactPerson: z.string().min(1).max(150).optional(),
  email: z.string().email().max(255).optional(),
  remarks: z.string().max(2000).nullable().optional()
});

const StatusBodySchema = z.object({
  status: z.enum(['active', 'suspended', 'disabled', 'locked']),
  reason: z.string().max(500).optional()
});

const ResetPasswordBodySchema = z.object({
  newPassword: z.string().min(1).max(256),
  mustChangePassword: z.boolean().default(true),
  revokeSessions: z.boolean().default(true)
});

export function handleServiceError(
  err: unknown,
  reply: FastifyReply,
  requestId: string
): FastifyReply {
  if (err instanceof DomainError || err instanceof AuthError) {
    return reply.code(err.statusCode).send({
      error: { code: err.code, message: err.message, requestId }
    });
  }
  throw err;
}

export function registerAdminClientRoutes(
  app: FastifyInstance,
  clientService: ClientManagementService,
  authz: AuthorizationService
): void {
  const adminManagePre = [
    authz.requireAuth,
    authz.requirePasswordUpdated,
    authz.requireRole(['super_admin', 'admin']),
    authz.requirePermission('clients.manage')
  ];

  const adminMutatePre = [...adminManagePre, authz.requireCsrf];

  app.get('/api/v1/admin/clients', { preHandler: adminManagePre }, async (request, reply) => {
    const parsed = ListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid query parameters.',
          requestId: request.requestMeta.requestId
        }
      });
    }
    const result = await clientService.listClients(parsed.data, request.authContext!.user);
    return reply.code(200).send(result);
  });

  app.post('/api/v1/admin/clients', { preHandler: adminMutatePre }, async (request, reply) => {
    const parsed = CreateClientBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid client creation payload.',
          requestId: request.requestMeta.requestId
        }
      });
    }

    try {
      const client = await clientService.createClient(
        parsed.data,
        request.authContext!.user,
        request.requestMeta
      );
      return reply.code(201).send({ client });
    } catch (err) {
      return handleServiceError(err, reply, request.requestMeta.requestId);
    }
  });

  app.get(
    '/api/v1/admin/clients/:clientId',
    { preHandler: adminManagePre },
    async (request, reply) => {
      const params = UuidParamSchema.safeParse(request.params);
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
        const client = await clientService.getClientById(
          params.data.clientId,
          request.authContext!.user
        );
        return reply.code(200).send({ client });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.patch(
    '/api/v1/admin/clients/:clientId',
    { preHandler: adminMutatePre },
    async (request, reply) => {
      const params = UuidParamSchema.safeParse(request.params);
      const parsed = UpdateClientBodySchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid client update payload.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const client = await clientService.updateClient(
          params.data.clientId,
          parsed.data,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send({ client });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.post(
    '/api/v1/admin/clients/:clientId/status',
    { preHandler: adminMutatePre },
    async (request, reply) => {
      const params = UuidParamSchema.safeParse(request.params);
      const parsed = StatusBodySchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid status update payload.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const result = await clientService.setClientStatus(
          params.data.clientId,
          parsed.data.status,
          parsed.data.reason,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send(result);
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.post(
    '/api/v1/admin/clients/:clientId/reset-password',
    { preHandler: adminMutatePre },
    async (request, reply) => {
      const params = UuidParamSchema.safeParse(request.params);
      const parsed = ResetPasswordBodySchema.safeParse(request.body);
      if (!params.success || !parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid password reset payload.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const result = await clientService.resetClientPassword(
          params.data.clientId,
          parsed.data.newPassword,
          parsed.data.mustChangePassword,
          parsed.data.revokeSessions,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send({ ok: true, ...result });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.post(
    '/api/v1/admin/clients/:clientId/revoke-sessions',
    { preHandler: adminMutatePre },
    async (request, reply) => {
      const params = UuidParamSchema.safeParse(request.params);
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
        const result = await clientService.revokeSessions(
          params.data.clientId,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send({ ok: true, ...result });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.delete(
    '/api/v1/admin/clients/:clientId',
    {
      preHandler: [
        authz.requireAuth,
        authz.requirePasswordUpdated,
        authz.requireRole(['super_admin', 'admin']),
        authz.requirePermission('clients.delete'),
        authz.requireCsrf
      ]
    },
    async (request, reply) => {
      const params = UuidParamSchema.safeParse(request.params);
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
        await clientService.softDeleteClient(
          params.data.clientId,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send({ ok: true });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.get(
    '/api/v1/admin/clients/:clientId/activity',
    { preHandler: adminManagePre },
    async (request, reply) => {
      const params = UuidParamSchema.safeParse(request.params);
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
        const activity = await clientService.getClientActivity(
          params.data.clientId,
          request.authContext!.user
        );
        return reply.code(200).send(activity);
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );
}
