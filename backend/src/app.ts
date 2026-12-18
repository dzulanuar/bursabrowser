import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { AppConfig } from './config/env.js';
import { createDbPools, type DbPools } from './db/pools.js';
import { LoggingService } from './services/logging.service.js';
import { AuditService } from './services/audit.service.js';
import { AuthService } from './services/auth.service.js';
import { AuthorizationService } from './services/authorization.service.js';
import { ClientManagementService } from './services/client-management.service.js';
import { AdminManagementService } from './services/admin-management.service.js';
import { FilesystemService } from './services/filesystem.service.js';
import { PermissionEvaluationService } from './services/permission-evaluation.service.js';
import { FolderManagementService } from './services/folder-management.service.js';
import { FileBrowserService } from './services/file-browser.service.js';
import { DownloadService } from './services/download.service.js';
import { AuditQueryService } from './services/audit-query.service.js';
import { SettingsService } from './services/settings.service.js';
import { registerHealthRoutes } from './routes/health.routes.js';
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerAdminClientRoutes } from './routes/admin-clients.routes.js';
import { registerAdminUserRoutes } from './routes/admin-users.routes.js';
import { registerAdminDashboardRoutes } from './routes/admin-dashboard.routes.js';
import { registerAdminFolderRoutes } from './routes/admin-folders.routes.js';
import { registerPortalRoutes } from './routes/portal.routes.js';
import { registerAdminLogRoutes } from './routes/admin-logs.routes.js';
import { registerAdminSettingsRoutes } from './routes/admin-settings.routes.js';
import { registerSystemBrandingRoutes } from './routes/system-branding.routes.js';

export interface AppServices {
  pools: DbPools;
  logging: LoggingService;
  audit: AuditService;
  auth: AuthService;
  authz: AuthorizationService;
  clientManagement: ClientManagementService;
  adminManagement: AdminManagementService;
  filesystem: FilesystemService;
  permissionEval: PermissionEvaluationService;
  folderManagement: FolderManagementService;
  fileBrowser: FileBrowserService;
  downloadService: DownloadService;
  auditQuery: AuditQueryService;
  settingsService: SettingsService;
}

export interface BuiltApp {
  app: FastifyInstance;
  services: AppServices;
}

export function normalizeClientIp(rawIp: string | undefined): string {
  const trimmed = (rawIp ?? '').trim();
  if (!trimmed) return '127.0.0.1';

  let candidate = trimmed;
  // Strip bracketed IPv6 + optional :port (e.g. "[::1]:58872" -> "::1")
  const bracketedMatch = /^\[([^\]]+)\](?::\d+)?$/.exec(candidate);
  if (bracketedMatch?.[1]) {
    candidate = bracketedMatch[1];
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(candidate)) {
    // Strip IPv4 :port (e.g. "127.0.0.1:58872" -> "127.0.0.1")
    candidate = candidate.slice(0, candidate.lastIndexOf(':'));
  }

  // Strip IPv6 zone identifier if present (e.g. "fe80::1%12" -> "fe80::1")
  const zoneIdx = candidate.indexOf('%');
  if (zoneIdx !== -1 && candidate.includes(':')) {
    candidate = candidate.slice(0, zoneIdx);
  }

  return net.isIP(candidate) ? candidate : '127.0.0.1';
}

export async function buildApp(
  cfg: AppConfig,
  options: { databaseOverride?: string; enableLogger?: boolean } = {}
): Promise<BuiltApp> {
  const pools = createDbPools(cfg, options.databaseOverride);
  const logging = new LoggingService(pools.appPool);
  const audit = new AuditService(pools.auditPool);
  const auth = new AuthService(pools.appPool, logging, cfg);
  const authz = new AuthorizationService(auth, logging);
  const filesystem = new FilesystemService(cfg, pools.appPool);
  await filesystem.refreshRepoRoot();
  const permissionEval = new PermissionEvaluationService(pools.appPool);
  const folderManagement = new FolderManagementService(
    pools.appPool,
    filesystem,
    permissionEval,
    audit
  );
  const fileBrowser = new FileBrowserService(
    pools.appPool,
    filesystem,
    permissionEval,
    logging,
    cfg
  );
  const downloadService = new DownloadService(
    pools.appPool,
    fileBrowser,
    filesystem,
    permissionEval,
    logging,
    cfg
  );
  const auditQuery = new AuditQueryService(pools.appPool, pools.auditPool, audit);
  const settingsService = new SettingsService(pools.appPool, audit, async (nextOverride) => {
    filesystem.setRepoRootOverride(nextOverride);
    await folderManagement.onRepoRootChanged();
  });
  const clientManagement = new ClientManagementService(
    pools.appPool,
    auth,
    audit,
    logging,
    cfg,
    (clientId) => permissionEval.invalidateClient(clientId)
  );
  const adminManagement = new AdminManagementService(pools.appPool, auth, audit, cfg);

  const app = Fastify({
    trustProxy: cfg.TRUST_PROXY,
    logger:
      options.enableLogger === false
        ? false
        : {
            redact: [
              'req.headers.cookie',
              'req.headers["x-csrf-token"]',
              'req.body.password',
              'req.body.currentPassword',
              'req.body.newPassword'
            ]
          },
    genReqId: () => crypto.randomUUID()
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"]
      }
    },
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts: cfg.COOKIE_SECURE ? { maxAge: 31536000, includeSubDomains: true } : false
  });
  await app.register(rateLimit, {
    global: false
  });

  app.decorateRequest('authContext', null);
  app.decorateRequest('requestMeta', null as never);

  app.addHook('onRequest', async (request, reply) => {
    const requestId = String(request.id);
    reply.header('X-Request-Id', requestId);
    request.requestMeta = {
      sourceIp: normalizeClientIp(request.ip),
      userAgent: String(request.headers['user-agent'] ?? 'unknown'),
      requestId
    };
  });

  registerHealthRoutes(app, pools, filesystem);
  registerAuthRoutes(app, auth, authz, cfg);
  registerAdminDashboardRoutes(app, pools.appPool, filesystem, authz);
  registerAdminClientRoutes(app, clientManagement, authz);
  registerAdminUserRoutes(app, adminManagement, authz);
  registerAdminFolderRoutes(app, folderManagement, authz);
  registerPortalRoutes(app, fileBrowser, downloadService, authz);
  registerAdminLogRoutes(app, auditQuery, audit, authz);
  registerAdminSettingsRoutes(app, settingsService, authz, cfg, filesystem);
  registerSystemBrandingRoutes(app, settingsService);

  // Baseline Admin-accessible summary endpoint
  app.get(
    '/api/v1/admin/system/ping',
    {
      preHandler: [
        authz.requireAuth,
        authz.requirePasswordUpdated,
        authz.requireRole(['super_admin', 'admin']),
        authz.requirePermission('logs.view')
      ]
    },
    async (request, reply) => {
      return reply.code(200).send({
        ok: true,
        role: request.authContext!.user.role,
        requestId: request.requestMeta.requestId
      });
    }
  );

  // Serve compiled React SPA in production/staging when frontend/dist exists
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const frontendDistDir = path.resolve(__dirname, '../../frontend/dist');
  if (fs.existsSync(path.join(frontendDistDir, 'index.html'))) {
    const MIME_TYPES: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.json': 'application/json; charset=utf-8'
    };
    app.setNotFoundHandler(async (request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({
          error: {
            code: 'ENDPOINT_NOT_FOUND',
            message: 'The requested API endpoint does not exist.',
            requestId: request.requestMeta?.requestId ?? String(request.id)
          }
        });
      }
      const reqPath = request.url.split('?')[0] ?? '/';
      const rel = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
      const candidate = path.resolve(frontendDistDir, rel);
      const isInsideDist =
        process.platform === 'win32'
          ? candidate.toLowerCase().startsWith(frontendDistDir.toLowerCase() + path.sep) ||
            candidate.toLowerCase() === frontendDistDir.toLowerCase()
          : candidate.startsWith(frontendDistDir + path.sep) || candidate === frontendDistDir;
      const targetFile =
        isInsideDist && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
          ? candidate
          : path.join(frontendDistDir, 'index.html');
      const ext = path.extname(targetFile).toLowerCase();
      reply.header('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
      return reply.send(await fsp.readFile(targetFile));
    });
  }

  app.setErrorHandler((err, request, reply) => {
    request.log.error({ err, requestId: request.requestMeta?.requestId }, 'Unhandled request error');
    if (reply.sent) return;
    const statusCode =
      typeof (err as { statusCode?: number }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    reply.code(statusCode).send({
      error: {
        code: statusCode === 429 ? 'RATE_LIMIT_EXCEEDED' : 'INTERNAL_ERROR',
        message:
          statusCode === 429
            ? 'Too many requests. Please try again later.'
            : 'An unexpected error occurred.',
        requestId: request.requestMeta?.requestId ?? String(request.id)
      }
    });
  });

  app.addHook('onClose', async () => {
    await pools.close();
  });

  return {
    app,
    services: {
      pools,
      logging,
      audit,
      auth,
      authz,
      clientManagement,
      adminManagement,
      filesystem,
      permissionEval,
      folderManagement,
      fileBrowser,
      downloadService,
      auditQuery,
      settingsService
    }
  };
}
