import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';

export interface ZipEntryInput {
  archiveEntryPath: string;
  absPath: string;
  mtime: Date;
  size: number;
}

interface CentralDirectoryRecord {
  nameBuf: Buffer;
  method: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const ALREADY_COMPRESSED_EXTS = new Set([
  '.zip',
  '.gz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.mp3',
  '.mp4',
  '.m4a',
  '.pdf',
  '.xlsx',
  '.docx',
  '.pptx'
]);

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

const nativeZlibCrc32 = (
  zlib as unknown as { crc32?: (data: Buffer, value?: number) => number }
).crc32;

export function updateCrc32(prevCrc: number, buf: Buffer): number {
  if (typeof nativeZlibCrc32 === 'function') {
    return nativeZlibCrc32(buf, prevCrc) >>> 0;
  }
  let c = (prevCrc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function sanitizeZipEntryName(entryPath: string): string {
  return entryPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
}

async function writeOut(out: PassThrough, buf: Buffer, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new Error('ZIP stream aborted by client.');
  }
  if (out.destroyed || out.writableEnded) {
    throw new Error('ZIP output stream closed.');
  }
  if (out.write(buf)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('ZIP output stream closed.'));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('ZIP stream aborted by client.'));
    };
    const cleanup = () => {
      out.off('drain', onDrain);
      out.off('close', onClose);
      out.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    out.once('drain', onDrain);
    out.once('close', onClose);
    out.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createStreamingZipArchive(
  entries: ZipEntryInput[],
  options: { signal?: AbortSignal } = {}
): {
  stream: PassThrough;
  completion: Promise<{ bytesWritten: number }>;
} {
  const out = new PassThrough();
  const { signal } = options;

  const completion = (async (): Promise<{ bytesWritten: number }> => {
    const centralDir: CentralDirectoryRecord[] = [];
    let bytesWritten = 0;

    const pushBuffer = async (buf: Buffer) => {
      await writeOut(out, buf, signal);
      bytesWritten += buf.length;
    };

    try {
      for (const entry of entries) {
        if (signal?.aborted) {
          throw new Error('ZIP stream aborted by client.');
        }

        const cleanName = sanitizeZipEntryName(entry.archiveEntryPath);
        if (!cleanName) continue;
        const nameBuf = Buffer.from(cleanName, 'utf8');
        const ext = path.extname(cleanName).toLowerCase();
        const useStore = entry.size === 0 || ALREADY_COMPRESSED_EXTS.has(ext);
        const method = useStore ? 0 : 8;
        const { dosTime, dosDate } = toDosDateTime(entry.mtime);
        const localHeaderOffset = bytesWritten;

        // Local File Header (30 bytes + filename)
        // Flags: bit 3 (0x0008 = data descriptor), bit 11 (0x0800 = UTF-8)
        const lfh = Buffer.allocUnsafe(30);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(20, 4); // Version needed: 2.0
        lfh.writeUInt16LE(0x0808, 6);
        lfh.writeUInt16LE(method, 8);
        lfh.writeUInt16LE(dosTime, 10);
        lfh.writeUInt16LE(dosDate, 12);
        lfh.writeUInt32LE(0, 14); // CRC-32 in data descriptor
        lfh.writeUInt32LE(0, 18); // Compressed size in data descriptor
        lfh.writeUInt32LE(0, 22); // Uncompressed size in data descriptor
        lfh.writeUInt16LE(nameBuf.length, 26);
        lfh.writeUInt16LE(0, 28); // Extra field length

        await pushBuffer(lfh);
        await pushBuffer(nameBuf);

        let crc = 0;
        let uncompressedSize = 0;
        let compressedSize = 0;

        if (entry.size > 0) {
          const readStream = fs.createReadStream(entry.absPath, { flags: 'r' });
          const deflate = method === 8 ? zlib.createDeflateRaw({ level: 6 }) : null;

          const abortHandler = () => {
            readStream.destroy();
            deflate?.destroy();
          };
          signal?.addEventListener('abort', abortHandler, { once: true });

          try {
            if (deflate) {
              readStream.on('data', (chunk: Buffer | string) => {
                const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                crc = updateCrc32(crc, buf);
                uncompressedSize += buf.length;
              });
              readStream.on('error', (err) => {
                deflate.destroy(err);
              });
              readStream.pipe(deflate);

              for await (const chunk of deflate) {
                const buf = chunk as Buffer;
                compressedSize += buf.length;
                await pushBuffer(buf);
              }
            } else {
              for await (const chunk of readStream) {
                const buf = chunk as Buffer;
                crc = updateCrc32(crc, buf);
                uncompressedSize += buf.length;
                compressedSize += buf.length;
                await pushBuffer(buf);
              }
            }
          } finally {
            signal?.removeEventListener('abort', abortHandler);
            if (!readStream.destroyed) readStream.destroy();
            if (deflate && !deflate.destroyed) deflate.destroy();
          }
        }

        // Data Descriptor (16 bytes)
        const dd = Buffer.allocUnsafe(16);
        dd.writeUInt32LE(0x08074b50, 0);
        dd.writeUInt32LE(crc >>> 0, 4);
        dd.writeUInt32LE(compressedSize >>> 0, 8);
        dd.writeUInt32LE(uncompressedSize >>> 0, 12);
        await pushBuffer(dd);

        centralDir.push({
          nameBuf,
          method,
          dosTime,
          dosDate,
          crc32: crc >>> 0,
          compressedSize: compressedSize >>> 0,
          uncompressedSize: uncompressedSize >>> 0,
          localHeaderOffset: localHeaderOffset >>> 0
        });
      }

      const centralDirOffset = bytesWritten;
      for (const rec of centralDir) {
        const cdfh = Buffer.allocUnsafe(46);
        cdfh.writeUInt32LE(0x02014b50, 0);
        cdfh.writeUInt16LE(20, 4); // Version made by
        cdfh.writeUInt16LE(20, 6); // Version needed
        cdfh.writeUInt16LE(0x0808, 8); // Flags
        cdfh.writeUInt16LE(rec.method, 10);
        cdfh.writeUInt16LE(rec.dosTime, 12);
        cdfh.writeUInt16LE(rec.dosDate, 14);
        cdfh.writeUInt32LE(rec.crc32, 16);
        cdfh.writeUInt32LE(rec.compressedSize, 20);
        cdfh.writeUInt32LE(rec.uncompressedSize, 24);
        cdfh.writeUInt16LE(rec.nameBuf.length, 28);
        cdfh.writeUInt16LE(0, 30); // Extra field length
        cdfh.writeUInt16LE(0, 32); // File comment length
        cdfh.writeUInt16LE(0, 34); // Disk number start
        cdfh.writeUInt16LE(0, 36); // Internal file attributes
        cdfh.writeUInt32LE(0, 38); // External file attributes
        cdfh.writeUInt32LE(rec.localHeaderOffset, 42);

        await pushBuffer(cdfh);
        await pushBuffer(rec.nameBuf);
      }

      const centralDirSize = bytesWritten - centralDirOffset;
      const eocd = Buffer.allocUnsafe(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(0, 4); // Disk number
      eocd.writeUInt16LE(0, 6); // Central dir start disk
      eocd.writeUInt16LE(centralDir.length, 8);
      eocd.writeUInt16LE(centralDir.length, 10);
      eocd.writeUInt32LE(centralDirSize >>> 0, 12);
      eocd.writeUInt32LE(centralDirOffset >>> 0, 16);
      eocd.writeUInt16LE(0, 20); // Comment length

      await pushBuffer(eocd);
      out.end();
      return { bytesWritten };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (!out.destroyed) {
        out.destroy(error);
      }
      throw error;
    }
  })();

  return { stream: out, completion };
}
