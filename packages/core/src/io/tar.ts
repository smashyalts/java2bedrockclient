import { VirtualFs } from "./vfs.js";
import type { ReadZipResult } from "./zip.js";
import { gunzipBounded } from "./inflate.js";
import { safeReportText, sanitizeMemberName } from "./pathSafe.js";
import type { ByteBudget } from "./zipReader.js";
import { DEFAULT_LIMITS } from "../policy.js";

/** gzip magic: 0x1f 0x8b. */
export function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

const BLOCK = 512;
const decoder = new TextDecoder();
/** Uncompressed tar budget for a single .tar.gz upload (zip-bomb cap, R-01). */
export const MAX_TAR_BYTES = DEFAULT_LIMITS.tarBytes;
/** Entry cap for an uncompressed tar stream. */
const MAX_TAR_ENTRIES = DEFAULT_LIMITS.tarEntries;
/** Cap on a GNU longname ('L') or pax ('x'/'g') payload decoded into a string. */
const MAX_METADATA_BYTES = DEFAULT_LIMITS.tarMetadataBytes;

/** Read a NUL-terminated ASCII field from a header block. */
function readStr(block: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const limit = offset + length;
  while (end < limit && block[end] !== 0) end++;
  return decoder.decode(block.subarray(offset, end));
}

/**
 * Parse a numeric header field (size, etc.), tolerating spaces/NULs.
 *
 * GNU tar encodes any value that will not fit the 11 octal digits — i.e. an
 * entry over 8 GiB — in base 256, flagged by the high bit of the first byte.
 * parseInt cannot read that and returned 0, which made the reader advance a
 * single block and then interpret the entry's payload as tar headers, filling
 * the pack with garbage entries instead of failing.
 */
function readOctal(block: Uint8Array, offset: number, length: number): number {
  const first = block[offset] ?? 0;
  if ((first & 0x80) !== 0) {
    // Base-256: big-endian, high bit of byte 0 is the marker (and sign bit).
    let value = first & 0x7f;
    for (let i = 1; i < length; i++) value = value * 256 + (block[offset + i] ?? 0);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }
  const s = readStr(block, offset, length).trim();
  if (s === "") return 0;
  const n = parseInt(s, 8);
  return Number.isFinite(n) ? n : 0;
}

/** Extract the `path` record from a pax extended header, honouring record lengths. */
function paxPath(data: Uint8Array): string | undefined {
  let pos = 0;
  let result: string | undefined;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space < 0 || space - pos > 10) break;
    const len = parseInt(decoder.decode(data.subarray(pos, space)), 10);
    if (!Number.isFinite(len) || len <= space - pos || pos + len > data.length) break;
    const record = decoder.decode(data.subarray(space + 1, pos + len)).replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0 && record.slice(0, eq) === "path") result = record.slice(eq + 1);
    pos += len;
  }
  return result;
}

/**
 * Parse a (already-decompressed) tar archive into files. Handles ustar regular
 * files with the `prefix` field, GNU long names ('L'), and pax extended headers
 * ('x' → `path=`); directories and other entry types are skipped. Malformed
 * archives stop at the first bad header rather than throwing.
 */
export function parseTar(bytes: Uint8Array): { name: string; data: Uint8Array }[] {
  const files: { name: string; data: Uint8Array }[] = [];
  let pos = 0;
  let overrideName: string | undefined; // from a preceding 'L' or pax header
  let totalBytes = 0;

  while (pos + BLOCK <= bytes.length && files.length < MAX_TAR_ENTRIES) {
    const header = bytes.subarray(pos, pos + BLOCK);
    // End of archive: a zero-filled block.
    if (header.every((b) => b === 0)) break;

    const size = readOctal(header, 124, 12);
    // A negative size (e.g. "-0000001000" parses to -512) made dataEnd wrap
    // below dataStart and the next position land on `pos` itself, so the loop
    // re-read the same header forever while pushing an entry every pass.
    // Reject negative sizes and guarantee forward progress.
    if (!Number.isFinite(size) || size < 0) break;
    const typeflag = header[156];
    const dataStart = pos + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) break; // truncated
    const data = bytes.subarray(dataStart, dataEnd);

    if (typeflag === 0x4c /* 'L' GNU longname */) {
      // Metadata payloads are charged against no per-entry budget, so a 1 GiB
      // 'L' payload decoded into a JS string was a memory/report amplifier
      // (R2-08). Real long names are a few hundred bytes; cap hard.
      overrideName =
        size <= MAX_METADATA_BYTES ? readStr(data, 0, data.length).replace(/\0+$/, "") : undefined;
    } else if (typeflag === 0x78 /* 'x' */ || typeflag === 0x67 /* 'g' */) {
      // pax header: records "<len> key=value\n", where len is the total byte
      // length of the record including the digits and space. Parse by length,
      // not by an unanchored regex, so a `comment` value containing "path="
      // cannot hijack the next member's name (R3 area-1 F4).
      overrideName = size <= MAX_METADATA_BYTES ? paxPath(data) : undefined;
    } else if (typeflag === 0 || typeflag === 0x30 /* '0' regular */) {
      let name = overrideName;
      if (name === undefined) {
        const base = readStr(header, 0, 100);
        const prefix = readStr(header, 345, 155);
        name = prefix ? `${prefix}/${base}` : base;
      }
      overrideName = undefined;
      // Old tars record directories as a regular entry whose name ends in "/".
      // The zip reader skips those explicitly; without the same guard the two
      // readers behind readZipDetailed disagreed on what a file is, and the
      // phantom entries reached the merge report and the output zip.
      if (name !== "" && !name.endsWith("/") && totalBytes + data.length <= MAX_TAR_BYTES) {
        totalBytes += data.length;
        // View into the tar buffer (already copied out of the gunzip buffer):
        // no second 256 MB copy, and the tar buffer is freed once the VFS is.
        files.push({ name, data });
      }
    } else {
      // Directory ('5') or other metadata — skip, clear any pending name.
      overrideName = undefined;
    }

    // Advance past the data, rounded up to the next 512-byte block.
    const next = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (next <= pos) break; // defensive: never loop on a malformed header
    pos = next;
  }
  return files;
}

/** Decompress a .tar.gz / .tgz and read it into a VirtualFs. */
export function readTarGzDetailed(bytes: Uint8Array, sharedBudget?: ByteBudget): ReadZipResult {
  const limit = sharedBudget !== undefined ? Math.min(MAX_TAR_BYTES, Math.max(0, sharedBudget.remaining)) : MAX_TAR_BYTES;
  if (limit <= 0) throw new Error("archive decompression budget exhausted");
  // Bounded gunzip: a tiny gzip can expand ~1000× (a 200-byte bomb → GBs).
  const tar = gunzipBounded(bytes, limit, "tar.gz archive");
  if (sharedBudget !== undefined) sharedBudget.remaining -= tar.length;
  // First-wins like the zip reader; duplicates and budget/cap truncation are
  // reported as failed entries instead of silently overwriting or dropping (R3 F5).
  const vfs = new VirtualFs();
  const failed: { name: string; reason: string }[] = [];
  const entries = parseTar(tar);
  if (entries.length === 0) throw new Error("no readable entries in tar archive");
  let totalBytes = 0;
  for (const entry of entries) {
    const name = sanitizeMemberName(entry.name);
    if (name === undefined) {
      failed.push({ name: safeReportText(entry.name, 200), reason: "unsafe path in archive member name" });
      continue;
    }
    if (vfs.has(name)) {
      failed.push({ name: safeReportText(name, 200), reason: "duplicate entry ignored (first wins)" });
      continue;
    }
    totalBytes += entry.data.length;
    if (totalBytes > MAX_TAR_BYTES) {
      failed.push({ name: safeReportText(name, 200), reason: `tar content exceeds ${MAX_TAR_BYTES} bytes — remaining entries dropped` });
      break;
    }
    vfs.write(name, entry.data);
  }
  return { vfs, failed };
}
