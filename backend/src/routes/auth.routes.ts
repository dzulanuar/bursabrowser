import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config/env.js';
import { AuthError, type AuthService } from '../services/auth.service.js';
import {
  SESSION_COOKIE_NAME,
  type AuthorizationService
} from '../services/authorization.service.js';

const LoginBodySchema = z.object({
  identifier: z.string().min(1).max(150),
  password: z.string().min(1).max(256)
});

const ChangePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(1).max(256)
});

export function registerAuthRoutes(
  app: FastifyInstance,
  authService: AuthService,
  authz: AuthorizationService,
  cfg: AppConfig
): void {
  app.post(
    '/api/v1/auth/login',
    {
      config: {
        rateLimit: {
          max: 15,
          timeWindow: '1 minute'
        }
      }
    },
    async (request, reply) => {
      const parsed = LoginBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Username/email and password are required.',
            requestId: request.requestMeta.requestId
          }
        });
      }

      try {
        const result = await authService.login(
          parsed.data.identifier,
          parsed.data.password,
          request.requestMeta
        );

        reply.setCookie(SESSION_COOKIE_NAME, result.sessionToken, {
          path: '/',
          httpOnly: true,
          secure: cfg.COOKIE_SECURE,
          sameSite: 'lax',
          expires: result.expiresAt
        });

        return reply.code(200).send({
          user: result.user,
          csrfToken: result.csrfToken,
          expiresAt: result.expiresAt.toISOString()
        });
      } catch (err) {
        if (err instanceof AuthError) {
          return reply.code(err.statusCode).send({
            error: {
              code: err.code,
              message: err.message,
              requestId: request.requestMeta.requestId
            }
          });
        }
        throw err;
      }
    }
  );

  app.get(
    '/api/v1/auth/me',
    {
      preHandler: [authz.requireAuth]
    },
    async (request, reply) => {
      const ctx = request.authContext!;
      return reply.code(200).send({
        user: ctx.user,
        permissions: Array.from(ctx.permissions).sort()
      });
    }
  );

  app.post(
    '/api/v1/auth/logout',
    {
      preHandler: [authz.requireAuth, authz.requireCsrf]
    },
    async (request, reply) => {
      await authService.logout(request.authContext!, request.requestMeta);
      reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
      return reply.code(200).send({ ok: true });
    }
  );

  app.post(
    '/api/v1/auth/change-password',
    {
      preHandler: [authz.requireAuth, authz.requireCsrf]
    },
    async (request, reply) => {
      const parsed = ChangePasswordBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Current password and new password are required.',
            requestId: request.requestMeta.requestId
          }
        });
      }

      try {
        const res = await authService.changePassword(
          request.authContext!,
          parsed.data.currentPassword,
          parsed.data.newPassword,
          request.requestMeta
        );
        return reply.code(200).send({
          ok: true,
          csrfToken: res.csrfToken
        });
      } catch (err) {
        if (err instanceof AuthError) {
          return reply.code(err.statusCode).send({
            error: {
              code: err.code,
              message: err.message,
              requestId: request.requestMeta.requestId
            }
          });
        }
        throw err;
      }
    }
  );
}
