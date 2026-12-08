import crypto from 'node:crypto';
import type { Pool } from 'pg';

const AUDIT_CHAIN_LOCK_KEY = 918273645;
const GENESIS_HASH = '0'.repeat(64);
const SENSITIVE_KEYS = new Set([
  'password',
  'passwordhash',
  'password_hash',
  'token',
  'sessiontoken',
  'session_token',
  'csrfsecret',
  'csrf_secret',
  'secret'
]);

export interface AdminAuditInput {
  actingUserId: string;
  actingUsername: string;
  actingRole: string;
  action: string;
  affectedClientId?: string | null;
  affectedClientName?: string | null;
  affectedResource: string;
  previousValue?: unknown;
  newValue?: unknown;
  sourceIp: string;
  result: 'success' | 'failure' | 'denied';
  requestId: string;
}

export interface AuditChainVerificationResult {
  valid: boolean;
  totalChecked: number;
  brokenAtSeqNo: number | null;
  reason: string | null;
}

function sanitizeAndCanonicalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAndCanonicalize(item));
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = sanitizeAndCanonicalize((value as Record<string, unknown>)[key]);
      }
    }
    return out;
  }
  return value;
}

export function computeAuditRecordHash(params: {
  seqNo: number;
  eventTimeIso: string;
  actingUserId: string;
  actingUsername: string;
  actingRole: string;
  action: string;
  affectedClientId: string | null;
  affectedResource: string;
  previousValueJson: string;
  newValueJson: string;
  sourceIp: string;
  result: string;
  requestId: string;
  prevHash: string;
}): string {
  const payload = [
    String(params.seqNo),
    params.eventTimeIso,
    params.actingUserId,
    params.actingUsername,
    params.actingRole,
    params.action,
    params.affectedClientId ?? '',
    params.affectedResource,
    params.previousValueJson,
    params.newValueJson,
    params.sourceIp,
    params.result,
    params.requestId,
    params.prevHash
  ].join('|');

  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export class AuditService {
  constructor(private readonly auditPool: Pool) {}

  async recordAdminAction(input: AdminAuditInput): Promise<{ seqNo: number; recordHash: string }> {
    const client = await this.auditPool.connect();
    try {
      await client.query('BEGIN');
      // Serialize hash-chain appends globally across workers
      await client.query('SELECT pg_advisory_xact_lock($1)', [AUDIT_CHAIN_LOCK_KEY]);

      const prevRes = await client.query<{ seq_no: string; record_hash: string }>(
        `SELECT a.seq_no::text AS seq_no, a.record_hash
         FROM audit.admin_audit_logs a
         ORDER BY a.seq_no DESC
         LIMIT 1`
      );

      const prevRow = prevRes.rows[0];
      const nextSeqNo = prevRow ? Number(prevRow.seq_no) + 1 : 1;
      const prevHash = prevRow ? prevRow.record_hash : GENESIS_HASH;
      const eventTime = new Date();
      const eventTimeIso = eventTime.toISOString();

      const sanitizedPrev =
        input.previousValue === undefined ? null : sanitizeAndCanonicalize(input.previousValue);
      const sanitizedNew =
        input.newValue === undefined ? null : sanitizeAndCanonicalize(input.newValue);

      const prevJson = JSON.stringify(sanitizedPrev);
      const newJson = JSON.stringify(sanitizedNew);

      const recordHash = computeAuditRecordHash({
        seqNo: nextSeqNo,
        eventTimeIso,
        actingUserId: input.actingUserId,
        actingUsername: input.actingUsername,
        actingRole: input.actingRole,
        action: input.action,
        affectedClientId: input.affectedClientId ?? null,
        affectedResource: input.affectedResource,
        previousValueJson: prevJson,
        newValueJson: newJson,
        sourceIp: input.sourceIp,
        result: input.result,
        requestId: input.requestId,
        prevHash
      });

      await client.query(
        `INSERT INTO audit.admin_audit_logs (
          seq_no, event_time, acting_user_id, acting_username, acting_role,
          action, affected_client_id, affected_client_name, affected_resource,
          previous_value, new_value, source_ip, result, request_id,
          prev_hash, record_hash
        ) VALUES (
          $1, $2::timestamptz, $3::uuid, $4, $5,
          $6, $7::uuid, $8, $9,
          $10::jsonb, $11::jsonb, $12::inet, $13, $14::uuid,
          $15, $16
        )`,
        [
          nextSeqNo,
          eventTimeIso,
          input.actingUserId,
          input.actingUsername,
          input.actingRole,
          input.action,
          input.affectedClientId ?? null,
          input.affectedClientName ?? null,
          input.affectedResource,
          sanitizedPrev === null ? null : prevJson,
          sanitizedNew === null ? null : newJson,
          input.sourceIp,
          input.result,
          input.requestId,
          prevHash,
          recordHash
        ]
      );

      await client.query('COMMIT');
      return { seqNo: nextSeqNo, recordHash };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async verifyHashChain(): Promise<AuditChainVerificationResult> {
    const res = await this.auditPool.query<{
      seq_no: string;
      event_time: Date;
      acting_user_id: string;
      acting_username: string;
      acting_role: string;
      action: string;
      affected_client_id: string | null;
      affected_resource: string;
      previous_value: unknown;
      new_value: unknown;
      source_ip: string;
      result: string;
      request_id: string;
      prev_hash: string;
      record_hash: string;
    }>(
      `SELECT a.seq_no::text AS seq_no, a.event_time, a.acting_user_id, a.acting_username, a.acting_role,
              a.action, a.affected_client_id, a.affected_resource, a.previous_value, a.new_value,
              host(a.source_ip) AS source_ip, a.result, a.request_id, a.prev_hash, a.record_hash
       FROM audit.admin_audit_logs a
       ORDER BY a.seq_no ASC`
    );

    let expectedSeq = 1;
    let expectedPrevHash = GENESIS_HASH;

    for (const row of res.rows) {
      const seqNo = Number(row.seq_no);
      if (seqNo !== expectedSeq) {
        return {
          valid: false,
          totalChecked: expectedSeq - 1,
          brokenAtSeqNo: seqNo,
          reason: `Sequence gap detected: expected ${expectedSeq}, found ${seqNo}`
        };
      }

      if (row.prev_hash !== expectedPrevHash) {
        return {
          valid: false,
          totalChecked: expectedSeq - 1,
          brokenAtSeqNo: seqNo,
          reason: `prev_hash mismatch at seq_no ${seqNo}`
        };
      }

      const expectedHash = computeAuditRecordHash({
        seqNo,
        eventTimeIso: new Date(row.event_time).toISOString(),
        actingUserId: row.acting_user_id,
        actingUsername: row.acting_username,
        actingRole: row.acting_role,
        action: row.action,
        affectedClientId: row.affected_client_id,
        affectedResource: row.affected_resource,
        previousValueJson: JSON.stringify(
          row.previous_value === null ? null : sanitizeAndCanonicalize(row.previous_value)
        ),
        newValueJson: JSON.stringify(
          row.new_value === null ? null : sanitizeAndCanonicalize(row.new_value)
        ),
        sourceIp: row.source_ip,
        result: row.result,
        requestId: row.request_id,
        prevHash: row.prev_hash
      });

      if (row.record_hash !== expectedHash) {
        return {
          valid: false,
          totalChecked: expectedSeq - 1,
          brokenAtSeqNo: seqNo,
          reason: `record_hash mismatch at seq_no ${seqNo}`
        };
      }

      expectedSeq += 1;
      expectedPrevHash = row.record_hash;
    }

    return {
      valid: true,
      totalChecked: res.rows.length,
      brokenAtSeqNo: null,
      reason: null
    };
  }
}
