import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthorizationService } from '../services/authorization.service.js';
import type { DownloadService } from '../services/download.service.js';
import type { FileBrowserService } from '../services/file-browser.service.js';
import { handleServiceError } from './admin-clients.routes.js';

const BrowseQuerySchema = z.object({
  mountId: z.string().uuid(),
  path: z.string().default(''),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  sortBy: z.enum(['name', 'size', 'modifiedAt']).default('name'),
  sortDir: z.enum(['asc', 'desc']).default('asc')
});

const SearchQuerySchema = z.object({
  q: z.string().min(1).max(200),
  mountId: z.string().uuid().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50)
});

const FileDetailsQuerySchema = z.object({
  mountId: z.string().uuid(),
  path: z.string().min(1)
});

const InitiateDownloadSchema = z.object({
  mountId: z.string().uuid(),
  path: z.string().min(1)
});

const BatchDownloadSchema = z.object({
  items: z
    .array(
      z.object({
        mountId: z.string().uuid(),
        path: z.string().max(1000),
        kind: z.enum(['file', 'folder'])
      })
    )
    .min(1)
    .max(500),
  format: z.enum(['zip', 'individual']).default('zip'),
  archiveName: z.string().max(200).optional()
});

const DownloadParamSchema = z.object({
  downloadSessionId: z.string().uuid()
});

const HistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25)
});

export function registerPortalRoutes(
  app: FastifyInstance,
  fileBrowser: FileBrowserService,
  downloadService: DownloadService,
  authz: AuthorizationService
): void {
  const clientPre = [
    authz.requireAuth,
    authz.requirePasswordUpdated,
    authz.requireRole(['client']),
    authz.requirePermission('files.browse')
  ];

  app.get('/api/v1/portal/dashboard', { preHandler: clientPre }, async (request, reply) => {
    try {
      const data = await fileBrowser.getDashboard(request.authContext!);
      return reply.code(200).send(data);
    } catch (err) {
      return handleServiceError(err, reply, request.requestMeta.requestId);
    }
  });

  app.get('/api/v1/portal/tree', { preHandler: clientPre }, async (request, reply) => {
    try {
      const tree = await fileBrowser.getAuthorizedTree(request.authContext!);
      return reply.code(200).send({ tree });
    } catch (err) {
      return handleServiceError(err, reply, request.requestMeta.requestId);
    }
  });

  app.get('/api/v1/portal/browse', { preHandler: clientPre }, async (request, reply) => {
    const parsed = BrowseQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid browse parameters.',
          requestId: request.requestMeta.requestId
        }
      });
    }
    try {
      const res = await fileBrowser.browse(
        request.authContext!,
        parsed.data,
        request.requestMeta
      );
      return reply.code(200).send(res);
    } catch (err) {
      return handleServiceError(err, reply, request.requestMeta.requestId);
    }
  });

  app.get('/api/v1/portal/search', { preHandler: clientPre }, async (request, reply) => {
    const parsed = SearchQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Search query is required.',
          requestId: request.requestMeta.requestId
        }
      });
    }
    try {
      const res = await fileBrowser.search(
        request.authContext!,
        {
          query: parsed.data.q,
          mountId: parsed.data.mountId,
          page: parsed.data.page,
          pageSize: parsed.data.pageSize
        },
        request.requestMeta
      );
      return reply.code(200).send(res);
    } catch (err) {
      return handleServiceError(err, reply, request.requestMeta.requestId);
    }
  });

  app.get('/api/v1/portal/files/details', { preHandler: clientPre }, async (request, reply) => {
    const parsed = FileDetailsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Valid mountId and path are required.',
          requestId: request.requestMeta.requestId
        }
      });
    }
    try {
      const file = await fileBrowser.getFileDetails(
        request.authContext!,
        parsed.data.mountId,
        parsed.data.path,
        request.requestMeta
      );
      return reply.code(200).send({ file });
    } catch (err) {
      return handleServiceError(err, reply, request.requestMeta.requestId);
    }
  });

  app.post(
    '/api/v1/portal/downloads/initiate',
    {
      preHandler: [
        ...clientPre,
        authz.requirePermission('files.download'),
        authz.requireCsrf
      ]
    },
    async (request, reply) => {
      const parsed = InitiateDownloadSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Valid mountId and path are required.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const result = await downloadService.initiateDownload(
          request.authContext!,
          parsed.data.mountId,
          parsed.data.path,
          request.requestMeta
        );
        return reply.code(201).send(result);
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.post(
    '/api/v1/portal/downloads/batch',
    {
      preHandler: [
        ...clientPre,
        authz.requirePermission('files.download'),
        authz.requireCsrf
      ]
    },
    async (request, reply) => {
      const parsed = BatchDownloadSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Select at least one valid file or folder.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      try {
        const result = await downloadService.initiateBatchDownload(
          request.authContext!,
          parsed.data,
          request.requestMeta
        );
        return reply.code(201).send(result);
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.get(
    '/api/v1/portal/downloads/:downloadSessionId/stream',
    {
      preHandler: [...clientPre, authz.requirePermission('files.download')]
    },
    async (request, reply) => {
      const params = DownloadParamSchema.safeParse(request.params);
      if (!params.success) {
        return reply.code(400).send({
          error: {
            code: 'INVALID_ID',
            message: 'Invalid download session ID.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      const rangeRaw = request.headers.range;
      const rangeHeader = Array.isArray(rangeRaw) ? rangeRaw[0] : rangeRaw;
      try {
        await downloadService.streamDownload(
          request.authContext!,
          params.data.downloadSessionId,
          rangeHeader,
          request.requestMeta,
          reply
        );
        return reply;
      } catch (err) {
        return handleServiceError(err, reply, request.requestMeta.requestId);
      }
    }
  );

  app.get(
    '/api/v1/portal/downloads/history',
    { preHandler: clientPre },
    async (request, reply) => {
      const parsed = HistoryQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid pagination parameters.',
            requestId: request.requestMeta.requestId
          }
        });
      }
      const history = await downloadService.getClientDownloadHistory(
        request.authContext!.user.clientId!,
        parsed.data.page,
        parsed.data.pageSize
      );
      return reply.code(200).send(history);
    }
  );
}
