import type { Pool } from 'pg';
import type { DownloadStatus } from '@bursabrowser/shared';

export type AuthLogEventType =
  | 'login_success'
  | 'login_failed'
  | 'logout'
  | 'password_changed'
  | 'password_reset'
  | 'account_locked'
  | 'account_suspended'
  | 'session_expired'
  | 'session_revoked';

export type FileActivityType =
  | 'folder_opened'
  | 'folder_listed'
  | 'file_details_viewed'
  | 'file_searched'
  | 'download_requested'
  | 'download_started'
  | 'download_completed'
  | 'download_interrupted'
  | 'unauthorized_access'
  | 'hidden_folder_attempt'
  | 'disabled_folder_attempt';

export type SecuritySeverity = 'low' | 'medium' | 'high' | 'critical';

export interface AuthLogInput {
  eventType: AuthLogEventType;
  userId?: string | null;
  clientId?: string | null;
  usernameAttempted: string;
  roleName?: string | null;
  sessionId?: string | null;
  sourceIp: string;
  userAgent: string;
  requestId: string;
  details?: Record<string, unknown>;
}

export interface FileActivityInput {
  activityType: FileActivityType;
  clientId?: string | null;
  userId?: string | null;
  username: string;
  virtualPath?: string | null;
  targetRepoRelPath?: string | null;
  searchQuery?: string | null;
  result: 'allowed' | 'denied' | 'error';
  sourceIp: string;
  userAgent: string;
  sessionId?: string | null;
  requestId: string;
  metadata?: Record<string, unknown>;
}

export interface DownloadLogInput {
  downloadSessionId?: string | null;
  clientId: string;
  userId: string;
  username: string;
  fileName: string;
  virtualFilePath: string;
  repoRelPath: string;
  fileSize?: number | null;
  rangeHeader?: string | null;
  bytesTransferred?: number;
  status: DownloadStatus;
  failureReason?: string | null;
  requestedAt: Date;
  startedAt?: Date | null;
  completedAt?: Date | null;
  clientIp: string;
  userAgent: string;
  sessionId: string;
  requestId: string;
}

export interface SecurityEventInput {
  severity: SecuritySeverity;
  eventType: string;
  userId?: string | null;
  clientId?: string | null;
  username?: string | null;
  sourceIp: string;
  userAgent?: string | null;
  targetResource?: string | null;
  requestId: string;
  details?: Record<string, unknown>;
}

export class LoggingService {
  constructor(private readonly appPool: Pool) {}

  async logAuth(input: AuthLogInput): Promise<void> {
    await this.appPool.query(
      `INSERT INTO audit.authentication_logs (
        event_type, user_id, client_id, username_attempted, role_name,
        session_id, source_ip, user_agent, request_id, details
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::inet, $8, $9::uuid, $10::jsonb)`,
      [
        input.eventType,
        input.userId ?? null,
        input.clientId ?? null,
        input.usernameAttempted,
        input.roleName ?? null,
        input.sessionId ?? null,
        input.sourceIp,
        input.userAgent,
        input.requestId,
        JSON.stringify(input.details ?? {})
      ]
    );
  }

  async logFileActivity(input: FileActivityInput): Promise<void> {
    await this.appPool.query(
      `INSERT INTO audit.file_activity_logs (
        activity_type, client_id, user_id, username, virtual_path,
        target_repo_rel_path, search_query, result, source_ip, user_agent,
        session_id, request_id, metadata
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::inet, $10, $11, $12::uuid, $13::jsonb)`,
      [
        input.activityType,
        input.clientId ?? null,
        input.userId ?? null,
        input.username,
        input.virtualPath ?? null,
        input.targetRepoRelPath ?? null,
        input.searchQuery ?? null,
        input.result,
        input.sourceIp,
        input.userAgent,
        input.sessionId ?? null,
        input.requestId,
        JSON.stringify(input.metadata ?? {})
      ]
    );
  }

  async logDownload(input: DownloadLogInput): Promise<void> {
    await this.appPool.query(
      `INSERT INTO audit.download_logs (
        download_session_id, client_id, user_id, username, file_name,
        virtual_file_path, repo_rel_path, file_size, range_header,
        bytes_transferred, status, failure_reason, requested_at, started_at,
        completed_at, client_ip, user_agent, session_id, request_id
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9,
        $10, $11, $12, $13, $14,
        $15, $16::inet, $17, $18, $19::uuid
      )`,
      [
        input.downloadSessionId ?? null,
        input.clientId,
        input.userId,
        input.username,
        input.fileName,
        input.virtualFilePath,
        input.repoRelPath,
        input.fileSize ?? null,
        input.rangeHeader ?? null,
        input.bytesTransferred ?? 0,
        input.status,
        input.failureReason ?? null,
        input.requestedAt,
        input.startedAt ?? null,
        input.completedAt ?? null,
        input.clientIp,
        input.userAgent,
        input.sessionId,
        input.requestId
      ]
    );
  }

  async logSecurityEvent(input: SecurityEventInput): Promise<void> {
    await this.appPool.query(
      `INSERT INTO audit.security_events (
        severity, event_type, user_id, client_id, username,
        source_ip, user_agent, target_resource, request_id, details
      ) VALUES ($1, $2, $3, $4, $5, $6::inet, $7, $8, $9::uuid, $10::jsonb)`,
      [
        input.severity,
        input.eventType,
        input.userId ?? null,
        input.clientId ?? null,
        input.username ?? null,
        input.sourceIp,
        input.userAgent ?? null,
        input.targetResource ?? null,
        input.requestId,
        JSON.stringify(input.details ?? {})
      ]
    );
  }
}
