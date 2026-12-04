import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoEnvPath = path.resolve(__dirname, '../../../.env');
dotenv.config({ path: repoEnvPath });

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TRUST_PROXY: z
    .string()
    .transform((v) => v === 'true')
    .default('false'),
  COOKIE_SECURE: z
    .string()
    .transform((v) => v === 'true')
    .default('false'),

  REPO_ROOT: z.string().default('C:\\Ftp Services'),
  FILE_SETTLE_MS: z.coerce.number().int().min(0).default(2000),
  IGNORED_FILE_PATTERNS: z
    .string()
    .default('*.tmp,*.part,*.partial,~$*,*.crdownload,*.lock'),

  PG_HOST: z.string().default('127.0.0.1'),
  PG_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  PG_DATABASE: z.string().default('bursabrowser'),
  PG_SSL: z
    .string()
    .transform((v) => v === 'true')
    .default('false'),

  PG_MIGRATOR_USER: z.string().default('bursa_migrator'),
  PG_MIGRATOR_PASSWORD: z.string().default('bursa_migrator_dev_pw_change_me'),

  PG_APP_USER: z.string().default('bursa_app'),
  PG_APP_PASSWORD: z.string().default('bursa_app_dev_pw_change_me'),

  PG_AUDIT_WRITER_USER: z.string().default('bursa_audit_writer'),
  PG_AUDIT_WRITER_PASSWORD: z.string().default('bursa_audit_dev_pw_change_me'),

  PG_AUDIT_READER_USER: z.string().default('bursa_audit_reader'),
  PG_AUDIT_READER_PASSWORD: z.string().default('bursa_audit_reader_dev_pw_change_me'),

  SESSION_TTL_MINUTES: z.coerce.number().int().min(5).default(720),
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(1).default(30),
  MAX_FAILED_LOGIN_ATTEMPTS: z.coerce.number().int().min(1).default(5),
  ACCOUNT_LOCKOUT_MINUTES: z.coerce.number().int().min(1).default(15),
  PASSWORD_MIN_LENGTH: z.coerce.number().int().min(8).default(12),
  DOWNLOAD_SESSION_TTL_MINUTES: z.coerce.number().int().min(1).default(15),

  BOOTSTRAP_SUPERADMIN_USERNAME: z.string().default('superadmin'),
  BOOTSTRAP_SUPERADMIN_EMAIL: z.string().email().default('superadmin@bursabrowser.local'),
  BOOTSTRAP_SUPERADMIN_PASSWORD: z.string().default('ChangeMe!SuperAdmin#2026')
});

export type AppConfig = z.infer<typeof EnvSchema>;

export function loadConfig(overrides: Partial<Record<keyof AppConfig, string | number | boolean>> = {}): AppConfig {
  const merged: Record<string, unknown> = { ...process.env };
  for (const [k, v] of Object.entries(overrides)) {
    merged[k] = String(v);
  }
  return EnvSchema.parse(merged);
}
