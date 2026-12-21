import { deflateSync } from "fflate";
import { deflateRaw as pakoDeflateRaw } from "pako";
import { crc32 } from "../util/crc32.js";
import { VirtualFs } from "./vfs.js";
import { readZipResilient, type ByteBudget } from "./zipReader.js";
import { isGzip, readTarGzDetailed } from "./tar.js";

export interface ReadZipResult {
  vfs: VirtualFs;
  /** Central-directory entries that could not be extracted (corrupt/fake). */
  failed: { name: string; reason: string }[];
}

/**
 * Read a resource-pack archive into a VirtualFs. Accepts zip/.mcpack and
 * gzipped tar (.tar.gz / .tgz — e.g. a `git archive` of a pack). Zip reading
 * tolerates deliberately corrupted archives ("pack protection"); unreadable
 * entries are reported, not fatal.
 */
export function readZipDetailed(bytes: Uint8Array, budget?: ByteBudget): ReadZipResult {
  if (isGzip(bytes)) return readTarGzDetailed(bytes, budget);
  const result = readZipResilient(bytes, budget);
  const vfs = new VirtualFs();
  for (const entry of result.entries) {
    vfs.write(entry.name, entry.data);
  }
  return { vfs, failed: result.failed };
}

/** Read a zip archive into a VirtualFs. Directory entries are skipped. */
export function readZip(bytes: Uint8Array): VirtualFs {
  return readZipDetailed(bytes).vfs;
}

export interface WriteZipOptions {
  /** Entry mtime, Unix seconds (default now). Clamped to the DOS epoch, 1980. */
  mtime?: number;
  /**
   * Optional raw-DEFLATE implementation (e.g. libdeflate-wasm in the browser).
   * When provided it replaces fflate for every compressed entry; level 6 is
   * used by default, level 12 when maxCompression is on. Output must be a raw
   * RFC 1951 stream (no zlib/gzip header).
   */
  deflateRaw?: (data: Uint8Array, level: number) => Uint8Array;
  /**
   * Opt-in extra compression: with the built-in fflate path this also tries
   * pako on large text; with an injected deflater it raises the level to 12.
   */
  maxCompression?: boolean;
}

const TEXT_EXTENSIONS = [".json", ".lang", ".mcmeta", ".txt", ".yml", ".yaml", ".properties", ".cfg", ".toml", ".xml"];
/** Already-compressed payloads: deflating them again costs CPU for ~0 bytes. */
const STORE_EXTENSIONS = [".ogg", ".zip", ".mcpack", ".mcaddon", ".jar", ".jpg", ".jpeg", ".webp", ".gz"];
/** Tiny entries: the deflate stream overhead can exceed the savings. */
const MIN_DEFLATE_BYTES = 64;

/** Entries where zlib's deflate can still beat fflate: small text, not media. */
function isTextEntry(path: string): boolean {
  const lower = path.toLowerCase();
  return TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/** Entries that should be stored without a compressor pass (R3 perf). */
function shouldStore(path: string): boolean {
  const lower = path.toLowerCase();
  return STORE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Write a VirtualFs to a zip archive.
 *
 * Every entry is deflated and kept that way only where it comes out smaller;
 * otherwise it is stored. The old rule stored PNG/OGG unconditionally on the
 * theory that a second deflate gains nothing; measured on real packs it gains
 * ~6% of PNG bytes (small PNGs carry chunk headers and CRCs that deflate well,
 * and a PNG's own deflate is often far from optimal), and tiny text files
 * were coming out larger than they went in.
 *
 * Written by hand rather than with fflate's zipSync so an entry can carry
 * deflate data from any compressor, and so the bytes depend only on the files
 * and the mtime: entries are sorted, the DOS timestamp is built from UTC
 * fields (zipSync reads local time, so the same build differed between time
 * zones), and there are no extra fields.
 */
export function writeZip(vfs: VirtualFs, options: WriteZipOptions = {}): Uint8Array {
  const { time, date } = dosDateTime(options.mtime ?? Math.floor(Date.now() / 1000));
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const path of vfs.list()) {
    const data = vfs.read(path)!;
    const name = encoder.encode(path);
    // ZIP stores the name length as a uint16; a longer name would silently wrap
    // and emit a corrupt archive (the read side could not open it).
    if (name.length > 0xffff) throw new Error(`zip entry name too long (${name.length} bytes): ${path.slice(0, 80)}…`);
    let body: Uint8Array = data;
    let method = 0;
    if (data.length >= MIN_DEFLATE_BYTES && !shouldStore(path)) {
      const custom = options.deflateRaw;
      const deflated = custom !== undefined
        ? custom(data, options.maxCompression ? 12 : 6)
        : deflateSync(data, { level: 9 });
      if (deflated.length < body.length) {
        body = deflated;
        method = 8;
        // Built-in fflate path only: pako's second pass helps large text.
        // With an injected deflater (libdeflate) that pass is redundant.
        if (custom === undefined && options.maxCompression && isTextEntry(path) && data.length >= 16 * 1024) {
          const alt = pakoDeflateRaw(data, { level: 9, memLevel: 9 });
          if (alt.length < body.length) body = alt;
        }
      }
    }
    // Bit 11: names are UTF-8. Only set when needed, as zipSync did.
    const flags = name.length !== path.length ? 0x0800 : 0;
    const crc = crc32(data);

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);

    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
    if (offset > 0xffffffff) throw new Error("pack too large for a zip without ZIP64 (over 4 GB)");
  }
  if (centrals.length > 0xffff) throw new Error("pack has too many files for a zip without ZIP64 (over 65535)");

  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** DOS time and date fields for a Unix time, from its UTC fields. */
function dosDateTime(seconds: number): { time: number; date: number } {
  const d = new Date(Math.max(seconds, 315532800) * 1000);
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}
