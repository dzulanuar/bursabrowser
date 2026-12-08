import crypto from 'node:crypto';
import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import { z } from 'zod';
import type {
  AuthenticatedUser,
  DeployPortsConfig,
  ServerDirectoryBrowseResponse,
  ServerDirectoryEntry,
  SystemBranding,
  SystemSettingRow
} from '@bursabrowser/shared';
import type { RequestMeta } from './auth.service.js';
import type { AuditService } from './audit.service.js';
import { DomainError } from './errors.js';

export const DEFAULT_SYSTEM_NAME = 'BursaBrowser';
export const DEFAULT_DEPLOY_APP_PORT = 3000;
export const DEFAULT_DEPLOY_HTTPS_PORT = 443;
export const DEFAULT_DEPLOY_HTTP_PORT = 80;
export const MAX_SYSTEM_IMAGE_BYTES = 512 * 1024; // 512 KiB

const DATA_URL_RE =
  /^data:image\/(png|jpeg|jpg|webp|gif|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,([A-Za-z0-9+/=]+)$/;

export interface ParsedSystemImage {
  mimeType: string;
  buffer: Buffer;
}

/**
 * Validates a base64 image data URI against supported MIME types, byte size limits,
 * magic-byte signatures, and basic active-content checks for SVG.
 */
export function parseSystemImageDataUrl(raw: string): ParsedSystemImage | null {
  const match = DATA_URL_RE.exec(raw);
  if (!match) return null;

  const subtype = match[1]!;
  const base64 = match[2]!;
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_SYSTEM_IMAGE_BYTES) {
    return null;
  }

  let mimeType = `image/${subtype}`;
  if (subtype === 'jpg') {
    mimeType = 'image/jpeg';
  }

  if (subtype === 'png') {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (buffer.byteLength < sig.length || !sig.every((b, idx) => buffer[idx] === b)) {
      return null;
    }
  } else if (subtype === 'jpeg' || subtype === 'jpg') {
    if (buffer.byteLength < 3 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
      return null;
    }
  } else if (subtype === 'gif') {
    const header = buffer.subarray(0, 6).toString('ascii');
    if (header !== 'GIF87a' && header !== 'GIF89a') {
      return null;
    }
  } else if (subtype === 'webp') {
    if (
      buffer.byteLength < 12 ||
      buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      buffer.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      return null;
    }
  } else if (subtype === 'x-icon' || subtype === 'vnd.microsoft.icon') {
    if (
      buffer.byteLength < 4 ||
      buffer[0] !== 0x00 ||
      buffer[1] !== 0x00 ||
      (buffer[2] !== 0x01 && buffer[2] !== 0x02) ||
      buffer[3] !== 0x00
    ) {
      return null;
    }
  } else if (subtype === 'svg+xml') {
    const text = buffer.toString('utf8').trimStart();
    if (!text.startsWith('<svg') && !text.startsWith('<?xml')) {
      return null;
    }
    const dangerousPatterns = [
      /<script\b/i,
      /<foreignObject\b/i,
      /\bon[a-z]+\s*=/i,
      /javascript\s*:/i,
      /data\s*:\s*text\/html/i
    ];
    if (dangerousPatterns.some((re) => re.test(text))) {
      return null;
    }
  }

  return { mimeType, buffer };
}

const SETTING_VALIDATORS: Record<string, z.ZodTypeAny> = {
  session_ttl_minutes: z.number().int().min(5).max(10080),
  session_idle_minutes: z.number().int().min(1).max(1440),
  max_failed_login_attempts: z.number().int().min(1).max(50),
  account_lockout_minutes: z.number().int().min(1).max(1440),
  password_min_length: z.number().int().min(8).max(128),
  file_settle_ms: z.number().int().min(0).max(300000),
  audit_retention_days: z.number().int().min(30).max(36500),
  display_timezone: z.enum(['Asia/Kuala_Lumpur', 'UTC']),
  download_session_ttl_minutes: z.number().int().min(1).max(1440),
  system_name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine((v) => !/[\r\n\t\0]/.test(v)),
  system_image: z.union([
    z.null(),
    z.string().refine((v) => parseSystemImageDataUrl(v) !== null)
  ]),
  deploy_app_port: z.number().int().min(1).max(65535),
  deploy_https_port: z.number().int().min(1).max(65535),
  deploy_http_port: z.number().int().min(1).max(65535),
  repo_root: z.union([
    z.null(),
    z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .refine((v) => !/[\x00-\x1f\x7f]/.test(v))
  ])
};

const SETTING_DESCRIPTIONS: Record<string, string> = {
  session_ttl_minutes: 'Maximum absolute session lifetime in minutes',
  session_idle_minutes: 'Session idle expiration timeout in minutes',
  max_failed_login_attempts: 'Consecutive failed login attempts before temporary lockout',
  account_lockout_minutes: 'Account lockout duration in minutes',
  password_min_length: 'Minimum required password length',
  file_settle_ms: 'Quiescence window in milliseconds before newly written files are downloadable',
  audit_retention_days: 'Recommended retention horizon in days (7 years) for archived audit logs',
  display_timezone: 'Default UI and CSV display timezone (storage always remains UTC)',
  download_session_ttl_minutes: 'Download session token expiration lifetime in minutes',
  system_name:
    'Display name of the platform shown on login, admin portal, client portal, and browser title',
  system_image:
    'Custom system logo image (validated data URI) shown in portal headers, login screen, and favicon',
  deploy_app_port:
    'Internal Node.js/Fastify HTTP application listening port (takes effect on service restart)',
  deploy_https_port: 'External HTTPS port for TLS reverse proxy (Caddy/IIS) and firewall rules',
  deploy_http_port: 'External HTTP port for reverse proxy / HTTPS redirect',
  repo_root:
    'Custom physical repository root folder path overriding REPO_ROOT from environment configuration (null uses .env REPO_ROOT)'
};

const IGNORED_PICKER_DIRS = new Set(['$recycle.bin', 'system volume information']);

function isValidAbsoluteHostPath(trimmed: string): boolean {
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  }
  return path.isAbsolute(trimmed);
}

async function validateAndNormalizeRepoRoot(rawPath: string): Promise<string> {
  const trimmed = rawPath.trim();
  if (!isValidAbsoluteHostPath(trimmed)) {
    throw new DomainError(
      'INVALID_SETTING_VALUE',
      'Root folder must be a valid absolute directory path (for example C:\\Ftp Services or /srv/ftp).',
      400
    );
  }

  const normalized = path.resolve(trimmed);
  let stats: fs.Stats;
  try {
    stats = await fsp.stat(normalized);
  } catch {
    throw new DomainError(
      'INVALID_SETTING_VALUE',
      `Root folder "${normalized}" does not exist or cannot be accessed on the server.`,
      400
    );
  }

  if (!stats.isDirectory()) {
    throw new DomainError(
      'INVALID_SETTING_VALUE',
      `Root folder "${normalized}" is not a directory.`,
      400
    );
  }

  try {
    const dir = await fsp.opendir(normalized);
    await dir.close();
  } catch {
    throw new DomainError(
      'INVALID_SETTING_VALUE',
      `Root folder "${normalized}" is not readable by the server process.`,
      400
    );
  }

  return normalized;
}

function summarizeForAudit(key: string, value: unknown): unknown {
  if (key !== 'system_image') {
    return value;
  }
  if (typeof value !== 'string') {
    return null;
  }
  const parsed = parseSystemImageDataUrl(value);
  if (!parsed) {
    return { configured: true };
  }
  return {
    mimeType: parsed.mimeType,
    bytes: parsed.buffer.byteLength,
    sha256: crypto.createHash('sha256').update(parsed.buffer).digest('hex')
  };
}

function parsePortValue(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

export class SettingsService {
  constructor(
    private readonly appPool: Pool,
    private readonly auditService: AuditService,
    private readonly onRepoRootChanged?: (newOverride: string | null) => Promise<void> | void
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

  async getPublicBranding(): Promise<SystemBranding> {
    const res = await this.appPool.query<{
      key: string;
      value: unknown;
      updated_at: Date;
    }>(
      `SELECT key, value, updated_at
       FROM app.system_settings
       WHERE key IN ('system_name', 'system_image')`
    );

    let systemName = DEFAULT_SYSTEM_NAME;
    let hasCustomImage = false;
    let imageUpdatedAt: string | null = null;
    let latestUpdatedAt: Date | null = null;

    for (const row of res.rows) {
      if (!latestUpdatedAt || row.updated_at > latestUpdatedAt) {
        latestUpdatedAt = row.updated_at;
      }
      if (row.key === 'system_name' && typeof row.value === 'string' && row.value.trim()) {
        systemName = row.value.trim();
      } else if (row.key === 'system_image' && typeof row.value === 'string') {
        if (parseSystemImageDataUrl(row.value) !== null) {
          hasCustomImage = true;
          imageUpdatedAt = row.updated_at.toISOString();
        }
      }
    }

    return {
      systemName,
      hasCustomImage,
      systemImageUrl:
        hasCustomImage && imageUpdatedAt
          ? `/api/v1/system/image?v=${encodeURIComponent(imageUpdatedAt)}`
          : null,
      updatedAt: latestUpdatedAt ? latestUpdatedAt.toISOString() : null
    };
  }

  async getSystemImageBinary(): Promise<(ParsedSystemImage & { updatedAt: string }) | null> {
    const res = await this.appPool.query<{ value: unknown; updated_at: Date }>(
      `SELECT value, updated_at
       FROM app.system_settings
       WHERE key = 'system_image'
       LIMIT 1`
    );
    const row = res.rows[0];
    if (!row || typeof row.value !== 'string') {
      return null;
    }
    const parsed = parseSystemImageDataUrl(row.value);
    if (!parsed) {
      return null;
    }
    return {
      ...parsed,
      updatedAt: row.updated_at.toISOString()
    };
  }

  async getDeployPorts(fallbackAppPort = DEFAULT_DEPLOY_APP_PORT): Promise<DeployPortsConfig> {
    const res = await this.appPool.query<{ key: string; value: unknown }>(
      `SELECT key, value
       FROM app.system_settings
       WHERE key IN ('deploy_app_port', 'deploy_https_port', 'deploy_http_port')`
    );

    const map = new Map<string, unknown>();
    for (const row of res.rows) {
      map.set(row.key, row.value);
    }

    return {
      appPort: parsePortValue(map.get('deploy_app_port'), fallbackAppPort),
      httpsPort: parsePortValue(map.get('deploy_https_port'), DEFAULT_DEPLOY_HTTPS_PORT),
      httpPort: parsePortValue(map.get('deploy_http_port'), DEFAULT_DEPLOY_HTTP_PORT)
    };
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
        const message =
          key === 'system_image'
            ? 'Invalid system image. Upload a valid PNG, JPEG, WebP, GIF, ICO, or sanitized SVG image up to 512 KB.'
            : key === 'system_name'
              ? 'System name must be 1 to 80 characters without control characters.'
              : key === 'repo_root'
                ? 'Root folder must be a non-empty absolute directory path or null to use the .env default.'
                : `Invalid value for setting "${key}".`;
        throw new DomainError('INVALID_SETTING_VALUE', message, 400);
      }
      validated[key] = parsed.data;
    }

    if (typeof validated.repo_root === 'string') {
      validated.repo_root = await validateAndNormalizeRepoRoot(validated.repo_root);
    }

    if (
      keyInObject('deploy_app_port', validated) ||
      keyInObject('deploy_https_port', validated) ||
      keyInObject('deploy_http_port', validated)
    ) {
      const currentPorts = await this.getDeployPorts();
      const nextAppPort = keyInObject('deploy_app_port', validated)
        ? Number(validated.deploy_app_port)
        : currentPorts.appPort;
      const nextHttpsPort = keyInObject('deploy_https_port', validated)
        ? Number(validated.deploy_https_port)
        : currentPorts.httpsPort;
      const nextHttpPort = keyInObject('deploy_http_port', validated)
        ? Number(validated.deploy_http_port)
        : currentPorts.httpPort;

      if (new Set([nextAppPort, nextHttpsPort, nextHttpPort]).size !== 3) {
        throw new DomainError(
          'INVALID_SETTING_VALUE',
          'Deploy ports (App, HTTPS, and HTTP) must all be distinct port numbers.',
          400
        );
      }
    }

    const previousList = await this.listSettings();
    const prevMap: Record<string, unknown> = {};
    const auditPrevMap: Record<string, unknown> = {};
    const auditNewMap: Record<string, unknown> = {};

    for (const row of previousList) {
      if (keyInObject(row.key, validated)) {
        prevMap[row.key] = row.value;
        auditPrevMap[row.key] = summarizeForAudit(row.key, row.value);
      }
    }
    for (const [k, v] of Object.entries(validated)) {
      auditNewMap[k] = summarizeForAudit(k, v);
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
          [
            key,
            JSON.stringify(val),
            SETTING_DESCRIPTIONS[key] ?? `Configured setting ${key}`,
            actor.id
          ]
        );
      }
      await dbClient.query('COMMIT');
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }

    if (keyInObject('repo_root', validated) && this.onRepoRootChanged) {
      await this.onRepoRootChanged(validated.repo_root as string | null);
    }

    await this.auditService.recordAdminAction({
      actingUserId: actor.id,
      actingUsername: actor.username,
      actingRole: actor.role,
      action: 'config_changed',
      affectedResource: 'system_settings',
      previousValue: auditPrevMap,
      newValue: auditNewMap,
      sourceIp: meta.sourceIp,
      result: 'success',
      requestId: meta.requestId
    });

    return this.listSettings();
  }

  /**
   * Read-only host directory browser exclusively for Super Admins choosing the repository root.
   */
  async browseServerDirectories(rawPath?: string): Promise<ServerDirectoryBrowseResponse> {
    const platform: 'win32' | 'posix' = process.platform === 'win32' ? 'win32' : 'posix';
    const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';

    if (!trimmed) {
      if (platform === 'win32') {
        const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
        const checks = await Promise.all(
          letters.map(async (letter) => {
            const drive = `${letter}:\\`;
            try {
              const st = await fsp.stat(drive);
              return st.isDirectory() ? { name: drive, path: drive } : null;
            } catch {
              return null;
            }
          })
        );
        return {
          currentPath: null,
          parentPath: null,
          platform,
          directories: checks.filter((d): d is ServerDirectoryEntry => d !== null)
        };
      }
      return this.browseServerDirectories('/');
    }

    if (!isValidAbsoluteHostPath(trimmed)) {
      throw new DomainError(
        'INVALID_PATH',
        'Directory path must be a valid absolute path.',
        400
      );
    }

    const resolved = path.resolve(trimmed);
    let stats: fs.Stats;
    try {
      stats = await fsp.stat(resolved);
    } catch {
      throw new DomainError('NOT_FOUND', `Directory "${resolved}" does not exist.`, 404);
    }
    if (!stats.isDirectory()) {
      throw new DomainError('INVALID_PATH', `"${resolved}" is not a directory.`, 400);
    }

    let dir: fs.Dir;
    try {
      dir = await fsp.opendir(resolved);
    } catch {
      throw new DomainError(
        'DIRECTORY_UNREADABLE',
        `Directory "${resolved}" is not readable by the server process.`,
        403
      );
    }

    const directories: ServerDirectoryEntry[] = [];
    try {
      for await (const entry of dir) {
        if (IGNORED_PICKER_DIRS.has(entry.name.toLowerCase())) continue;
        const childPath = path.join(resolved, entry.name);
        try {
          const lst = await fsp.lstat(childPath);
          if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
          directories.push({ name: entry.name, path: childPath });
        } catch {
          // Skip inaccessible entries
        }
      }
    } finally {
      await dir.close().catch(() => {});
    }

    directories.sort((a, b) => a.name.localeCompare(b.name));

    const parsed = path.parse(resolved);
    const isFsRoot =
      platform === 'win32'
        ? resolved.toLowerCase() === parsed.root.toLowerCase()
        : resolved === parsed.root;
    const parentPath = isFsRoot ? null : path.dirname(resolved);

    return {
      currentPath: resolved,
      parentPath,
      platform,
      directories
    };
  }
}

function keyInObject(key: string, obj: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
