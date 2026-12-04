import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RoleName } from '@bursabrowser/shared';
import type { AuthService, RequestMeta, SessionContext } from './auth.service.js';
import type { LoggingService } from './logging.service.js';

export const SESSION_COOKIE_NAME = 'bb_session';

declare module 'fastify' {
  interface FastifyRequest {
    authContext: SessionContext | null;
    requestMeta: RequestMeta;
  }
}

export class AuthorizationService {
  constructor(
    private readonly authService: AuthService,
    private readonly logging: LoggingService
  ) {}

  /**
   * Authenticates session cookie and enforces active session/user/client status.
   */
  requireAuth = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const rawToken = request.cookies[SESSION_COOKIE_NAME];
    if (!rawToken) {
      reply.code(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required.',
          requestId: request.requestMeta.requestId
        }
      });
      return;
    }

    const sessionCtx = await this.authService.validateSession(rawToken, request.requestMeta);
    if (!sessionCtx) {
      reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
      reply.code(401).send({
        error: {
          code: 'SESSION_INVALID',
          message: 'Session is invalid or expired.',
          requestId: request.requestMeta.requestId
        }
      });
      return;
    }

    request.authContext = sessionCtx;
  };

  /**
   * Validates X-CSRF-Token header against session secret hash on state-changing requests.
   */
  requireCsrf = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!request.authContext) {
      reply.code(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Authentication required.',
          requestId: request.requestMeta.requestId
        }
      });
      return;
    }

    const headerVal = request.headers['x-csrf-token'];
    const token = Array.isArray(headerVal) ? headerVal[0] : headerVal;
    if (!this.authService.verifyCsrfToken(token, request.authContext.csrfSecretHash)) {
      await this.logging.logSecurityEvent({
        severity: 'medium',
        eventType: 'csrf_validation_failed',
        userId: request.authContext.user.id,
        clientId: request.authContext.user.clientId,
        username: request.authContext.user.username,
        sourceIp: request.requestMeta.sourceIp,
        userAgent: request.requestMeta.userAgent,
        targetResource: request.url,
        requestId: request.requestMeta.requestId
      });

      reply.code(403).send({
        error: {
          code: 'CSRF_INVALID',
          message: 'Invalid or missing CSRF token.',
          requestId: request.requestMeta.requestId
        }
      });
    }
  };

  /**
   * Blocks portal/admin operations when forced password change is active.
   */
  requirePasswordUpdated = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (request.authContext?.user.mustChangePassword) {
      reply.code(403).send({
        error: {
          code: 'PASSWORD_CHANGE_REQUIRED',
          message: 'You must change your password before accessing this resource.',
          requestId: request.requestMeta.requestId
        }
      });
    }
  };

  /**
   * Enforces role membership and logs unauthorized cross-role probes as security events.
   */
  requireRole = (allowedRoles: RoleName[]) => {
    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const ctx = request.authContext;
      if (!ctx) {
        reply.code(401).send({
          error: {
            code: 'UNAUTHORIZED',
            message: 'Authentication required.',
            requestId: request.requestMeta.requestId
          }
        });
        return;
      }

      if (!allowedRoles.includes(ctx.user.role)) {
        await this.logging.logSecurityEvent({
          severity: 'high',
          eventType: 'unauthorized_role_access',
          userId: ctx.user.id,
          clientId: ctx.user.clientId,
          username: ctx.user.username,
          sourceIp: request.requestMeta.sourceIp,
          userAgent: request.requestMeta.userAgent,
          targetResource: request.url,
          requestId: request.requestMeta.requestId,
          details: { role: ctx.user.role, requiredRoles: allowedRoles }
        });

        reply.code(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'You do not have permission to perform this action.',
            requestId: request.requestMeta.requestId
          }
        });
      }
    };
  };

  /**
   * Enforces fine-grained permission code + optional admin capability check.
   */
  requirePermission = (permissionCode: string) => {
    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const ctx = request.authContext;
      if (!ctx) {
        reply.code(401).send({
          error: {
            code: 'UNAUTHORIZED',
            message: 'Authentication required.',
            requestId: request.requestMeta.requestId
          }
        });
        return;
      }

      if (ctx.user.role === 'super_admin') {
        return;
      }

      if (!ctx.permissions.has(permissionCode)) {
        await this.logging.logSecurityEvent({
          severity: 'high',
          eventType: 'unauthorized_permission_access',
          userId: ctx.user.id,
          clientId: ctx.user.clientId,
          username: ctx.user.username,
          sourceIp: request.requestMeta.sourceIp,
          userAgent: request.requestMeta.userAgent,
          targetResource: request.url,
          requestId: request.requestMeta.requestId,
          details: { requiredPermission: permissionCode }
        });

        reply.code(403).send({
          error: {
            code: 'FORBIDDEN',
            message: 'You do not have permission to perform this action.',
            requestId: request.requestMeta.requestId
          }
        });
        return;
      }

      // Enforce per-admin delegated capability overrides if explicitly disabled (false)
      if (ctx.user.role === 'admin') {
        const caps = ctx.user.adminCapabilities;
        const capViolation =
          (permissionCode === 'clients.manage' && caps.canManageClients === false) ||
          (permissionCode === 'folders.assign' && caps.canAssignFolders === false) ||
          (permissionCode === 'folders.toggle' && caps.canToggleFolderStatus === false) ||
          (permissionCode === 'audit.view' && caps.canViewAudit === false) ||
          (permissionCode === 'audit.export' && caps.canExportAudit === false);

        if (capViolation) {
          reply.code(403).send({
            error: {
              code: 'FORBIDDEN',
              message: 'This capability has been restricted for your administrator account.',
              requestId: request.requestMeta.requestId
            }
          });
        }
      }
    };
  };
}
