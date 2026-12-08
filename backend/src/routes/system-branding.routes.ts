import type { FastifyInstance } from 'fastify';
import type { SettingsService } from '../services/settings.service.js';

export function registerSystemBrandingRoutes(
  app: FastifyInstance,
  settingsService: SettingsService
): void {
  app.get('/api/v1/system/branding', async (_request, reply) => {
    const branding = await settingsService.getPublicBranding();
    reply.header('Cache-Control', 'no-store');
    return reply.code(200).send(branding);
  });

  app.get('/api/v1/system/image', async (request, reply) => {
    const img = await settingsService.getSystemImageBinary();
    if (!img) {
      reply.header('Cache-Control', 'no-store');
      return reply.code(404).send({
        error: {
          code: 'NOT_FOUND',
          message: 'No custom system image is configured.',
          requestId: request.requestMeta.requestId
        }
      });
    }

    const query = request.query as { v?: string } | undefined;
    reply.header('Content-Type', img.mimeType);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "sandbox; default-src 'none'");
    reply.header(
      'Cache-Control',
      query?.v ? 'public, max-age=31536000, immutable' : 'no-store'
    );
    return reply.code(200).send(img.buffer);
  });
}
