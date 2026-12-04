import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthorizationService } from '../services/authorization.service.js';
import type { SettingsService } from '../services/settings.service.js';
import { handleServiceError } from './admin-clients.routes.js';

const UpdateSettingsBodySchema = z.object({
  settings: z.record(z.unknown())
});

export function registerAdminSettingsRoutes(
  app: FastifyInstance,
  settingsService: SettingsService,
  authz: AuthorizationService
): void {
  const superAdminPre = [
    authz.requireAuth,
    authz.requirePasswordUpdated,
    authz.requireRole(['super_admin']),
    authz.requirePermission('settings.manage')
  ];

  app.get('/api/v1/admin/settings', { preHandler: superAdminPre }, async (_request, reply) => {
    const settings = await settingsService.listSettings();
    return reply.code(200).send({ settings });
  });

  app.put(
    '/api/v1/admin/settings',
    { preHandler: [...superAdminPre, authz.requireCsrf] },
    async (request, reply) => {
      const parsed = UpdateSettingsBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid settings update payload.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const settings = await settingsService.updateSettings(
          parsed.data.settings,
          request.authContext!.user,
          request.requestMeta
        );
        return reply.code(200).send({ settings });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );
}
