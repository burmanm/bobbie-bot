/**
 * A bounded reader for the zip archives GitHub serves workflow artifacts as
 * (A-7: the harvest job downloads run-record artifacts). In memory only:
 * nothing is written to disk, so entry names are data, never paths.
 *
 * Supported: stored and deflated entries, as actions/upload-artifact writes
 * them. Refused: encryption, ZIP64, other methods, and anything over the
 * caps. Directory entries are skipped. Entry names are returned as written;
 * callers match them against what they expect.
 */
import { inflateRawSync } from "node:zlib";

export interface ZipLimits {
  maxEntries: number;
  /** Per entry, uncompressed. */
  maxEntryBytes: number;
  /** All entries, uncompressed. */
  maxTotalBytes: number;
}

export const ZIP_LIMITS: Readonly<ZipLimits> = { maxEntries: 2_000, maxEntryBytes: 64 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 };

export interface ZipEntry {
  name: string;
  data: Buffer;
}

export class ZipError extends Error {
  override name = "ZipError";
}

export const EOCD = 0x06054b50;
export const CENTRAL = 0x02014b50;
export const LOCAL = 0x04034b50;

function u16(b: Buffer, at: number): number {
  if (at + 2 > b.length) throw new ZipError("truncated archive");
  return b.readUInt16LE(at);
}
function u32(b: Buffer, at: number): number {
  if (at + 4 > b.length) throw new ZipError("truncated archive");
  return b.readUInt32LE(at);
}

/**
 * Entries whose name `want` accepts, in central-directory order. Entries not
 * wanted are not inflated, but still count towards `maxEntries`.
 */
export function readZip(zip: Buffer, want: (name: string) => boolean = () => true, limits: ZipLimits = ZIP_LIMITS): ZipEntry[] {
  // End of central directory: the last 22 bytes plus a comment of up to 64 KiB.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError("not a zip archive");
  const count = u16(zip, eocd + 10);
  const cdSize = u32(zip, eocd + 12);
  const cdOffset = u32(zip, eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipError("ZIP64 archives are not supported");
  if (count > limits.maxEntries) throw new ZipError(`more than ${limits.maxEntries} entries`);
  if (cdOffset + cdSize > eocd) throw new ZipError("central directory out of range");

  const out: ZipEntry[] = [];
  const names = new Set<string>();
  let total = 0;
  let at = cdOffset;
  for (let n = 0; n < count; n++) {
    if (u32(zip, at) !== CENTRAL) throw new ZipError("bad central directory entry");
    const flags = u16(zip, at + 8);
    const method = u16(zip, at + 10);
    const compressed = u32(zip, at + 20);
    const size = u32(zip, at + 24);
    const nameLen = u16(zip, at + 28);
    const extraLen = u16(zip, at + 30);
    const commentLen = u16(zip, at + 32);
    const local = u32(zip, at + 42);
    if (at + 46 + nameLen > zip.length) throw new ZipError("truncated archive");
    const name = zip.toString("utf8", at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (names.has(name)) throw new ZipError(`duplicate entry: ${JSON.stringify(name)}`);
    names.add(name);
    if (!want(name)) continue;
    if (flags & 0x1) throw new ZipError(`encrypted entry: ${JSON.stringify(name)}`);
    if (compressed === 0xffffffff || size === 0xffffffff) throw new ZipError("ZIP64 archives are not supported");
    if (size > limits.maxEntryBytes) throw new ZipError(`entry ${JSON.stringify(name)} is over ${limits.maxEntryBytes} bytes`);
    total += size;
    if (total > limits.maxTotalBytes) throw new ZipError(`archive is over ${limits.maxTotalBytes} bytes uncompressed`);

    if (u32(zip, local) !== LOCAL) throw new ZipError(`bad local header for ${JSON.stringify(name)}`);
    const start = local + 30 + u16(zip, local + 26) + u16(zip, local + 28);
    if (start + compressed > zip.length) throw new ZipError("truncated archive");
    const raw = zip.subarray(start, start + compressed);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(1, size) });
      } catch (e) {
        throw new ZipError(`entry ${JSON.stringify(name)}: ${(e as Error).message}`);
      }
    } else throw new ZipError(`entry ${JSON.stringify(name)}: compression method ${method} is not supported`);
    if (data.length !== size) throw new ZipError(`entry ${JSON.stringify(name)}: size does not match the directory`);
    out.push({ name, data });
  }
  return out;
}
