import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import type { AuthorizationService } from '../services/authorization.service.js';
import type { FilesystemService } from '../services/filesystem.service.js';
import type { SettingsService } from '../services/settings.service.js';
import { handleServiceError } from './admin-clients.routes.js';

const UpdateSettingsBodySchema = z.object({
  settings: z.record(z.unknown())
});

export function registerAdminSettingsRoutes(
  app: FastifyInstance,
  settingsService: SettingsService,
  authz: AuthorizationService,
  cfg: AppConfig,
  filesystem: FilesystemService
): void {
  const superAdminPre = [
    authz.requireAuth,
    authz.requirePasswordUpdated,
    authz.requireRole(['super_admin']),
    authz.requirePermission('settings.manage')
  ];

  const getRuntimeInfo = async () => {
    const addr = app.server.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : null;
    return {
      host: cfg.HOST,
      configuredPort: cfg.PORT,
      activePort,
      envRepoRoot: cfg.REPO_ROOT,
      effectiveRepoRoot: await filesystem.getEffectiveRepoRoot()
    };
  };

  app.get('/api/v1/admin/settings', { preHandler: superAdminPre }, async (_request, reply) => {
    const [settings, runtime] = await Promise.all([
      settingsService.listSettings(),
      getRuntimeInfo()
    ]);
    return reply.code(200).send({ settings, runtime });
  });

  app.get(
    '/api/v1/admin/settings/directories',
    { preHandler: superAdminPre },
    async (request, reply) => {
      const q = (request.query as { path?: string } | undefined)?.path;
      try {
        const result = await settingsService.browseServerDirectories(q);
        return reply.code(200).send(result);
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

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
        const runtime = await getRuntimeInfo();
        return reply.code(200).send({ settings, runtime });
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );
}
