import path from 'node:path';
import { fileURLToPath } from 'node:url';
import argon2 from 'argon2';
import { loadConfig, type AppConfig } from '../config/env.js';
import { createDbPools } from './pools.js';

export const ARGON2_OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 1
};

export async function seedBootstrapSuperAdmin(cfg: AppConfig, databaseOverride?: string): Promise<boolean> {
  const pools = createDbPools(cfg, databaseOverride);
  try {
    const existing = await pools.appPool.query<{ id: string }>(
      `SELECT u.id
       FROM app.users u
       JOIN app.roles r ON r.id = u.role_id
       WHERE r.name = 'super_admin' AND u.deleted_at IS NULL
       LIMIT 1`
    );
    if (existing.rowCount && existing.rowCount > 0) {
      return false;
    }

    const roleRes = await pools.appPool.query<{ id: string }>(
      `SELECT id FROM app.roles WHERE name = 'super_admin' LIMIT 1`
    );
    const roleId = roleRes.rows[0]?.id;
    if (!roleId) {
      throw new Error('Role super_admin not found. Run migrations first.');
    }

    const passwordHash = await argon2.hash(cfg.BOOTSTRAP_SUPERADMIN_PASSWORD, ARGON2_OPTIONS);
    await pools.appPool.query(
      `INSERT INTO app.users (username, email, password_hash, role_id, full_name, status, must_change_password)
       VALUES ($1, $2, $3, $4, 'System Super Administrator', 'active', FALSE)`,
      [cfg.BOOTSTRAP_SUPERADMIN_USERNAME, cfg.BOOTSTRAP_SUPERADMIN_EMAIL, passwordHash, roleId]
    );
    return true;
  } finally {
    await pools.close();
  }
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const created = await seedBootstrapSuperAdmin(cfg);
  console.log(
    created
      ? `[seed] Bootstrap super_admin "${cfg.BOOTSTRAP_SUPERADMIN_USERNAME}" created.`
      : '[seed] super_admin already exists; skipped.'
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[seed] Failed:', err);
    process.exitCode = 1;
  });
}
