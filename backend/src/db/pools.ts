import { Pool, type PoolConfig } from 'pg';
import type { AppConfig } from '../config/env.js';

export interface DbPools {
  /** Operational read/write pool (bursa_app): RW on app.*, SELECT/INSERT only on audit.* */
  appPool: Pool;
  /** Dedicated audit-writer pool (bursa_audit_writer): SELECT/INSERT on audit.admin_audit_logs */
  auditPool: Pool;
  close(): Promise<void>;
}

function buildPoolConfig(
  cfg: AppConfig,
  user: string,
  password: string,
  databaseOverride?: string
): PoolConfig {
  return {
    host: cfg.PG_HOST,
    port: cfg.PG_PORT,
    database: databaseOverride ?? cfg.PG_DATABASE,
    user,
    password,
    ssl: cfg.PG_SSL ? { rejectUnauthorized: true } : false,
    max: 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000
  };
}

export function createDbPools(cfg: AppConfig, databaseOverride?: string): DbPools {
  const appPool = new Pool(
    buildPoolConfig(cfg, cfg.PG_APP_USER, cfg.PG_APP_PASSWORD, databaseOverride)
  );
  const auditPool = new Pool(
    buildPoolConfig(cfg, cfg.PG_AUDIT_WRITER_USER, cfg.PG_AUDIT_WRITER_PASSWORD, databaseOverride)
  );

  return {
    appPool,
    auditPool,
    async close(): Promise<void> {
      await Promise.all([appPool.end(), auditPool.end()]);
    }
  };
}

export function createMigratorPool(cfg: AppConfig, databaseOverride?: string): Pool {
  return new Pool(
    buildPoolConfig(cfg, cfg.PG_MIGRATOR_USER, cfg.PG_MIGRATOR_PASSWORD, databaseOverride)
  );
}
