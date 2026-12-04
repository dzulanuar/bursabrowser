import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config/env.js';
import type { DbPools } from '../db/pools.js';

export function registerHealthRoutes(
  app: FastifyInstance,
  pools: DbPools,
  cfg: AppConfig
): void {
  app.get('/api/v1/health', async (_request, reply) => {
    let dbHealthy = false;
    let repoReadable = false;

    try {
      await pools.appPool.query('SELECT 1');
      dbHealthy = true;
    } catch {
      dbHealthy = false;
    }

    try {
      await fs.access(cfg.REPO_ROOT, fs.constants.R_OK);
      repoReadable = true;
    } catch {
      repoReadable = false;
    }

    // In production, if DB is down return 503; repo accessibility is reported cleanly without leaking paths
    const status = dbHealthy ? (repoReadable ? 'healthy' : 'degraded') : 'unhealthy';
    const httpCode = dbHealthy ? 200 : 503;

    reply.code(httpCode).send({
      status,
      checks: {
        database: dbHealthy ? 'up' : 'down',
        repository: repoReadable ? 'readable' : 'unavailable'
      },
      timestamp: new Date().toISOString()
    });
  });
}
