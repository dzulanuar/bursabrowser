import crypto from 'node:crypto';
import argon2 from 'argon2';
import type { Pool } from 'pg';
import type { AccountStatus, AdminCapabilities, AuthenticatedUser, RoleName } from '@bursabrowser/shared';
import type { AppConfig } from '../config/env.js';
import { ARGON2_OPTIONS } from '../db/seed.js';
import type { LoggingService } from './logging.service.js';

export interface RequestMeta {
  sourceIp: string;
  userAgent: string;
  requestId: string;
}

export interface SessionContext {
  sessionId: string;
  user: AuthenticatedUser;
  permissions: Set<string>;
  csrfSecretHash: string;
}

export interface LoginResult {
  sessionToken: string;
  csrfToken: string;
  sessionId: string;
  user: AuthenticatedUser;
  expiresAt: Date;
}

export class AuthError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode: number = 401
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export class AuthService {
  constructor(
    private readonly appPool: Pool,
    private readonly logging: LoggingService,
    private readonly cfg: AppConfig
  ) {}

  async hashPassword(plain: string): Promise<string> {
    return argon2.hash(plain, ARGON2_OPTIONS);
  }

  async verifyPassword(hash: string, plain: string): Promise<boolean> {
    try {
      return await argon2.verify(hash, plain);
    } catch {
      return false;
    }
  }

  private async getSecuritySettings(): Promise<{
    sessionTtlMinutes: number;
    sessionIdleMinutes: number;
    maxFailedAttempts: number;
    lockoutMinutes: number;
    passwordMinLength: number;
  }> {
    const res = await this.appPool.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM app.system_settings
       WHERE key IN (
         'session_ttl_minutes',
         'session_idle_minutes',
         'max_failed_login_attempts',
         'account_lockout_minutes',
         'password_min_length'
       )`
    );
    const map = new Map<string, number>();
    for (const row of res.rows) {
      const n = Number(row.value);
      if (Number.isFinite(n) && n > 0) {
        map.set(row.key, n);
      }
    }
    return {
      sessionTtlMinutes: map.get('session_ttl_minutes') ?? this.cfg.SESSION_TTL_MINUTES,
      sessionIdleMinutes: map.get('session_idle_minutes') ?? this.cfg.SESSION_IDLE_MINUTES,
      maxFailedAttempts: map.get('max_failed_login_attempts') ?? this.cfg.MAX_FAILED_LOGIN_ATTEMPTS,
      lockoutMinutes: map.get('account_lockout_minutes') ?? this.cfg.ACCOUNT_LOCKOUT_MINUTES,
      passwordMinLength: map.get('password_min_length') ?? this.cfg.PASSWORD_MIN_LENGTH
    };
  }

  async login(identifier: string, password: string, meta: RequestMeta): Promise<LoginResult> {
    const trimmedIdentifier = identifier.trim();
    const settings = await this.getSecuritySettings();

    const userRes = await this.appPool.query<{
      id: string;
      username: string;
      email: string;
      password_hash: string;
      full_name: string;
      status: AccountStatus;
      must_change_password: boolean;
      failed_login_attempts: number;
      locked_until: Date | null;
      admin_capabilities: AdminCapabilities;
      role_name: RoleName;
      client_id: string | null;
      company_name: string | null;
      client_status: AccountStatus | null;
      client_deleted_at: Date | null;
    }>(
      `SELECT u.id, u.username, u.email, u.password_hash, u.full_name, u.status,
              u.must_change_password, u.failed_login_attempts, u.locked_until,
              u.admin_capabilities, r.name AS role_name,
              c.id AS client_id, c.company_name, c.status AS client_status,
              c.deleted_at AS client_deleted_at
       FROM app.users u
       JOIN app.roles r ON r.id = u.role_id
       LEFT JOIN app.client_users cu ON cu.user_id = u.id
       LEFT JOIN app.clients c ON c.id = cu.client_id
       WHERE (u.username = $1 OR u.email = $1)
         AND u.deleted_at IS NULL
       LIMIT 1`,
      [trimmedIdentifier]
    );

    const row = userRes.rows[0];
    if (!row) {
      await this.logging.logAuth({
        eventType: 'login_failed',
        usernameAttempted: trimmedIdentifier,
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        requestId: meta.requestId,
        details: { reason: 'invalid_credentials' }
      });
      throw new AuthError('INVALID_CREDENTIALS', 'Invalid username or password.', 401);
    }

    // Check permanent/admin-controlled account states
    if (row.status === 'disabled' || row.status === 'suspended') {
      await this.logging.logAuth({
        eventType: 'login_failed',
        userId: row.id,
        clientId: row.client_id,
        usernameAttempted: row.username,
        roleName: row.role_name,
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        requestId: meta.requestId,
        details: { reason: `user_${row.status}` }
      });
      throw new AuthError('ACCOUNT_INACTIVE', 'This account is currently unavailable.', 403);
    }

    if (row.role_name === 'client') {
      if (!row.client_id || row.client_deleted_at || row.client_status !== 'active') {
        await this.logging.logAuth({
          eventType: 'login_failed',
          userId: row.id,
          clientId: row.client_id,
          usernameAttempted: row.username,
          roleName: row.role_name,
          sourceIp: meta.sourceIp,
          userAgent: meta.userAgent,
          requestId: meta.requestId,
          details: { reason: 'client_inactive' }
        });
        throw new AuthError('ACCOUNT_INACTIVE', 'This account is currently unavailable.', 403);
      }
    }

    // Check active temporary lockout
    const now = new Date();
    if (row.status === 'locked') {
      if (!row.locked_until || row.locked_until > now) {
        await this.logging.logAuth({
          eventType: 'login_failed',
          userId: row.id,
          clientId: row.client_id,
          usernameAttempted: row.username,
          roleName: row.role_name,
          sourceIp: meta.sourceIp,
          userAgent: meta.userAgent,
          requestId: meta.requestId,
          details: { reason: 'account_locked' }
        });
        throw new AuthError(
          'ACCOUNT_LOCKED',
          'Account is temporarily locked due to repeated failed login attempts.',
          423
        );
      }
    }

    const passwordOk = await this.verifyPassword(row.password_hash, password);
    if (!passwordOk) {
      const nextAttempts = row.status === 'locked' ? 1 : row.failed_login_attempts + 1;
      const shouldLock = nextAttempts >= settings.maxFailedAttempts;
      const lockedUntil = shouldLock
        ? new Date(now.getTime() + settings.lockoutMinutes * 60_000)
        : null;

      await this.appPool.query(
        `UPDATE app.users
         SET failed_login_attempts = $1,
             status = CASE WHEN $2 THEN 'locked' ELSE 'active' END,
             locked_until = $3
         WHERE id = $4`,
        [nextAttempts, shouldLock, lockedUntil, row.id]
      );

      await this.logging.logAuth({
        eventType: shouldLock ? 'account_locked' : 'login_failed',
        userId: row.id,
        clientId: row.client_id,
        usernameAttempted: row.username,
        roleName: row.role_name,
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        requestId: meta.requestId,
        details: {
          reason: 'bad_password',
          failedAttempts: nextAttempts,
          lockedUntil: lockedUntil?.toISOString() ?? null
        }
      });

      if (shouldLock) {
        await this.logging.logSecurityEvent({
          severity: 'high',
          eventType: 'brute_force_lockout',
          userId: row.id,
          clientId: row.client_id,
          username: row.username,
          sourceIp: meta.sourceIp,
          userAgent: meta.userAgent,
          targetResource: '/api/v1/auth/login',
          requestId: meta.requestId,
          details: { failedAttempts: nextAttempts, lockoutMinutes: settings.lockoutMinutes }
        });
        throw new AuthError(
          'ACCOUNT_LOCKED',
          'Account is temporarily locked due to repeated failed login attempts.',
          423
        );
      }

      throw new AuthError('INVALID_CREDENTIALS', 'Invalid username or password.', 401);
    }

    // Valid password: create rotated session in transaction
    const sessionToken = crypto.randomBytes(32).toString('hex');
    const csrfToken = crypto.randomBytes(32).toString('hex');
    const sessionTokenHash = sha256Hex(sessionToken);
    const csrfSecretHash = sha256Hex(csrfToken);
    const expiresAt = new Date(now.getTime() + settings.sessionTtlMinutes * 60_000);

    const dbClient = await this.appPool.connect();
    let sessionId: string;
    try {
      await dbClient.query('BEGIN');
      await dbClient.query(
        `UPDATE app.users
         SET failed_login_attempts = 0,
             status = 'active',
             locked_until = NULL,
             last_login_at = NOW(),
             last_activity_at = NOW()
         WHERE id = $1`,
        [row.id]
      );

      if (row.client_id) {
        await dbClient.query(
          `UPDATE app.clients
           SET last_login_at = NOW(),
               last_activity_at = NOW()
           WHERE id = $1`,
          [row.client_id]
        );
      }

      const sessRes = await dbClient.query<{ id: string }>(
        `INSERT INTO app.active_sessions (
          user_id, client_id, session_token_hash, csrf_secret_hash,
          ip_address, user_agent, expires_at
        ) VALUES ($1, $2, $3, $4, $5::inet, $6, $7)
        RETURNING id`,
        [
          row.id,
          row.client_id,
          sessionTokenHash,
          csrfSecretHash,
          meta.sourceIp,
          meta.userAgent,
          expiresAt
        ]
      );
      sessionId = sessRes.rows[0]!.id;
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }

    await this.logging.logAuth({
      eventType: 'login_success',
      userId: row.id,
      clientId: row.client_id,
      usernameAttempted: row.username,
      roleName: row.role_name,
      sessionId,
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      requestId: meta.requestId
    });

    const user: AuthenticatedUser = {
      id: row.id,
      username: row.username,
      email: row.email,
      fullName: row.full_name,
      role: row.role_name,
      status: 'active',
      mustChangePassword: row.must_change_password,
      clientId: row.client_id,
      companyName: row.company_name,
      adminCapabilities: row.admin_capabilities ?? {}
    };

    return {
      sessionToken,
      csrfToken,
      sessionId,
      user,
      expiresAt
    };
  }

  async validateSession(rawToken: string, meta: RequestMeta): Promise<SessionContext | null> {
    if (!rawToken || rawToken.length < 32) {
      return null;
    }

    const tokenHash = sha256Hex(rawToken);
    const settings = await this.getSecuritySettings();

    const res = await this.appPool.query<{
      session_id: string;
      csrf_secret_hash: string;
      expires_at: Date;
      last_seen_at: Date;
      revoked_at: Date | null;
      user_id: string;
      username: string;
      email: string;
      full_name: string;
      user_status: AccountStatus;
      user_deleted_at: Date | null;
      must_change_password: boolean;
      admin_capabilities: AdminCapabilities;
      role_id: string;
      role_name: RoleName;
      client_id: string | null;
      company_name: string | null;
      client_status: AccountStatus | null;
      client_deleted_at: Date | null;
    }>(
      `SELECT s.id AS session_id, s.csrf_secret_hash, s.expires_at, s.last_seen_at, s.revoked_at,
              u.id AS user_id, u.username, u.email, u.full_name, u.status AS user_status,
              u.deleted_at AS user_deleted_at, u.must_change_password, u.admin_capabilities,
              r.id AS role_id, r.name AS role_name,
              c.id AS client_id, c.company_name, c.status AS client_status, c.deleted_at AS client_deleted_at
       FROM app.active_sessions s
       JOIN app.users u ON u.id = s.user_id
       JOIN app.roles r ON r.id = u.role_id
       LEFT JOIN app.clients c ON c.id = s.client_id
       WHERE s.session_token_hash = $1
       LIMIT 1`,
      [tokenHash]
    );

    const row = res.rows[0];
    if (!row || row.revoked_at) {
      return null;
    }

    const now = new Date();
    const idleDeadline = new Date(
      new Date(row.last_seen_at).getTime() + settings.sessionIdleMinutes * 60_000
    );

    if (row.expires_at <= now || idleDeadline <= now) {
      await this.appPool.query(
        `UPDATE app.active_sessions
         SET revoked_at = NOW(), revoked_reason = 'session_expired'
         WHERE id = $1 AND revoked_at IS NULL`,
        [row.session_id]
      );
      await this.logging.logAuth({
        eventType: 'session_expired',
        userId: row.user_id,
        clientId: row.client_id,
        usernameAttempted: row.username,
        roleName: row.role_name,
        sessionId: row.session_id,
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        requestId: meta.requestId
      });
      return null;
    }

    if (
      row.user_deleted_at ||
      row.user_status !== 'active' ||
      (row.role_name === 'client' &&
        (!row.client_id || row.client_deleted_at || row.client_status !== 'active'))
    ) {
      await this.appPool.query(
        `UPDATE app.active_sessions
         SET revoked_at = NOW(), revoked_reason = 'account_inactive'
         WHERE id = $1 AND revoked_at IS NULL`,
        [row.session_id]
      );
      return null;
    }

    const permRes = await this.appPool.query<{ code: string }>(
      `SELECT p.code
       FROM app.role_permissions rp
       JOIN app.permissions p ON p.id = rp.permission_id
       WHERE rp.role_id = $1`,
      [row.role_id]
    );

    await this.appPool.query(
      `UPDATE app.active_sessions SET last_seen_at = NOW() WHERE id = $1`,
      [row.session_id]
    );

    return {
      sessionId: row.session_id,
      csrfSecretHash: row.csrf_secret_hash,
      permissions: new Set(permRes.rows.map((p) => p.code)),
      user: {
        id: row.user_id,
        username: row.username,
        email: row.email,
        fullName: row.full_name,
        role: row.role_name,
        status: row.user_status,
        mustChangePassword: row.must_change_password,
        clientId: row.client_id,
        companyName: row.company_name,
        adminCapabilities: row.admin_capabilities ?? {}
      }
    };
  }

  verifyCsrfToken(providedToken: string | undefined, expectedHash: string): boolean {
    if (!providedToken) return false;
    const providedHash = sha256Hex(providedToken);
    const a = Buffer.from(providedHash, 'hex');
    const b = Buffer.from(expectedHash, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async logout(ctx: SessionContext, meta: RequestMeta): Promise<void> {
    await this.appPool.query(
      `UPDATE app.active_sessions
       SET revoked_at = NOW(), revoked_reason = 'user_logout'
       WHERE id = $1 AND revoked_at IS NULL`,
      [ctx.sessionId]
    );
    await this.appPool.query(
      `UPDATE app.download_sessions
       SET revoked_at = NOW()
       WHERE session_id = $1 AND revoked_at IS NULL`,
      [ctx.sessionId]
    );

    await this.logging.logAuth({
      eventType: 'logout',
      userId: ctx.user.id,
      clientId: ctx.user.clientId,
      usernameAttempted: ctx.user.username,
      roleName: ctx.user.role,
      sessionId: ctx.sessionId,
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      requestId: meta.requestId
    });
  }

  async changePassword(
    ctx: SessionContext,
    currentPassword: string,
    newPassword: string,
    meta: RequestMeta
  ): Promise<{ csrfToken: string }> {
    const settings = await this.getSecuritySettings();
    if (newPassword.length < settings.passwordMinLength) {
      throw new AuthError(
        'WEAK_PASSWORD',
        `Password must be at least ${settings.passwordMinLength} characters long.`,
        400
      );
    }

    const res = await this.appPool.query<{ password_hash: string }>(
      `SELECT password_hash FROM app.users WHERE id = $1 AND deleted_at IS NULL`,
      [ctx.user.id]
    );
    const row = res.rows[0];
    if (!row) {
      throw new AuthError('USER_NOT_FOUND', 'Account not found.', 404);
    }

    const ok = await this.verifyPassword(row.password_hash, currentPassword);
    if (!ok) {
      throw new AuthError('INVALID_CURRENT_PASSWORD', 'Current password is incorrect.', 400);
    }

    if (currentPassword === newPassword) {
      throw new AuthError(
        'PASSWORD_REUSE',
        'New password must be different from the current password.',
        400
      );
    }

    const newHash = await this.hashPassword(newPassword);
    const newCsrf = crypto.randomBytes(32).toString('hex');
    const newCsrfHash = sha256Hex(newCsrf);

    const dbClient = await this.appPool.connect();
    try {
      await dbClient.query('BEGIN');
      await dbClient.query(
        `UPDATE app.users
         SET password_hash = $1, must_change_password = FALSE
         WHERE id = $2`,
        [newHash, ctx.user.id]
      );
      await dbClient.query(
        `UPDATE app.active_sessions
         SET csrf_secret_hash = $1
         WHERE id = $2`,
        [newCsrfHash, ctx.sessionId]
      );
      await dbClient.query(
        `UPDATE app.active_sessions
         SET revoked_at = NOW(), revoked_reason = 'password_changed'
         WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
        [ctx.user.id, ctx.sessionId]
      );
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }

    await this.logging.logAuth({
      eventType: 'password_changed',
      userId: ctx.user.id,
      clientId: ctx.user.clientId,
      usernameAttempted: ctx.user.username,
      roleName: ctx.user.role,
      sessionId: ctx.sessionId,
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      requestId: meta.requestId
    });

    return { csrfToken: newCsrf };
  }

  async revokeAllSessionsForClient(clientId: string, reason: string): Promise<number> {
    const res = await this.appPool.query(
      `UPDATE app.active_sessions
       SET revoked_at = NOW(), revoked_reason = $2
       WHERE client_id = $1 AND revoked_at IS NULL`,
      [clientId, reason]
    );
    await this.appPool.query(
      `UPDATE app.download_sessions
       SET revoked_at = NOW()
       WHERE client_id = $1 AND revoked_at IS NULL`,
      [clientId]
    );
    return res.rowCount ?? 0;
  }

  async revokeAllSessionsForUser(userId: string, reason: string): Promise<number> {
    const res = await this.appPool.query(
      `UPDATE app.active_sessions
       SET revoked_at = NOW(), revoked_reason = $2
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId, reason]
    );
    await this.appPool.query(
      `UPDATE app.download_sessions
       SET revoked_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId]
    );
    return res.rowCount ?? 0;
  }
}
