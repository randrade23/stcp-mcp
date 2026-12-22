/**
 * A small zip reader that trusts nothing the file says about itself: what is unpacked is capped by the larger of the
 * declared and the actual size, and an archive that disagrees with itself is refused. (ZIP64 and encryption are not
 * supported: the feed is under 1 MB.)
 */
import { inflateRawSync } from "node:zlib";
import { UpstreamError } from "../../lib/errors.js";

/** The operator's zip is 0.4 MB, 2.4 MB unpacked: these leave room to grow and stop a zip bomb. */
export const MAX_ZIP_BYTES = 8 * 1024 * 1024;
export const MAX_UNZIPPED_BYTES = 40 * 1024 * 1024;
const MAX_ENTRIES = 1000;

interface ZipEntry {
  name: string;
  encrypted: boolean;
  method: number;
  /** DOS date (high half) and time (low half). */
  modified: number;
  compressedSize: number;
  size: number;
  /** Offset of the local header. */
  offset: number;
}

const unreadable = () => new UpstreamError("The GTFS download is not a readable zip file.");
const inconsistent = () => new UpstreamError("The GTFS zip has inconsistent sizes.");

function centralDirectory(zip: Uint8Array): ZipEntry[] {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  for (let end = zip.length - 22; end >= 0 && end >= zip.length - 22 - 0xffff; end--) {
    if (v.getUint32(end, true) !== 0x06054b50) continue;
    const count = v.getUint16(end + 10, true);
    let at = v.getUint32(end + 16, true);
    if (count > MAX_ENTRIES) throw unreadable();
    const out: ZipEntry[] = [];
    for (let i = 0; i < count; i++) {
      if (at + 46 > zip.length || v.getUint32(at, true) !== 0x02014b50) throw unreadable();
      const nameLength = v.getUint16(at + 28, true);
      out.push({
        name: Buffer.from(zip.subarray(at + 46, at + 46 + nameLength)).toString("utf8"),
        encrypted: (v.getUint16(at + 8, true) & 1) === 1,
        method: v.getUint16(at + 10, true),
        modified: v.getUint32(at + 12, true),
        compressedSize: v.getUint32(at + 20, true),
        size: v.getUint32(at + 24, true),
        offset: v.getUint32(at + 42, true),
      });
      at += 46 + nameLength + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
    }
    return out;
  }
  throw unreadable();
}

function contents(zip: Uint8Array, e: ZipEntry): Uint8Array {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  if (e.encrypted || e.offset + 30 > zip.length || v.getUint32(e.offset, true) !== 0x04034b50) throw unreadable();
  const start = e.offset + 30 + v.getUint16(e.offset + 26, true) + v.getUint16(e.offset + 28, true);
  if (start + e.compressedSize > zip.length) throw unreadable();
  const packed = zip.subarray(start, start + e.compressedSize);
  if (e.method === 0) return packed;
  if (e.method !== 8) throw unreadable();
  let out: Uint8Array;
  try {
    out = inflateRawSync(packed, { maxOutputLength: Math.max(e.size, 1) });
  } catch (err) {
    throw (err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? inconsistent() : unreadable();
  }
  if (out.length !== e.size) throw inconsistent();
  return out;
}

const basename = (name: string) => name.slice(name.lastIndexOf("/") + 1);

/** The text of the wanted files (matched by name, in any folder). */
export function unzipText(zip: Uint8Array, wanted: ReadonlySet<string>, maxBytes = MAX_UNZIPPED_BYTES): Map<string, string> {
  const chosen = new Map<string, ZipEntry>();
  let total = 0;
  // Every check that can be made from the directory is made before anything is unpacked.
  for (const e of centralDirectory(zip)) {
    const name = basename(e.name);
    if (!wanted.has(name)) continue;
    if (chosen.has(name)) throw new UpstreamError("The GTFS zip lists a file twice.");
    if (e.method === 0 && e.size !== e.compressedSize) throw inconsistent();
    total += e.method === 0 ? Math.max(e.size, e.compressedSize) : e.size;
    if (total > maxBytes) throw new UpstreamError("The GTFS zip is too large when unpacked.");
    chosen.set(name, e);
  }
  return new Map([...chosen].map(([name, e]) => [name, new TextDecoder("utf-8", { ignoreBOM: true }).decode(contents(zip, e))]));
}

/**
 * The newest file timestamp in the zip ("YYYY-MM-DDTHH:mm:ss", zone unknown): when the publisher last wrote the data.
 * It travels with the file, so it is comparable across sources.
 */
export function zipContentDate(zip: Uint8Array): string | null {
  let newest = 0;
  try {
    for (const e of centralDirectory(zip)) newest = Math.max(newest, e.modified);
  } catch {
    return null;
  }
  if (!newest) return null;
  const p = (n: number) => String(n).padStart(2, "0");
  const year = 1980 + (newest >>> 25);
  return `${year}-${p((newest >>> 21) & 15)}-${p((newest >>> 16) & 31)}T${p((newest >>> 11) & 31)}:${p((newest >>> 5) & 63)}:${p((newest & 31) * 2)}`;
}
