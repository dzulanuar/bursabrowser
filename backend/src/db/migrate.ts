import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { loadConfig, type AppConfig } from '../config/env.js';
import { createMigratorPool } from './pools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

export async function runMigrations(
  cfg: AppConfig,
  databaseOverride?: string,
  externalPool?: Pool
): Promise<string[]> {
  const pool = externalPool ?? createMigratorPool(cfg, databaseOverride);
  const appliedNow: string[] = [];

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const files = (await fs.readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith('.sql'))
      .sort((a, b) => a.localeCompare(b));

    for (const file of files) {
      const existing = await pool.query<{ filename: string }>(
        'SELECT filename FROM public.schema_migrations WHERE filename = $1',
        [file]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        continue;
      }

      const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('bursa.app_password', $1, true)`, [cfg.PG_APP_PASSWORD]);
        await client.query(`SELECT set_config('bursa.audit_writer_password', $1, true)`, [
          cfg.PG_AUDIT_WRITER_PASSWORD
        ]);
        await client.query(`SELECT set_config('bursa.audit_reader_password', $1, true)`, [
          cfg.PG_AUDIT_READER_PASSWORD
        ]);
        await client.query(sql);
        await client.query('INSERT INTO public.schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        appliedNow.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    return appliedNow;
  } finally {
    if (!externalPool) {
      await pool.end();
    }
  }
}

async function main(): Promise<void> {
  const isTest = process.argv.includes('--test');
  const cfg = loadConfig();
  const targetDb = isTest ? 'bursabrowser_test' : cfg.PG_DATABASE;
  const applied = await runMigrations(cfg, targetDb);
  if (applied.length === 0) {
    console.log(`[migrate] Database "${targetDb}" is already up to date.`);
  } else {
    console.log(`[migrate] Applied ${applied.length} migration(s) to "${targetDb}": ${applied.join(', ')}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[migrate] Failed:', err);
    process.exitCode = 1;
  });
}
