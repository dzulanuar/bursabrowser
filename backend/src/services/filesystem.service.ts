import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import type { AppConfig } from '../config/env.js';

const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9'
]);

const IGNORED_SYSTEM_DIRS = new Set(['$recycle.bin', 'system volume information']);

export class PathSecurityError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly securityEventType: string = 'path_traversal_attempt'
  ) {
    super(message);
    this.name = 'PathSecurityError';
  }
}

export interface DiscoveredFolder {
  repoRelPath: string;
  parentRelPath: string | null;
  name: string;
  depth: number;
}

export interface SafeResolvedPath {
  absPath: string;
  canonicalRelPath: string;
  stats: fs.Stats;
}

export interface FileEntryInfo {
  name: string;
  extension: string;
  repoRelPath: string;
  size: number;
  mtimeMs: number;
  modifiedAt: string;
  isIgnoredTemp: boolean;
  isReadyForDownload: boolean;
  inProgressReason: string | null;
}

export interface DirectoryListingResult {
  subfolders: Array<{ name: string; repoRelPath: string }>;
  files: FileEntryInfo[];
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function isSamePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isChildPath(parentReal: string, childReal: string): boolean {
  const expectedDir = path.dirname(childReal);
  return isSamePath(parentReal, expectedDir);
}

function realpathNative(targetPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    fs.realpath.native(targetPath, (err, resolved) => {
      if (err) reject(err);
      else resolve(resolved);
    });
  });
}

export class FilesystemService {
  private readonly ignoredPatterns: RegExp[];
  private overrideRepoRoot: string | null = null;
  private repoRootLoadedFromDb = false;

  constructor(
    private readonly cfg: AppConfig,
    private readonly appPool?: Pool
  ) {
    this.ignoredPatterns = cfg.IGNORED_FILE_PATTERNS.split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map(globToRegex);
  }

  get repoRoot(): string {
    return this.overrideRepoRoot ?? this.cfg.REPO_ROOT;
  }

  setRepoRootOverride(nextRoot: string | null): void {
    const trimmed = typeof nextRoot === 'string' ? nextRoot.trim() : '';
    this.overrideRepoRoot = trimmed ? trimmed : null;
    this.repoRootLoadedFromDb = true;
  }

  async refreshRepoRoot(): Promise<string> {
    if (this.appPool) {
      try {
        const res = await this.appPool.query<{ value: unknown }>(
          `SELECT value FROM app.system_settings WHERE key = 'repo_root' LIMIT 1`
        );
        const val = res.rows[0]?.value;
        this.overrideRepoRoot = typeof val === 'string' && val.trim() ? val.trim() : null;
      } catch {
        // Fall back to configured REPO_ROOT if settings table is temporarily unavailable
      }
    }
    this.repoRootLoadedFromDb = true;
    return this.repoRoot;
  }

  async getEffectiveRepoRoot(): Promise<string> {
    if (this.appPool && !this.repoRootLoadedFromDb) {
      await this.refreshRepoRoot();
    }
    return this.repoRoot;
  }

  async isRepoRootReadable(): Promise<boolean> {
    const root = await this.getEffectiveRepoRoot();
    try {
      await fsp.access(root, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  isIgnoredTempFileName(fileName: string): boolean {
    return this.ignoredPatterns.some((rx) => rx.test(fileName));
  }

  /**
   * Validates and normalizes a repository-relative path strictly, rejecting any traversal,
   * encoded separators, Windows drive letters, ADS colons, reserved names, or trailing dots/spaces.
   */
  normalizeRelativePath(rawPath: string, options: { allowEmpty?: boolean } = {}): string {
    if (typeof rawPath !== 'string') {
      throw new PathSecurityError('INVALID_PATH', 'Path must be a string.');
    }

    if (rawPath.includes('\0') || /[\x00-\x1f]/.test(rawPath)) {
      throw new PathSecurityError('INVALID_PATH', 'Control characters are forbidden in paths.');
    }

    // Reject encoded traversal / separator smuggling
    if (/%2e|%2f|%5c/i.test(rawPath)) {
      throw new PathSecurityError('PATH_TRAVERSAL', 'Encoded path traversal sequences are forbidden.');
    }

    // Reject backslashes, colons (drive letters & NTFS Alternate Data Streams), or UNC prefixes
    if (rawPath.includes('\\') || rawPath.includes(':')) {
      throw new PathSecurityError('PATH_TRAVERSAL', 'Physical path syntax is forbidden.');
    }

    const trimmed = rawPath.replace(/^\/+|\/+$/g, '');
    if (!trimmed) {
      if (options.allowEmpty) return '';
      throw new PathSecurityError('INVALID_PATH', 'Path cannot be empty.');
    }

    const segments = trimmed.split('/');
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') {
        throw new PathSecurityError('PATH_TRAVERSAL', 'Relative traversal segments are forbidden.');
      }
      // Reject Windows trailing dot/space ambiguity exploits
      if (seg.endsWith('.') || seg.endsWith(' ')) {
        throw new PathSecurityError('PATH_TRAVERSAL', 'Trailing dots or spaces in path segments are forbidden.');
      }
      const baseName = seg.split('.')[0]?.toUpperCase() ?? '';
      if (WINDOWS_RESERVED_NAMES.has(baseName)) {
        throw new PathSecurityError('INVALID_PATH', 'Reserved device name in path.');
      }
    }

    return segments.join('/');
  }

  private async getRepoRootReal(): Promise<string> {
    const root = await this.getEffectiveRepoRoot();
    try {
      return await realpathNative(root);
    } catch {
      throw new PathSecurityError(
        'REPO_UNAVAILABLE',
        'File repository root is currently unavailable.',
        'repository_unavailable'
      );
    }
  }

  /**
   * Resolves a normalized relative path safely inside REPO_ROOT while rejecting
   * symbolic links, NTFS junctions, and reparse points at EVERY path segment.
   */
  async resolveSafePath(
    rawRelPath: string,
    expectedKind?: 'dir' | 'file'
  ): Promise<SafeResolvedPath> {
    const normalized = this.normalizeRelativePath(rawRelPath, { allowEmpty: expectedKind === 'dir' });
    const rootReal = await this.getRepoRootReal();

    if (!normalized) {
      const rootStats = await fsp.stat(rootReal);
      return { absPath: rootReal, canonicalRelPath: '', stats: rootStats };
    }

    const segments = normalized.split('/');
    let currentReal = rootReal;
    const canonicalSegments: string[] = [];

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const candidate = path.join(currentReal, seg);

      let lst: fs.Stats;
      try {
        lst = await fsp.lstat(candidate);
      } catch {
        throw new PathSecurityError('NOT_FOUND', 'Target path does not exist.', 'missing_path_probe');
      }

      if (lst.isSymbolicLink()) {
        throw new PathSecurityError(
          'SYMLINK_BLOCKED',
          'Symbolic links are not permitted in repository paths.',
          'symlink_reparse_blocked'
        );
      }

      let resolvedReal: string;
      try {
        resolvedReal = await realpathNative(candidate);
      } catch {
        throw new PathSecurityError('NOT_FOUND', 'Target path cannot be resolved.', 'missing_path_probe');
      }

      // If realpath jumped to a different parent or outside rootReal, it is an NTFS junction/reparse point
      if (!isChildPath(currentReal, resolvedReal)) {
        throw new PathSecurityError(
          'REPARSE_POINT_BLOCKED',
          'Directory junctions and reparse points are not permitted.',
          'symlink_reparse_blocked'
        );
      }

      const relFromRoot = path.relative(rootReal, resolvedReal);
      if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
        throw new PathSecurityError(
          'PATH_BOUNDARY_VIOLATION',
          'Resolved path escapes repository boundary.',
          'path_traversal_attempt'
        );
      }

      const actualName = path.basename(resolvedReal);
      canonicalSegments.push(actualName);
      currentReal = resolvedReal;

      if (i < segments.length - 1 && !lst.isDirectory()) {
        throw new PathSecurityError('NOT_A_DIRECTORY', 'Intermediate segment is not a directory.');
      }
      if (i === segments.length - 1) {
        if (expectedKind === 'dir' && !lst.isDirectory()) {
          throw new PathSecurityError('NOT_A_DIRECTORY', 'Target is not a directory.');
        }
        if (expectedKind === 'file' && !lst.isFile()) {
          throw new PathSecurityError('NOT_A_FILE', 'Target is not a regular file.');
        }
        return {
          absPath: currentReal,
          canonicalRelPath: canonicalSegments.join('/'),
          stats: lst
        };
      }
    }

    throw new PathSecurityError('INVALID_PATH', 'Failed to resolve path.');
  }

  /**
   * Checks whether a file is safe to expose/download (not temp pattern, settled mtime, not exclusively locked).
   */
  async evaluateFileReadiness(
    absFilePath: string,
    fileName: string,
    stats: fs.Stats,
    fileSettleMsOverride?: number
  ): Promise<{ isIgnoredTemp: boolean; isReadyForDownload: boolean; inProgressReason: string | null }> {
    if (this.isIgnoredTempFileName(fileName)) {
      return {
        isIgnoredTemp: true,
        isReadyForDownload: false,
        inProgressReason: 'TEMPORARY_FILE'
      };
    }

    const settleMs = fileSettleMsOverride ?? this.cfg.FILE_SETTLE_MS;
    const ageMs = Date.now() - stats.mtimeMs;
    if (settleMs > 0 && ageMs < settleMs) {
      return {
        isIgnoredTemp: false,
        isReadyForDownload: false,
        inProgressReason: 'RECENTLY_MODIFIED_SETTLE_WAIT'
      };
    }

    // Non-exclusive read-only probe: detects Windows exclusive writer locks without locking writers
    try {
      const handle = await fsp.open(absFilePath, 'r');
      await handle.close();
      return {
        isIgnoredTemp: false,
        isReadyForDownload: true,
        inProgressReason: null
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'READ_LOCKED';
      return {
        isIgnoredTemp: false,
        isReadyForDownload: false,
        inProgressReason: code === 'EBUSY' || code === 'EACCES' ? 'LOCKED_BY_WRITER' : code
      };
    }
  }

  /**
   * Read-only recursive scan of all safe directories under REPO_ROOT.
   */
  async scanDirectories(): Promise<DiscoveredFolder[]> {
    const rootReal = await this.getRepoRootReal();
    const discovered: DiscoveredFolder[] = [];

    const walk = async (
      currentReal: string,
      parentRelPath: string | null,
      depth: number
    ): Promise<void> => {
      let dir: fs.Dir;
      try {
        dir = await fsp.opendir(currentReal);
      } catch (err) {
        if (depth === 0) throw err;
        return;
      }
      const children: Array<{ name: string; fullPath: string }> = [];

      for await (const entry of dir) {
        if (IGNORED_SYSTEM_DIRS.has(entry.name.toLowerCase())) {
          continue;
        }
        const candidate = path.join(currentReal, entry.name);
        let lst: fs.Stats;
        try {
          lst = await fsp.lstat(candidate);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink() || !lst.isDirectory()) {
          continue;
        }
        let childReal: string;
        try {
          childReal = await realpathNative(candidate);
        } catch {
          continue;
        }
        // Skip NTFS junctions/reparse points
        if (!isChildPath(currentReal, childReal)) {
          continue;
        }
        children.push({ name: path.basename(childReal), fullPath: childReal });
      }

      children.sort((a, b) => a.name.localeCompare(b.name));

      for (const child of children) {
        const repoRelPath = parentRelPath ? `${parentRelPath}/${child.name}` : child.name;
        discovered.push({
          repoRelPath,
          parentRelPath,
          name: child.name,
          depth
        });
        await walk(child.fullPath, repoRelPath, depth + 1);
      }
    };

    await walk(rootReal, null, 0);
    return discovered;
  }

  /**
   * Lists immediate subdirectories and files inside a verified directory.
   */
  async listDirectory(
    rawRelPath: string,
    fileSettleMsOverride?: number
  ): Promise<DirectoryListingResult> {
    const resolved = await this.resolveSafePath(rawRelPath, 'dir');
    const dir = await fsp.opendir(resolved.absPath);

    const subfolders: Array<{ name: string; repoRelPath: string }> = [];
    const files: FileEntryInfo[] = [];

    for await (const entry of dir) {
      if (IGNORED_SYSTEM_DIRS.has(entry.name.toLowerCase())) {
        continue;
      }

      const candidate = path.join(resolved.absPath, entry.name);
      let lst: fs.Stats;
      try {
        lst = await fsp.lstat(candidate);
      } catch {
        continue;
      }

      if (lst.isSymbolicLink()) {
        continue;
      }

      let childReal: string;
      try {
        childReal = await realpathNative(candidate);
      } catch {
        continue;
      }

      if (!isChildPath(resolved.absPath, childReal)) {
        continue;
      }

      const actualName = path.basename(childReal);
      const childRelPath = resolved.canonicalRelPath
        ? `${resolved.canonicalRelPath}/${actualName}`
        : actualName;

      if (lst.isDirectory()) {
        subfolders.push({ name: actualName, repoRelPath: childRelPath });
      } else if (lst.isFile()) {
        const readiness = await this.evaluateFileReadiness(
          childReal,
          actualName,
          lst,
          fileSettleMsOverride
        );
        files.push({
          name: actualName,
          extension: path.extname(actualName).replace(/^\./, '').toLowerCase(),
          repoRelPath: childRelPath,
          size: lst.size,
          mtimeMs: lst.mtimeMs,
          modifiedAt: new Date(lst.mtimeMs).toISOString(),
          isIgnoredTemp: readiness.isIgnoredTemp,
          isReadyForDownload: readiness.isReadyForDownload,
          inProgressReason: readiness.inProgressReason
        });
      }
    }

    subfolders.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => a.name.localeCompare(b.name));

    return { subfolders, files };
  }

  /**
   * Computes read-only total file count and storage bytes across safe repository directories.
   */
  async computeRepositoryStats(): Promise<{ totalFiles: number; totalStorageBytes: number }> {
    let totalFiles = 0;
    let totalStorageBytes = 0;
    let rootReal: string;
    try {
      rootReal = await this.getRepoRootReal();
    } catch {
      return { totalFiles: 0, totalStorageBytes: 0 };
    }

    const walk = async (dirPath: string): Promise<void> => {
      let dir;
      try {
        dir = await fsp.opendir(dirPath);
      } catch {
        return;
      }
      for await (const entry of dir) {
        if (IGNORED_SYSTEM_DIRS.has(entry.name.toLowerCase())) continue;
        const candidate = path.join(dirPath, entry.name);
        let lst: fs.Stats;
        try {
          lst = await fsp.lstat(candidate);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) continue;
        let childReal: string;
        try {
          childReal = await realpathNative(candidate);
        } catch {
          continue;
        }
        if (!isChildPath(dirPath, childReal)) continue;
        if (lst.isDirectory()) {
          await walk(childReal);
        } else if (lst.isFile() && !this.isIgnoredTempFileName(entry.name)) {
          totalFiles += 1;
          totalStorageBytes += lst.size;
        }
      }
    };

    await walk(rootReal);
    return { totalFiles, totalStorageBytes };
  }

  /**
   * Opens a verified file strictly in read-only mode (O_RDONLY).
   */
  createReadOnlyStream(absFilePath: string, options?: { start?: number; end?: number }): fs.ReadStream {
    return fs.createReadStream(absFilePath, {
      flags: 'r',
      start: options?.start,
      end: options?.end
    });
  }
}
