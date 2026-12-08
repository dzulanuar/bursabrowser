import type { Pool } from 'pg';
import type {
  AccountStatus,
  AuthenticatedUser,
  ClientDetail,
  ClientListItem
} from '@bursabrowser/shared';
import type { AppConfig } from '../config/env.js';
import type { AuthService, RequestMeta } from './auth.service.js';
import type { AuditService } from './audit.service.js';
import type { LoggingService } from './logging.service.js';
import { DomainError } from './errors.js';

export interface CreateClientParams {
  clientCode?: string;
  companyName: string;
  contactPerson: string;
  email: string;
  username: string;
  password: string;
  mustChangePassword?: boolean;
  remarks?: string | null;
}

export interface UpdateClientParams {
  companyName?: string;
  contactPerson?: string;
  email?: string;
  remarks?: string | null;
}

export interface ListClientsParams {
  search?: string;
  status?: AccountStatus;
  page: number;
  pageSize: number;
}

const EFFECTIVE_CLIENT_STATUS_SQL = `
  CASE
    WHEN c.status <> 'active' THEN c.status
    WHEN u.status = 'locked' AND (u.locked_until IS NULL OR u.locked_until > NOW()) THEN 'locked'
    ELSE c.status
  END
`;

export class ClientManagementService {
  constructor(
    private readonly appPool: Pool,
    private readonly authService: AuthService,
    private readonly auditService: AuditService,
    private readonly loggingService: LoggingService,
    private readonly cfg: AppConfig,
    private readonly onClientStateChanged?: (clientId: string) => void
  ) {}

  private assertAdminScope(actor: AuthenticatedUser, clientId: string): void {
    if (actor.role === 'super_admin') return;
    const scoped = actor.adminCapabilities.scopedClientIds;
    if (Array.isArray(scoped) && scoped.length > 0 && !scoped.includes(clientId)) {
      throw new DomainError(
        'CLIENT_OUT_OF_SCOPE',
        'You are not authorized to manage this client.',
        403
      );
    }
  }

  private async getPasswordMinLength(): Promise<number> {
    const res = await this.appPool.query<{ value: unknown }>(
      `SELECT value FROM app.system_settings WHERE key = 'password_min_length' LIMIT 1`
    );
    const val = Number(res.rows[0]?.value);
    return Number.isFinite(val) && val >= 8 ? val : this.cfg.PASSWORD_MIN_LENGTH;
  }

  async listClients(
    params: ListClientsParams,
    actor: AuthenticatedUser
  ): Promise<{ items: ClientListItem[]; total: number; page: number; pageSize: number }> {
    const conditions: string[] = ['c.deleted_at IS NULL', 'u.deleted_at IS NULL'];
    const values: unknown[] = [];

    if (actor.role === 'admin') {
      const scoped = actor.adminCapabilities.scopedClientIds;
      if (Array.isArray(scoped) && scoped.length > 0) {
        values.push(scoped);
        conditions.push(`c.id = ANY($${values.length}::uuid[])`);
      }
    }

    if (params.status) {
      values.push(params.status);
      conditions.push(`(${EFFECTIVE_CLIENT_STATUS_SQL}) = $${values.length}`);
    }

    if (params.search && params.search.trim().length > 0) {
      values.push(`%${params.search.trim()}%`);
      const idx = values.length;
      conditions.push(
        `(c.company_name ILIKE $${idx} OR c.client_code ILIKE $${idx} OR u.username ILIKE $${idx} OR c.email ILIKE $${idx})`
      );
    }

    const whereClause = conditions.join(' AND ');
    const countRes = await this.appPool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total
       FROM app.clients c
       JOIN app.client_users cu ON cu.client_id = c.id AND cu.is_primary = TRUE
       JOIN app.users u ON u.id = cu.user_id
       WHERE ${whereClause}`,
      values
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const offset = (params.page - 1) * params.pageSize;
    values.push(params.pageSize, offset);
    const limitIdx = values.length - 1;
    const offsetIdx = values.length;

    const rowsRes = await this.appPool.query<{
      id: string;
      client_code: string;
      company_name: string;
      contact_person: string;
      email: string;
      status: AccountStatus;
      username: string;
      user_id: string;
      must_change_password: boolean;
      failed_login_attempts: number;
      locked_until: Date | null;
      assigned_root_count: string;
      assigned_subfolder_count: string;
      last_login_at: Date | null;
      last_activity_at: Date | null;
      created_at: Date;
    }>(
      `SELECT c.id, c.client_code, c.company_name, c.contact_person, c.email,
              (${EFFECTIVE_CLIENT_STATUS_SQL}) AS status,
              u.username, u.id AS user_id, u.must_change_password,
              u.failed_login_attempts, u.locked_until,
              COALESCE((
                SELECT COUNT(*)::text
                FROM app.client_folder_assignments a
                JOIN app.folder_registry f ON f.id = a.folder_id
                WHERE a.client_id = c.id AND a.status = 'active' AND f.is_root = TRUE
              ), '0') AS assigned_root_count,
              COALESCE((
                SELECT COUNT(*)::text
                FROM app.client_folder_assignments a
                JOIN app.folder_registry f ON f.id = a.folder_id
                WHERE a.client_id = c.id AND a.status = 'active' AND f.is_root = FALSE
              ), '0') AS assigned_subfolder_count,
              c.last_login_at, c.last_activity_at, c.created_at
       FROM app.clients c
       JOIN app.client_users cu ON cu.client_id = c.id AND cu.is_primary = TRUE
       JOIN app.users u ON u.id = cu.user_id
       WHERE ${whereClause}
       ORDER BY c.created_at DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      values
    );

    return {
      total,
      page: params.page,
      pageSize: params.pageSize,
      items: rowsRes.rows.map((r) => ({
        id: r.id,
        clientCode: r.client_code,
        companyName: r.company_name,
        contactPerson: r.contact_person,
        email: r.email,
        status: r.status,
        username: r.username,
        userId: r.user_id,
        mustChangePassword: r.must_change_password,
        failedLoginAttempts: r.failed_login_attempts,
        lockedUntil: r.status === 'locked' && r.locked_until ? r.locked_until.toISOString() : null,
        assignedRootCount: Number(r.assigned_root_count),
        assignedSubfolderCount: Number(r.assigned_subfolder_count),
        lastLoginAt: r.last_login_at ? r.last_login_at.toISOString() : null,
        lastActivityAt: r.last_activity_at ? r.last_activity_at.toISOString() : null,
        createdAt: r.created_at.toISOString()
      }))
    };
  }

  async getClientById(clientId: string, actor: AuthenticatedUser): Promise<ClientDetail> {
    this.assertAdminScope(actor, clientId);

    const res = await this.appPool.query<{
      id: string;
      client_code: string;
      company_name: string;
      contact_person: string;
      email: string;
      status: AccountStatus;
      remarks: string | null;
      username: string;
      user_id: string;
      must_change_password: boolean;
      failed_login_attempts: number;
      locked_until: Date | null;
      last_login_at: Date | null;
      last_activity_at: Date | null;
      created_at: Date;
      active_session_count: string;
    }>(
      `SELECT c.id, c.client_code, c.company_name, c.contact_person, c.email,
              (${EFFECTIVE_CLIENT_STATUS_SQL}) AS status,
              c.remarks, u.username, u.id AS user_id, u.must_change_password,
              u.failed_login_attempts, u.locked_until,
              c.last_login_at, c.last_activity_at, c.created_at,
              (
                SELECT COUNT(*)::text
                FROM app.active_sessions s
                WHERE s.client_id = c.id AND s.revoked_at IS NULL AND s.expires_at > NOW()
              ) AS active_session_count
       FROM app.clients c
       JOIN app.client_users cu ON cu.client_id = c.id AND cu.is_primary = TRUE
       JOIN app.users u ON u.id = cu.user_id
       WHERE c.id = $1 AND c.deleted_at IS NULL AND u.deleted_at IS NULL
       LIMIT 1`,
      [clientId]
    );

    const row = res.rows[0];
    if (!row) {
      throw new DomainError('CLIENT_NOT_FOUND', 'Client not found.', 404);
    }

    const assignRes = await this.appPool.query<{
      assignment_id: string;
      folder_id: string;
      repo_rel_path: string;
      virtual_mount_name: string;
      assignment_scope: 'root_recursive' | 'subfolder_recursive' | 'folder_only';
      is_root: boolean;
      assigned_at: Date;
    }>(
      `SELECT a.id AS assignment_id, f.id AS folder_id, f.repo_rel_path,
              a.virtual_mount_name, a.assignment_scope, f.is_root, a.assigned_at
       FROM app.client_folder_assignments a
       JOIN app.folder_registry f ON f.id = a.folder_id
       WHERE a.client_id = $1 AND a.status = 'active'
       ORDER BY f.repo_rel_path ASC`,
      [clientId]
    );

    const assignedRootCount = assignRes.rows.filter((a) => a.is_root).length;
    const assignedSubfolderCount = assignRes.rows.filter((a) => !a.is_root).length;

    return {
      id: row.id,
      clientCode: row.client_code,
      companyName: row.company_name,
      contactPerson: row.contact_person,
      email: row.email,
      status: row.status,
      remarks: row.remarks,
      username: row.username,
      userId: row.user_id,
      mustChangePassword: row.must_change_password,
      failedLoginAttempts: row.failed_login_attempts,
      lockedUntil:
        row.status === 'locked' && row.locked_until ? row.locked_until.toISOString() : null,
      assignedRootCount,
      assignedSubfolderCount,
      activeSessionCount: Number(row.active_session_count),
      lastLoginAt: row.last_login_at ? row.last_login_at.toISOString() : null,
      lastActivityAt: row.last_activity_at ? row.last_activity_at.toISOString() : null,
      createdAt: row.created_at.toISOString(),
      assignments: assignRes.rows.map((a) => ({
        assignmentId: a.assignment_id,
        folderId: a.folder_id,
        repoRelPath: a.repo_rel_path,
        virtualMountName: a.virtual_mount_name,
        assignmentScope: a.assignment_scope,
        assignedAt: a.assigned_at.toISOString()
      }))
    };
  }

  async createClient(
    input: CreateClientParams,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<ClientDetail> {
    const minLen = await this.getPasswordMinLength();
    if (input.password.length < minLen) {
      throw new DomainError(
        'WEAK_PASSWORD',
        `Password must be at least ${minLen} characters long.`,
        400
      );
    }

    const clientCode =
      input.clientCode?.trim() ||
      `CL-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

    const dupUser = await this.appPool.query<{ id: string }>(
      `SELECT id FROM app.users WHERE (username = $1 OR email = $2) AND deleted_at IS NULL LIMIT 1`,
      [input.username.trim(), input.email.trim()]
    );
    if (dupUser.rowCount && dupUser.rowCount > 0) {
      throw new DomainError('DUPLICATE_USER', 'Username or email already exists.', 409);
    }

    const dupCode = await this.appPool.query<{ id: string }>(
      `SELECT id FROM app.clients WHERE client_code = $1 AND deleted_at IS NULL LIMIT 1`,
      [clientCode]
    );
    if (dupCode.rowCount && dupCode.rowCount > 0) {
      throw new DomainError('DUPLICATE_CLIENT_CODE', 'Client code already exists.', 409);
    }

    const roleRes = await this.appPool.query<{ id: string }>(
      `SELECT id FROM app.roles WHERE name = 'client' LIMIT 1`
    );
    const clientRoleId = roleRes.rows[0]?.id;
    if (!clientRoleId) {
      throw new Error('Client role is missing in database.');
    }

    const passwordHash = await this.authService.hashPassword(input.password);
    const dbClient = await this.appPool.connect();
    let newClientId: string;

    try {
      await dbClient.query('BEGIN');
      const userRes = await dbClient.query<{ id: string }>(
        `INSERT INTO app.users (
          username, email, password_hash, role_id, full_name, status, must_change_password
        ) VALUES ($1, $2, $3, $4, $5, 'active', $6)
        RETURNING id`,
        [
          input.username.trim(),
          input.email.trim(),
          passwordHash,
          clientRoleId,
          input.contactPerson.trim(),
          Boolean(input.mustChangePassword)
        ]
      );
      const userId = userRes.rows[0]!.id;

      const clientRes = await dbClient.query<{ id: string }>(
        `INSERT INTO app.clients (
          client_code, company_name, contact_person, email, status, remarks, created_by
        ) VALUES ($1, $2, $3, $4, 'active', $5, $6)
        RETURNING id`,
        [
          clientCode,
          input.companyName.trim(),
          input.contactPerson.trim(),
          input.email.trim(),
          input.remarks ?? null,
          actor.id
        ]
      );
      newClientId = clientRes.rows[0]!.id;

      await dbClient.query(
        `INSERT INTO app.client_users (client_id, user_id, is_primary) VALUES ($1, $2, TRUE)`,
        [newClientId, userId]
      );
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr?.code === '23505') {
        if (pgErr.constraint?.includes('client_code')) {
          throw new DomainError('DUPLICATE_CLIENT_CODE', 'Client code already exists.', 409);
        }
        throw new DomainError('DUPLICATE_USER', 'Username or email already exists.', 409);
      }
      throw err;
    } finally {
      dbClient.release();
    }

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'client_created',
      affectedClientId: newClientId,
      affectedClientName: input.companyName.trim(),
      affectedResource: `client:${clientCode}`,
      previousValue: null,
      newValue: {
        clientCode,
        companyName: input.companyName.trim(),
        contactPerson: input.contactPerson.trim(),
        email: input.email.trim(),
        username: input.username.trim(),
        status: 'active',
        mustChangePassword: Boolean(input.mustChangePassword)
      },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return this.getClientById(newClientId, actor);
  }

  async updateClient(
    clientId: string,
    input: UpdateClientParams,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<ClientDetail> {
    this.assertAdminScope(actor, clientId);
    const existing = await this.getClientById(clientId, actor);

    const nextCompany = input.companyName?.trim() ?? existing.companyName;
    const nextContact = input.contactPerson?.trim() ?? existing.contactPerson;
    const nextEmail = input.email?.trim() ?? existing.email;
    const nextRemarks = input.remarks !== undefined ? input.remarks : existing.remarks;

    if (nextEmail !== existing.email) {
      const emailDup = await this.appPool.query<{ id: string }>(
        `SELECT id FROM app.users WHERE email = $1 AND id <> $2 AND deleted_at IS NULL LIMIT 1`,
        [nextEmail, existing.userId]
      );
      if (emailDup.rowCount && emailDup.rowCount > 0) {
        throw new DomainError('DUPLICATE_EMAIL', 'Email is already in use by another account.', 409);
      }
    }

    const dbClient = await this.appPool.connect();
    try {
      await dbClient.query('BEGIN');
      await dbClient.query(
        `UPDATE app.clients
         SET company_name = $1, contact_person = $2, email = $3, remarks = $4
         WHERE id = $5`,
        [nextCompany, nextContact, nextEmail, nextRemarks, clientId]
      );
      await dbClient.query(
        `UPDATE app.users
         SET full_name = $1, email = $2
         WHERE id = $3`,
        [nextContact, nextEmail, existing.userId]
      );
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr?.code === '23505') {
        if (pgErr.constraint?.includes('client_code')) {
          throw new DomainError('DUPLICATE_CLIENT_CODE', 'Client code already exists.', 409);
        }
        throw new DomainError('DUPLICATE_USER', 'Username or email already exists.', 409);
      }
      throw err;
    } finally {
      dbClient.release();
    }

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'client_updated',
      affectedClientId: clientId,
      affectedClientName: nextCompany,
      affectedResource: `client:${existing.clientCode}`,
      previousValue: {
        companyName: existing.companyName,
        contactPerson: existing.contactPerson,
        email: existing.email,
        remarks: existing.remarks
      },
      newValue: {
        companyName: nextCompany,
        contactPerson: nextContact,
        email: nextEmail,
        remarks: nextRemarks
      },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return this.getClientById(clientId, actor);
  }

  async setClientStatus(
    clientId: string,
    newStatus: AccountStatus,
    reason: string | undefined,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<{ client: ClientDetail; revokedSessions: number }> {
    this.assertAdminScope(actor, clientId);
    const existing = await this.getClientById(clientId, actor);

    const dbClient = await this.appPool.connect();
    let revokedCount = 0;

    try {
      await dbClient.query('BEGIN');
      await dbClient.query(`UPDATE app.clients SET status = $1 WHERE id = $2`, [newStatus, clientId]);
      await dbClient.query(
        `UPDATE app.users
         SET status = $1::varchar,
             failed_login_attempts = CASE WHEN $3::boolean THEN 0 ELSE failed_login_attempts END,
             locked_until = CASE WHEN $3::boolean THEN NULL::timestamptz ELSE locked_until END
         WHERE id = $2`,
        [newStatus, existing.userId, newStatus === 'active']
      );

      if (newStatus !== 'active') {
        const revRes = await dbClient.query(
          `UPDATE app.active_sessions
           SET revoked_at = NOW(), revoked_reason = $2
           WHERE client_id = $1 AND revoked_at IS NULL`,
          [clientId, `client_${newStatus}`]
        );
        revokedCount = revRes.rowCount ?? 0;

        await dbClient.query(
          `UPDATE app.download_sessions
           SET revoked_at = NOW()
           WHERE client_id = $1 AND revoked_at IS NULL`,
          [clientId]
        );
      }

      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr?.code === '23505') {
        if (pgErr.constraint?.includes('client_code')) {
          throw new DomainError('DUPLICATE_CLIENT_CODE', 'Client code already exists.', 409);
        }
        throw new DomainError('DUPLICATE_USER', 'Username or email already exists.', 409);
      }
      throw err;
    } finally {
      dbClient.release();
    }

    if (newStatus === 'suspended' || newStatus === 'disabled' || newStatus === 'locked') {
      await this.loggingService.logAuth({
        eventType: newStatus === 'suspended' ? 'account_suspended' : 'session_revoked',
        userId: existing.userId,
        clientId,
        usernameAttempted: existing.username,
        roleName: 'client',
        sourceIp: meta.sourceIp,
        userAgent: meta.userAgent,
        requestId: meta.requestId,
        details: { newStatus, revokedSessions: revokedCount, reason: reason ?? null }
      });
    }

    const auditAction =
      newStatus === 'disabled'
        ? 'client_disabled'
        : newStatus === 'suspended'
          ? 'client_suspended'
          : 'client_updated';

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: auditAction,
      affectedClientId: clientId,
      affectedClientName: existing.companyName,
      affectedResource: `client:${existing.clientCode}`,
      previousValue: { status: existing.status },
      newValue: { status: newStatus, reason: reason ?? null, revokedSessions: revokedCount },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    const updated = await this.getClientById(clientId, actor);
    this.onClientStateChanged?.(clientId);
    return { client: updated, revokedSessions: revokedCount };
  }

  async resetClientPassword(
    clientId: string,
    newPassword: string,
    mustChangePassword: boolean,
    revokeSessions: boolean,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<{ revokedSessions: number }> {
    this.assertAdminScope(actor, clientId);
    const existing = await this.getClientById(clientId, actor);
    const minLen = await this.getPasswordMinLength();

    if (newPassword.length < minLen) {
      throw new DomainError(
        'WEAK_PASSWORD',
        `Password must be at least ${minLen} characters long.`,
        400
      );
    }

    const newHash = await this.authService.hashPassword(newPassword);
    await this.appPool.query(
      `UPDATE app.users
       SET password_hash = $1, must_change_password = $2
       WHERE id = $3`,
      [newHash, mustChangePassword, existing.userId]
    );

    let revokedCount = 0;
    if (revokeSessions) {
      revokedCount = await this.authService.revokeAllSessionsForClient(clientId, 'password_reset');
    }

    await this.loggingService.logAuth({
      eventType: 'password_reset',
      userId: existing.userId,
      clientId,
      usernameAttempted: existing.username,
      roleName: 'client',
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
      details: { mustChangePassword, revokedSessions: revokedCount, resetBy: actor.username }
    });

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'client_password_reset',
      affectedClientId: clientId,
      affectedClientName: existing.companyName,
      affectedResource: `client:${existing.clientCode}`,
      previousValue: { mustChangePassword: existing.mustChangePassword },
      newValue: { mustChangePassword, revokedSessions: revokedCount },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return { revokedSessions: revokedCount };
  }

  async revokeSessions(
    clientId: string,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<{ revokedSessions: number }> {
    this.assertAdminScope(actor, clientId);
    const existing = await this.getClientById(clientId, actor);
    const revokedCount = await this.authService.revokeAllSessionsForClient(
      clientId,
      'admin_revoked'
    );

    await this.loggingService.logAuth({
      eventType: 'session_revoked',
      userId: existing.userId,
      clientId,
      usernameAttempted: existing.username,
      roleName: 'client',
      sourceIp: meta.sourceIp,
      userAgent: meta.userAgent,
      requestId: meta.requestId,
      details: { revokedSessions: revokedCount, revokedBy: actor.username }
    });

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'client_sessions_revoked',
      affectedClientId: clientId,
      affectedClientName: existing.companyName,
      affectedResource: `client:${existing.clientCode}`,
      previousValue: { activeSessionCount: existing.activeSessionCount },
      newValue: { revokedSessions: revokedCount },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return { revokedSessions: revokedCount };
  }

  async softDeleteClient(
    clientId: string,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<void> {
    this.assertAdminScope(actor, clientId);
    const existing = await this.getClientById(clientId, actor);

    const dbClient = await this.appPool.connect();
    try {
      await dbClient.query('BEGIN');
      await dbClient.query(
        `UPDATE app.clients
         SET status = 'disabled', deleted_at = NOW()
         WHERE id = $1`,
        [clientId]
      );
      await dbClient.query(
        `UPDATE app.users
         SET status = 'disabled', deleted_at = NOW()
         WHERE id = $1`,
        [existing.userId]
      );
      await dbClient.query(
        `UPDATE app.client_folder_assignments
         SET status = 'revoked', revoked_by = $2, revoked_at = NOW()
         WHERE client_id = $1 AND status = 'active'`,
        [clientId, actor.id]
      );
      await dbClient.query(
        `UPDATE app.active_sessions
         SET revoked_at = NOW(), revoked_reason = 'client_deleted'
         WHERE client_id = $1 AND revoked_at IS NULL`,
        [clientId]
      );
      await dbClient.query(
        `UPDATE app.download_sessions
         SET revoked_at = NOW()
         WHERE client_id = $1 AND revoked_at IS NULL`,
        [clientId]
      );
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr?.code === '23505') {
        if (pgErr.constraint?.includes('client_code')) {
          throw new DomainError('DUPLICATE_CLIENT_CODE', 'Client code already exists.', 409);
        }
        throw new DomainError('DUPLICATE_USER', 'Username or email already exists.', 409);
      }
      throw err;
    } finally {
      dbClient.release();
    }

    this.onClientStateChanged?.(clientId);

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'client_deleted',
      affectedClientId: clientId,
      affectedClientName: existing.companyName,
      affectedResource: `client:${existing.clientCode}`,
      previousValue: { status: existing.status, deletedAt: null },
      newValue: { status: 'disabled', softDeleted: true, auditRetained: true },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });
  }

  async getClientActivity(clientId: string, actor: AuthenticatedUser) {
    this.assertAdminScope(actor, clientId);
    await this.getClientById(clientId, actor);

    const [authLogs, downloadLogs, fileLogs] = await Promise.all([
      this.appPool.query(
        `SELECT id, event_time, event_type, username_attempted, host(source_ip) AS source_ip, details
         FROM audit.authentication_logs
         WHERE client_id = $1
         ORDER BY event_time DESC
         LIMIT 25`,
        [clientId]
      ),
      this.appPool.query(
        `SELECT id, event_time, file_name, virtual_file_path, status, bytes_transferred, host(client_ip) AS client_ip
         FROM audit.download_logs
         WHERE client_id = $1
         ORDER BY event_time DESC
         LIMIT 25`,
        [clientId]
      ),
      this.appPool.query(
        `SELECT id, event_time, activity_type, virtual_path, result, host(source_ip) AS source_ip
         FROM audit.file_activity_logs
         WHERE client_id = $1
         ORDER BY event_time DESC
         LIMIT 25`,
        [clientId]
      )
    ]);

    return {
      authenticationLogs: authLogs.rows,
      downloadLogs: downloadLogs.rows,
      fileActivityLogs: fileLogs.rows
    };
  }
}
