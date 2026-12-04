import type { Pool } from 'pg';
import { z } from 'zod';
import type { AuthenticatedUser, SystemSettingRow } from '@bursabrowser/shared';
import type { RequestMeta } from './auth.service.js';
import type { AuditService } from './audit.service.js';
import { DomainError } from './errors.js';

const SETTING_VALIDATORS: Record<string, z.ZodTypeAny> = {
  session_ttl_minutes: z.number().int().min(5).max(10080),
  session_idle_minutes: z.number().int().min(1).max(1440),
  max_failed_login_attempts: z.number().int().min(1).max(50),
  account_lockout_minutes: z.number().int().min(1).max(1440),
  password_min_length: z.number().int().min(8).max(128),
  file_settle_ms: z.number().int().min(0).max(300000),
  audit_retention_days: z.number().int().min(30).max(36500),
  display_timezone: z.enum(['Asia/Kuala_Lumpur', 'UTC']),
  download_session_ttl_minutes: z.number().int().min(1).max(1440)
};

export class SettingsService {
  constructor(
    private readonly appPool: Pool,
    private readonly auditService: AuditService
  ) {}

  async listSettings(): Promise<SystemSettingRow[]> {
    const res = await this.appPool.query<{
      key: string;
      value: unknown;
      description: string;
      updated_at: Date;
    }>(`SELECT key, value, description, updated_at FROM app.system_settings ORDER BY key ASC`);

    return res.rows.map((r) => ({
      key: r.key,
      value: r.value,
      description: r.description,
      updatedAt: r.updated_at.toISOString()
    }));
  }

  async updateSettings(
    updates: Record<string, unknown>,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<SystemSettingRow[]> {
    const keys = Object.keys(updates);
    if (keys.length === 0) {
      throw new DomainError('VALIDATION_ERROR', 'No settings provided for update.', 400);
    }

    const validated: Record<string, unknown> = {};
    for (const key of keys) {
      const validator = SETTING_VALIDATORS[key];
      if (!validator) {
        throw new DomainError('INVALID_SETTING_KEY', `Unknown setting key "${key}".`, 400);
      }
      const parsed = validator.safeParse(updates[key]);
      if (!parsed.success) {
        throw new DomainError(
          'INVALID_SETTING_VALUE',
          `Invalid value for setting "${key}".`,
          400
        );
      }
      validated[key] = parsed.data;
    }

    const previousList = await this.listSettings();
    const prevMap: Record<string, unknown> = {};
    for (const row of previousList) {
      if (keyInObject(row.key, validated)) {
        prevMap[row.key] = row.value;
      }
    }

    const dbClient = await this.appPool.connect();
    try {
      await dbClient.query('BEGIN');
      for (const [key, val] of Object.entries(validated)) {
        await dbClient.query(
          `INSERT INTO app.system_settings (key, value, description, updated_by)
           VALUES ($1, $2::jsonb, $3, $4)
           ON CONFLICT (key) DO UPDATE SET
             value = EXCLUDED.value,
             updated_by = EXCLUDED.updated_by`,
          [key, JSON.stringify(val), `Configured setting ${key}`, actor.id]
        );
      }
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'config_changed',
      affectedResource: 'system_settings',
      previousValue: prevMap,
      newValue: validated,
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return this.listSettings();
  }
}

function keyInObject(key: string, obj: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
