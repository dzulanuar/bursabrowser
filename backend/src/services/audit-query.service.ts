import type { Pool } from 'pg';
import type {
  AdminAuditLogRow,
  AuthenticatedUser,
  AuthLogRow,
  DownloadLogRow,
  FileActivityLogRow,
  SecurityEventRow
} from '@bursabrowser/shared';
import type { RequestMeta } from './auth.service.js';
import type { AuditService } from './audit.service.js';
import { DomainError } from './errors.js';

export interface LogQueryFilters {
  clientId?: string;
  username?: string;
  adminUsername?: string;
  folder?: string;
  fileName?: string;
  status?: string;
  eventType?: string;
  activityType?: string;
  action?: string;
  severity?: string;
  ipAddress?: string;
  startDate?: string;
  endDate?: string;
  page: number;
  pageSize: number;
}

export type ExportLogType =
  | 'authentication'
  | 'downloads'
  | 'file-activity'
  | 'security-events'
  | 'audit-trail';

export function formatMalaysiaTimestamp(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kuala_Lumpur',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  })
    .format(date)
    .replace(', ', ' ') + ' +08:00';
}

function escapeCsvCell(raw: unknown): string {
  if (raw === null || raw === undefined) return '""';
  let str = typeof raw === 'object' ? JSON.stringify(raw) : String(raw);
  // Neutralize spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

export class AuditQueryService {
  constructor(
    private readonly appPool: Pool,
    private readonly auditPool: Pool,
    private readonly auditService: AuditService
  ) {}

  private applyScopedClientFilter(
    actor: AuthenticatedUser,
    columnExpr: string,
    conditions: string[],
    values: unknown[]
  ): void {
    if (actor.role === 'super_admin') return;
    const scoped = actor.adminCapabilities.scopedClientIds;
    if (Array.isArray(scoped) && scoped.length > 0) {
      values.push(scoped);
      conditions.push(`${columnExpr} = ANY($${values.length}::uuid[])`);
    }
  }

  private addCommonFilters(
    conditions: string[],
    values: unknown[],
    filters: LogQueryFilters,
    cols: {
      timeCol: string;
      clientCol?: string;
      usernameCol?: string;
      ipCol?: string;
    }
  ): void {
    if (filters.clientId && cols.clientCol) {
      values.push(filters.clientId);
      conditions.push(`${cols.clientCol} = $${values.length}::uuid`);
    }
    if (filters.username && cols.usernameCol) {
      values.push(`%${filters.username.trim()}%`);
      conditions.push(`${cols.usernameCol} ILIKE $${values.length}`);
    }
    if (filters.ipAddress && cols.ipCol) {
      values.push(filters.ipAddress.trim());
      conditions.push(`host(${cols.ipCol}) = $${values.length}`);
    }
    if (filters.startDate) {
      values.push(filters.startDate);
      conditions.push(`${cols.timeCol} >= $${values.length}::timestamptz`);
    }
    if (filters.endDate) {
      values.push(filters.endDate);
      conditions.push(`${cols.timeCol} <= $${values.length}::timestamptz`);
    }
  }

  async queryAuthenticationLogs(
    filters: LogQueryFilters,
    actor: AuthenticatedUser
  ): Promise<{ items: AuthLogRow[]; total: number; page: number; pageSize: number }> {
    const conditions: string[] = ['1=1'];
    const values: unknown[] = [];

    this.applyScopedClientFilter(actor, 'client_id', conditions, values);
    this.addCommonFilters(conditions, values, filters, {
      timeCol: 'event_time',
      clientCol: 'client_id',
      usernameCol: 'username_attempted',
      ipCol: 'source_ip'
    });
    if (filters.eventType) {
      values.push(filters.eventType);
      conditions.push(`event_type = $${values.length}`);
    }

    const where = conditions.join(' AND ');
    const countRes = await this.appPool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM audit.authentication_logs WHERE ${where}`,
      values
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const offset = (filters.page - 1) * filters.pageSize;
    values.push(filters.pageSize, offset);

    const rowsRes = await this.appPool.query<{
      id: string;
      event_time: Date;
      event_type: string;
      user_id: string | null;
      client_id: string | null;
      username_attempted: string;
      role_name: string | null;
      source_ip: string;
      user_agent: string;
      request_id: string;
      details: Record<string, unknown>;
    }>(
      `SELECT id::text, event_time, event_type, user_id, client_id, username_attempted,
              role_name, host(source_ip) AS source_ip, user_agent, request_id, details
       FROM audit.authentication_logs
       WHERE ${where}
       ORDER BY event_time DESC, id DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    return {
      total,
      page: filters.page,
      pageSize: filters.pageSize,
      items: rowsRes.rows.map((r) => ({
        id: Number(r.id),
        eventTime: r.event_time.toISOString(),
        eventType: r.event_type,
        userId: r.user_id,
        clientId: r.client_id,
        usernameAttempted: r.username_attempted,
        roleName: r.role_name,
        sourceIp: r.source_ip,
        userAgent: r.user_agent,
        requestId: r.request_id,
        details: r.details ?? {}
      }))
    };
  }

  async queryDownloadLogs(
    filters: LogQueryFilters,
    actor: AuthenticatedUser
  ): Promise<{ items: DownloadLogRow[]; total: number; page: number; pageSize: number }> {
    const conditions: string[] = ['1=1'];
    const values: unknown[] = [];

    this.applyScopedClientFilter(actor, 'client_id', conditions, values);
    this.addCommonFilters(conditions, values, filters, {
      timeCol: 'event_time',
      clientCol: 'client_id',
      usernameCol: 'username',
      ipCol: 'client_ip'
    });
    if (filters.status) {
      values.push(filters.status);
      conditions.push(`status = $${values.length}`);
    }
    if (filters.fileName) {
      values.push(`%${filters.fileName.trim()}%`);
      conditions.push(`file_name ILIKE $${values.length}`);
    }
    if (filters.folder) {
      values.push(`%${filters.folder.trim()}%`);
      conditions.push(`virtual_file_path ILIKE $${values.length}`);
    }

    const where = conditions.join(' AND ');
    const countRes = await this.appPool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM audit.download_logs WHERE ${where}`,
      values
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const offset = (filters.page - 1) * filters.pageSize;
    values.push(filters.pageSize, offset);

    const rowsRes = await this.appPool.query<{
      id: string;
      event_time: Date;
      download_session_id: string | null;
      client_id: string;
      username: string;
      file_name: string;
      virtual_file_path: string;
      file_size: string | null;
      range_header: string | null;
      bytes_transferred: string;
      status: DownloadLogRow['status'];
      failure_reason: string | null;
      requested_at: Date;
      started_at: Date | null;
      completed_at: Date | null;
      client_ip: string;
      request_id: string;
    }>(
      `SELECT id::text, event_time, download_session_id, client_id, username, file_name,
              virtual_file_path, file_size::text, range_header, bytes_transferred::text,
              status, failure_reason, requested_at, started_at, completed_at,
              host(client_ip) AS client_ip, request_id
       FROM audit.download_logs
       WHERE ${where}
       ORDER BY event_time DESC, id DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    return {
      total,
      page: filters.page,
      pageSize: filters.pageSize,
      items: rowsRes.rows.map((r) => ({
        id: Number(r.id),
        eventTime: r.event_time.toISOString(),
        downloadSessionId: r.download_session_id,
        clientId: r.client_id,
        username: r.username,
        fileName: r.file_name,
        virtualFilePath: r.virtual_file_path,
        fileSize: r.file_size !== null ? Number(r.file_size) : null,
        rangeHeader: r.range_header,
        bytesTransferred: Number(r.bytes_transferred),
        status: r.status,
        failureReason: r.failure_reason,
        requestedAt: r.requested_at.toISOString(),
        startedAt: r.started_at ? r.started_at.toISOString() : null,
        completedAt: r.completed_at ? r.completed_at.toISOString() : null,
        clientIp: r.client_ip,
        requestId: r.request_id
      }))
    };
  }

  async queryFileActivityLogs(
    filters: LogQueryFilters,
    actor: AuthenticatedUser
  ): Promise<{ items: FileActivityLogRow[]; total: number; page: number; pageSize: number }> {
    const conditions: string[] = ['1=1'];
    const values: unknown[] = [];

    this.applyScopedClientFilter(actor, 'client_id', conditions, values);
    this.addCommonFilters(conditions, values, filters, {
      timeCol: 'event_time',
      clientCol: 'client_id',
      usernameCol: 'username',
      ipCol: 'source_ip'
    });
    if (filters.activityType) {
      values.push(filters.activityType);
      conditions.push(`activity_type = $${values.length}`);
    }
    if (filters.status) {
      values.push(filters.status);
      conditions.push(`result = $${values.length}`);
    }
    if (filters.folder) {
      values.push(`%${filters.folder.trim()}%`);
      conditions.push(`virtual_path ILIKE $${values.length}`);
    }

    const where = conditions.join(' AND ');
    const countRes = await this.appPool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM audit.file_activity_logs WHERE ${where}`,
      values
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const offset = (filters.page - 1) * filters.pageSize;
    values.push(filters.pageSize, offset);

    const rowsRes = await this.appPool.query<{
      id: string;
      event_time: Date;
      activity_type: string;
      client_id: string | null;
      username: string;
      virtual_path: string | null;
      search_query: string | null;
      result: string;
      source_ip: string;
      request_id: string;
      metadata: Record<string, unknown>;
    }>(
      `SELECT id::text, event_time, activity_type, client_id, username, virtual_path,
              search_query, result, host(source_ip) AS source_ip, request_id, metadata
       FROM audit.file_activity_logs
       WHERE ${where}
       ORDER BY event_time DESC, id DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    return {
      total,
      page: filters.page,
      pageSize: filters.pageSize,
      items: rowsRes.rows.map((r) => ({
        id: Number(r.id),
        eventTime: r.event_time.toISOString(),
        activityType: r.activity_type,
        clientId: r.client_id,
        username: r.username,
        virtualPath: r.virtual_path,
        searchQuery: r.search_query,
        result: r.result,
        sourceIp: r.source_ip,
        requestId: r.request_id,
        metadata: r.metadata ?? {}
      }))
    };
  }

  async querySecurityEvents(
    filters: LogQueryFilters
  ): Promise<{ items: SecurityEventRow[]; total: number; page: number; pageSize: number }> {
    const conditions: string[] = ['1=1'];
    const values: unknown[] = [];

    this.addCommonFilters(conditions, values, filters, {
      timeCol: 'event_time',
      clientCol: 'client_id',
      usernameCol: 'username',
      ipCol: 'source_ip'
    });
    if (filters.severity) {
      values.push(filters.severity);
      conditions.push(`severity = $${values.length}`);
    }
    if (filters.eventType) {
      values.push(filters.eventType);
      conditions.push(`event_type = $${values.length}`);
    }

    const where = conditions.join(' AND ');
    const countRes = await this.appPool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM audit.security_events WHERE ${where}`,
      values
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const offset = (filters.page - 1) * filters.pageSize;
    values.push(filters.pageSize, offset);

    const rowsRes = await this.appPool.query<{
      id: string;
      event_time: Date;
      severity: string;
      event_type: string;
      user_id: string | null;
      client_id: string | null;
      username: string | null;
      source_ip: string;
      target_resource: string | null;
      request_id: string;
      details: Record<string, unknown>;
    }>(
      `SELECT id::text, event_time, severity, event_type, user_id, client_id, username,
              host(source_ip) AS source_ip, target_resource, request_id, details
       FROM audit.security_events
       WHERE ${where}
       ORDER BY event_time DESC, id DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    return {
      total,
      page: filters.page,
      pageSize: filters.pageSize,
      items: rowsRes.rows.map((r) => ({
        id: Number(r.id),
        eventTime: r.event_time.toISOString(),
        severity: r.severity,
        eventType: r.event_type,
        userId: r.user_id,
        clientId: r.client_id,
        username: r.username,
        sourceIp: r.source_ip,
        targetResource: r.target_resource,
        requestId: r.request_id,
        details: r.details ?? {}
      }))
    };
  }

  async queryAdminAuditLogs(
    filters: LogQueryFilters
  ): Promise<{ items: AdminAuditLogRow[]; total: number; page: number; pageSize: number }> {
    const conditions: string[] = ['1=1'];
    const values: unknown[] = [];

    this.addCommonFilters(conditions, values, filters, {
      timeCol: 'event_time',
      clientCol: 'affected_client_id',
      usernameCol: 'acting_username',
      ipCol: 'source_ip'
    });
    if (filters.adminUsername) {
      values.push(`%${filters.adminUsername.trim()}%`);
      conditions.push(`acting_username ILIKE $${values.length}`);
    }
    if (filters.action) {
      values.push(filters.action);
      conditions.push(`action = $${values.length}`);
    }
    if (filters.status) {
      values.push(filters.status);
      conditions.push(`result = $${values.length}`);
    }
    if (filters.folder) {
      values.push(`%${filters.folder.trim()}%`);
      conditions.push(`affected_resource ILIKE $${values.length}`);
    }

    const where = conditions.join(' AND ');
    const countRes = await this.auditPool.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM audit.admin_audit_logs WHERE ${where}`,
      values
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const offset = (filters.page - 1) * filters.pageSize;
    values.push(filters.pageSize, offset);

    const rowsRes = await this.auditPool.query<{
      seq_no: string;
      event_time: Date;
      acting_user_id: string;
      acting_username: string;
      acting_role: string;
      action: string;
      affected_client_id: string | null;
      affected_client_name: string | null;
      affected_resource: string;
      previous_value: unknown;
      new_value: unknown;
      source_ip: string;
      result: string;
      request_id: string;
      prev_hash: string;
      record_hash: string;
    }>(
      `SELECT seq_no::text, event_time, acting_user_id, acting_username, acting_role,
              action, affected_client_id, affected_client_name, affected_resource,
              previous_value, new_value, host(source_ip) AS source_ip, result,
              request_id, prev_hash, record_hash
       FROM audit.admin_audit_logs
       WHERE ${where}
       ORDER BY seq_no DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    return {
      total,
      page: filters.page,
      pageSize: filters.pageSize,
      items: rowsRes.rows.map((r) => ({
        seqNo: Number(r.seq_no),
        eventTime: r.event_time.toISOString(),
        actingUserId: r.acting_user_id,
        actingUsername: r.acting_username,
        actingRole: r.acting_role,
        action: r.action,
        affectedClientId: r.affected_client_id,
        affectedClientName: r.affected_client_name,
        affectedResource: r.affected_resource,
        previousValue: r.previous_value,
        newValue: r.new_value,
        sourceIp: r.source_ip,
        result: r.result,
        requestId: r.request_id,
        prevHash: r.prev_hash,
        recordHash: r.record_hash
      }))
    };
  }

  async exportCsv(
    exportType: ExportLogType,
    filters: Omit<LogQueryFilters, 'page' | 'pageSize'>,
    actor: AuthenticatedUser,
    meta: RequestMeta
  ): Promise<{ filename: string; csv: string }> {
    const queryFilters: LogQueryFilters = { ...filters, page: 1, pageSize: 5000 };
    let csv = '';

    switch (exportType) {
      case 'authentication': {
        const res = await this.queryAuthenticationLogs(queryFilters, actor);
        csv = toCsv(
          ['ID', 'UTC Timestamp', 'MYT Timestamp', 'Event Type', 'Username', 'Role', 'Source IP', 'Request ID'],
          res.items.map((r) => [
            r.id,
            r.eventTime,
            formatMalaysiaTimestamp(new Date(r.eventTime)),
            r.eventType,
            r.usernameAttempted,
            r.roleName,
            r.sourceIp,
            r.requestId
          ])
        );
        break;
      }
      case 'downloads': {
        const res = await this.queryDownloadLogs(queryFilters, actor);
        csv = toCsv(
          ['ID', 'UTC Timestamp', 'MYT Timestamp', 'Username', 'File Name', 'Virtual Path', 'Status', 'Bytes Transferred', 'File Size', 'Client IP', 'Failure Reason', 'Request ID'],
          res.items.map((r) => [
            r.id,
            r.eventTime,
            formatMalaysiaTimestamp(new Date(r.eventTime)),
            r.username,
            r.fileName,
            r.virtualFilePath,
            r.status,
            r.bytesTransferred,
            r.fileSize,
            r.clientIp,
            r.failureReason,
            r.requestId
          ])
        );
        break;
      }
      case 'file-activity': {
        const res = await this.queryFileActivityLogs(queryFilters, actor);
        csv = toCsv(
          ['ID', 'UTC Timestamp', 'MYT Timestamp', 'Activity Type', 'Username', 'Virtual Path', 'Search Query', 'Result', 'Source IP', 'Request ID'],
          res.items.map((r) => [
            r.id,
            r.eventTime,
            formatMalaysiaTimestamp(new Date(r.eventTime)),
            r.activityType,
            r.username,
            r.virtualPath,
            r.searchQuery,
            r.result,
            r.sourceIp,
            r.requestId
          ])
        );
        break;
      }
      case 'security-events': {
        const res = await this.querySecurityEvents(queryFilters);
        csv = toCsv(
          ['ID', 'UTC Timestamp', 'MYT Timestamp', 'Severity', 'Event Type', 'Username', 'Source IP', 'Target Resource', 'Request ID'],
          res.items.map((r) => [
            r.id,
            r.eventTime,
            formatMalaysiaTimestamp(new Date(r.eventTime)),
            r.severity,
            r.eventType,
            r.username,
            r.sourceIp,
            r.targetResource,
            r.requestId
          ])
        );
        break;
      }
      case 'audit-trail': {
        const res = await this.queryAdminAuditLogs(queryFilters);
        csv = toCsv(
          ['Seq No', 'UTC Timestamp', 'MYT Timestamp', 'Acting User', 'Role', 'Action', 'Affected Client', 'Resource', 'Result', 'Previous Value', 'New Value', 'Source IP', 'Record Hash'],
          res.items.map((r) => [
            r.seqNo,
            r.eventTime,
            formatMalaysiaTimestamp(new Date(r.eventTime)),
            r.actingUsername,
            r.actingRole,
            r.action,
            r.affectedClientName,
            r.affectedResource,
            r.result,
            r.previousValue,
            r.newValue,
            r.sourceIp,
            r.recordHash
          ])
        );
        break;
      }
      default:
        throw new DomainError('INVALID_EXPORT_TYPE', 'Unsupported export type.', 400);
    }

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'audit_report_exported',
      affectedResource: `export:${exportType}`,
      previousValue: null,
      newValue: { exportType, filters },
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return {
      filename: `bursabrowser-${exportType}-${stamp}.csv`,
      csv
    };
  }
}
