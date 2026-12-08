import type { Pool } from 'pg';
import type {
  AccountStatus,
  AdminCapabilities,
  AdminUserRecord,
  AuthenticatedUser
} from '@bursabrowser/shared';
import type { AppConfig } from '../config/env.js';
import type { AuthService, RequestMeta } from './auth.service.js';
import type { AuditService } from './audit.service.js';
import { DomainError } from './errors.js';

export interface CreateAdminParams {
  username: string;
  email: string;
  fullName: string;
  password: string;
  role: 'super_admin' | 'admin';
  mustChangePassword?: boolean;
  adminCapabilities?: AdminCapabilities;
}

export interface UpdateAdminParams {
  fullName?: string;
  email?: string;
  role?: 'super_admin' | 'admin';
  status?: AccountStatus;
  mustChangePassword?: boolean;
  adminCapabilities?: AdminCapabilities;
}

export class AdminManagementService {
  constructor(
    private readonly appPool: Pool,
    private readonly authService: AuthService,
    private readonly auditService: AuditService,
    private readonly cfg: AppConfig
  ) {}

  private async getPasswordMinLength(): Promise<number> {
    const res = await this.appPool.query<{ value: unknown }>(
      `SELECT value FROM app.system_settings WHERE key = 'password_min_length' LIMIT 1`
    );
    const val = Number(res.rows[0]?.value);
    return Number.isFinite(val) && val >= 8 ? val : this.cfg.PASSWORD_MIN_LENGTH;
  }

  async listAdministrators(): Promise<AdminUserRecord[]> {
    const res = await this.appPool.query<{
      id: string;
      username: string;
      email: string;
      full_name: string;
      role_name: 'super_admin' | 'admin';
      status: AccountStatus;
      must_change_password: boolean;
      admin_capabilities: AdminCapabilities;
      last_login_at: Date | null;
      last_activity_at: Date | null;
      active_session_count: string;
      created_at: Date;
    }>(
      `SELECT u.id, u.username, u.email, u.full_name, r.name AS role_name,
              u.status, u.must_change_password, u.admin_capabilities,
              u.last_login_at, u.last_activity_at, u.created_at,
              (
                SELECT COUNT(*)::text
                FROM app.active_sessions s
                WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > NOW()
              ) AS active_session_count
       FROM app.users u
       JOIN app.roles r ON r.id = u.role_id
       WHERE r.name IN ('super_admin', 'admin') AND u.deleted_at IS NULL
       ORDER BY r.name DESC, u.created_at DESC`
    );

    return res.rows.map((r) => ({
      id: r.id,
      username: r.username,
      email: r.email,
      fullName: r.full_name,
      role: r.role_name,
      status: r.status,
      mustChangePassword: r.must_change_password,
      adminCapabilities: r.admin_capabilities ?? {},
      lastLoginAt: r.last_login_at ? r.last_login_at.toISOString() : null,
      lastActivityAt: r.last_activity_at ? r.last_activity_at.toISOString() : null,
      activeSessionCount: Number(r.active_session_count),
      createdAt: r.created_at.toISOString()
    }));
  }

  async getAdministratorById(userId: string): Promise<AdminUserRecord> {
    const list = await this.listAdministrators();
    const found = list.find((a) => a.id === userId);
    if (!found) {
      throw new DomainError('ADMIN_NOT_FOUND', 'Administrator not found.', 404);
    }
    return found;
  }

  async createAdministrator(
    input: CreateAdminParams,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<AdminUserRecord> {
    const minLen = await this.getPasswordMinLength();
    if (input.password.length < minLen) {
      throw new DomainError(
        'WEAK_PASSWORD',
        `Password must be at least ${minLen} characters long.`,
        400
      );
    }

    const dup = await this.appPool.query<{ id: string }>(
      `SELECT id FROM app.users WHERE (username = $1 OR email = $2) AND deleted_at IS NULL LIMIT 1`,
      [input.username.trim(), input.email.trim()]
    );
    if (dup.rowCount && dup.rowCount > 0) {
      throw new DomainError('DUPLICATE_USER', 'Username or email already exists.', 409);
    }

    const roleRes = await this.appPool.query<{ id: string }>(
      `SELECT id FROM app.roles WHERE name = $1 LIMIT 1`,
      [input.role]
    );
    const roleId = roleRes.rows[0]?.id;
    if (!roleId) {
      throw new DomainError('INVALID_ROLE', 'Invalid administrator role.', 400);
    }

    const passwordHash = await this.authService.hashPassword(input.password);
    const capabilities: AdminCapabilities =
      input.role === 'super_admin' ? {} : (input.adminCapabilities ?? {});

    const insertRes = await this.appPool.query<{ id: string }>(
      `INSERT INTO app.users (
        username, email, password_hash, role_id, full_name, status,
        must_change_password, admin_capabilities
      ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7::jsonb)
      RETURNING id`,
      [
        input.username.trim(),
        input.email.trim(),
        passwordHash,
        roleId,
        input.fullName.trim(),
        Boolean(input.mustChangePassword),
        JSON.stringify(capabilities)
      ]
    );
    const newId = insertRes.rows[0]!.id;

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'admin_created',
      affectedResource: `admin:${input.username.trim()}`,
      previousValue: null,
      newValue: {
        username: input.username.trim(),
        email: input.email.trim(),
        fullName: input.fullName.trim(),
        role: input.role,
        adminCapabilities: capabilities
      },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return this.getAdministratorById(newId);
  }

  async updateAdministrator(
    userId: string,
    input: UpdateAdminParams,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<AdminUserRecord> {
    const existing = await this.getAdministratorById(userId);
    const nextRole = input.role ?? existing.role;
    const nextStatus = input.status ?? existing.status;

    // Protect against locking out the last active super_admin
    if (
      existing.role === 'super_admin' &&
      (nextRole !== 'super_admin' || nextStatus !== 'active')
    ) {
      const countRes = await this.appPool.query<{ total: string }>(
        `SELECT COUNT(*)::text AS total
         FROM app.users u
         JOIN app.roles r ON r.id = u.role_id
         WHERE r.name = 'super_admin' AND u.status = 'active' AND u.deleted_at IS NULL AND u.id <> $1`,
        [userId]
      );
      if (Number(countRes.rows[0]?.total ?? 0) === 0) {
        throw new DomainError(
          'LAST_SUPERADMIN_PROTECTED',
          'Cannot demote or deactivate the last active Super Administrator.',
          409
        );
      }
    }

    const roleRes = await this.appPool.query<{ id: string }>(
      `SELECT id FROM app.roles WHERE name = $1 LIMIT 1`,
      [nextRole]
    );
    const roleId = roleRes.rows[0]!.id;
    const nextFullName = input.fullName?.trim() ?? existing.fullName;
    const nextEmail = input.email?.trim() ?? existing.email;
    if (nextEmail !== existing.email) {
      const dupEmail = await this.appPool.query<{ id: string }>(
        `SELECT id FROM app.users WHERE email = $1 AND id <> $2 AND deleted_at IS NULL LIMIT 1`,
        [nextEmail, userId]
      );
      if (dupEmail.rowCount && dupEmail.rowCount > 0) {
        throw new DomainError('DUPLICATE_EMAIL', 'Email is already in use by another account.', 409);
      }
    }
    const nextMustChange = input.mustChangePassword ?? existing.mustChangePassword;
    const nextCaps =
      nextRole === 'super_admin'
        ? {}
        : (input.adminCapabilities ?? existing.adminCapabilities);

    await this.appPool.query(
      `UPDATE app.users
       SET full_name = $1,
           email = $2,
           role_id = $3,
           status = $4::varchar,
           must_change_password = $5,
           admin_capabilities = $6::jsonb,
           failed_login_attempts = CASE WHEN $8::boolean THEN 0 ELSE failed_login_attempts END,
           locked_until = CASE WHEN $8::boolean THEN NULL::timestamptz ELSE locked_until END
       WHERE id = $7`,
      [
        nextFullName,
        nextEmail,
        roleId,
        nextStatus,
        nextMustChange,
        JSON.stringify(nextCaps),
        userId,
        nextStatus === 'active'
      ]
    );

    if (nextStatus !== 'active' || nextRole !== existing.role) {
      await this.authService.revokeAllSessionsForUser(userId, 'admin_updated');
    }

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'admin_modified',
      affectedResource: `admin:${existing.username}`,
      previousValue: {
        fullName: existing.fullName,
        email: existing.email,
        role: existing.role,
        status: existing.status,
        adminCapabilities: existing.adminCapabilities
      },
      newValue: {
        fullName: nextFullName,
        email: nextEmail,
        role: nextRole,
        status: nextStatus,
        adminCapabilities: nextCaps
      },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return this.getAdministratorById(userId);
  }

  async revokeAdminSessions(
    userId: string,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<{ revokedSessions: number }> {
    const existing = await this.getAdministratorById(userId);
    const revokedCount = await this.authService.revokeAllSessionsForUser(userId, 'superadmin_revoked');

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'admin_sessions_revoked',
      affectedResource: `admin:${existing.username}`,
      previousValue: { activeSessionCount: existing.activeSessionCount },
      newValue: { revokedSessions: revokedCount },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return { revokedSessions: revokedCount };
  }
}
