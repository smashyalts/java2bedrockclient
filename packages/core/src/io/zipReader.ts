import { DecompressionLimitError, inflateRawBounded, inflateRawExact, MAX_EXACT_INPUT } from "./inflate.js";
import { DEFAULT_LIMITS } from "../policy.js";
import { safeReportText, sanitizeMemberName } from "./pathSafe.js";

/**
 * Resilient zip reader. Pack "protection" tools (Oraxen, PackSquash modes)
 * deliberately corrupt local file headers, add fake entries with lying sizes,
 * or prepend junk — enough to crash naive extractors while Minecraft (which
 * reads the central directory) still loads the pack. We do what Minecraft
 * does: trust only the central directory, read each entry defensively, and
 * skip anything that fails instead of aborting the whole archive.
 */

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

export interface ZipReadResult {
  entries: ZipEntry[];
  /** Entries listed in the central directory that could not be extracted. */
  failed: { name: string; reason: string }[];
}

/** Remaining decompression bytes shared across one or more archives. */
export interface ByteBudget {
  remaining: number;
}

const EOCD_SIG = 0x06054b50;
const CDIR_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
/** Refuse to inflate more than this for one entry. */
export const MAX_ENTRY_SIZE = DEFAULT_LIMITS.zipEntryBytes;
/** Total uncompressed bytes one archive may expand to (zip-bomb budget). */
export const MAX_TOTAL_UNCOMPRESSED = DEFAULT_LIMITS.zipArchiveBytes;
/** Central-directory entry cap (ZIP64 archives can claim billions). */
const MAX_ZIP_ENTRIES = DEFAULT_LIMITS.zipEntries;

/**
 * With `asGame`, entries are picked the way Java's ZipFile finds them: names
 * are compared exactly, and of several entries with one name the last counts.
 * Without it, names that differ only in case are one file, first wins, because
 * the converter's output may be extracted on Windows or macOS.
 */
export function readZipResilient(bytes: Uint8Array, sharedBudget?: ByteBudget, asGame = false): ZipReadResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result: ZipReadResult = { entries: [], failed: [] };

  // Find the LAST end-of-central-directory record (protection tools sometimes
  // plant fake ones earlier in the file). The EOCD is 22 bytes plus a comment
  // of at most 65,535 bytes, so it must sit inside the final 65,557 bytes —
  // scanning the whole buffer was O(file size) on every rejected upload
  // (measured 182 ms for a 200 MB non-zip).
  let eocd = -1;
  const eocdFloor = Math.max(0, bytes.length - 22 - 0xffff);
  for (let i = bytes.length - 22; i >= eocdFloor && i >= 0; i--) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error("not a zip file (no end-of-central-directory record)");

  let totalEntries = view.getUint16(eocd + 10, true);
  let claimedCdirOffset = view.getUint32(eocd + 16, true);
  let cdirSize = view.getUint32(eocd + 12, true);

  // ZIP64. Packs from ItemsAdder/Nexo routinely pass 65,535 entries, and any
  // writer that stores 0xFFFF / 0xFFFFFFFF sentinels here and puts the real
  // values in a ZIP64 record. Reading only the 32-bit fields made those archives
  // fail as "central directory not found" despite being perfectly valid.
  if (totalEntries === 0xffff || claimedCdirOffset === 0xffffffff || cdirSize === 0xffffffff) {
    const zip64 = findZip64Eocd(view, bytes, eocd);
    if (zip64 !== undefined) {
      totalEntries = zip64.totalEntries;
      claimedCdirOffset = zip64.cdirOffset;
      cdirSize = zip64.cdirSize;
    }
  }
  let cdirOffset = claimedCdirOffset;

  // Junk may be prepended to the file, shifting real offsets. Locate the actual
  // central directory start by scanning for its signature near the claimed offset.
  if (cdirOffset + 4 > bytes.length || view.getUint32(cdirOffset, true) !== CDIR_SIG) {
    const guess = eocd - cdirSize;
    if (guess >= 0 && guess + 4 <= bytes.length && view.getUint32(guess, true) === CDIR_SIG) {
      cdirOffset = guess;
    } else {
      throw new Error("central directory not found");
    }
  }
  /** Difference between claimed and actual positions (prepended junk). */
  const shift = cdirOffset - claimedCdirOffset;

  const decoder = new TextDecoder("utf-8");
  let ptr = cdirOffset;
  const seen = new Set<string>();
  /** Cleared by the first entry that does not have its stated size; from then on none is relied on. */
  const sizes = { honest: true };
  /** `asGame`: the entry each name stands for, read once all are known. */
  const chosen = new Map<string, () => void>();
  if (totalEntries > MAX_ZIP_ENTRIES) throw new Error(`zip has too many entries (${totalEntries} > ${MAX_ZIP_ENTRIES})`);
  // Shared decompression budget: a single entry is capped at MAX_ENTRY_SIZE and
  // the whole archive at MAX_TOTAL_UNCOMPRESSED. The allowance is debited
  // BEFORE extraction and refunded only for bytes not produced, so entries
  // that fail on a bomb still charge the budget (R2-07).
  const budget: ByteBudget = sharedBudget ?? { remaining: MAX_TOTAL_UNCOMPRESSED };
  if (budget.remaining <= 0) throw new Error("archive decompression budget exhausted");

  for (let i = 0; i < totalEntries && ptr + 46 <= bytes.length; i++) {
    if (view.getUint32(ptr, true) !== CDIR_SIG) break;
    const method = view.getUint16(ptr + 10, true);
    let compressedSize = view.getUint32(ptr + 20, true);
    let uncompressedSize = view.getUint32(ptr + 24, true);
    const nameLength = view.getUint16(ptr + 28, true);
    const extraLength = view.getUint16(ptr + 30, true);
    const commentLength = view.getUint16(ptr + 32, true);
    let localOffset = view.getUint32(ptr + 42, true) + shift;
    const rawName = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLength));
    const extraStart = ptr + 46 + nameLength;
    const rawOffset = view.getUint32(ptr + 42, true);
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || rawOffset === 0xffffffff) {
      const z = zip64EntrySizes(view, bytes, extraStart, extraLength, uncompressedSize, compressedSize, rawOffset);
      uncompressedSize = z.uncompressedSize;
      compressedSize = z.compressedSize;
      if (z.localOffset !== 0xffffffff) localOffset = z.localOffset + shift;
      if (compressedSize > MAX_ENTRY_SIZE || localOffset < 0) {
        result.failed.push({ name: safeReportText(rawName, 200), reason: "ZIP64 sizes exceed the supported entry limit" });
        ptr += 46 + nameLength + extraLength + commentLength;
        continue;
      }
    }
    ptr = extraStart + extraLength + commentLength;

    if (rawName.endsWith("/") || rawName.length === 0) continue; // directory
    // Reject `..`, absolute/drive paths, Windows-unsafe names BEFORE reading
    // the entry: downstream tools that extract the emitted pack trust names.
    const name = sanitizeMemberName(rawName);
    if (name === undefined) {
      result.failed.push({ name: safeReportText(rawName, 200), reason: "unsafe path in archive member name" });
      continue;
    }
    // Case-insensitive duplicate protection (Windows/macOS extractors treat
    // `A.png` and `a.png` as the same file) (R3 F7).
    const seenKey = name.toLowerCase();
    if (!asGame && seen.has(seenKey)) continue; // duplicate entry — first wins

    const extract = (): void => {
      try {
        const data = extractEntry(bytes, view, name, localOffset, method, compressedSize, uncompressedSize, budget, sizes);
        seen.add(seenKey);
        result.entries.push({ name, data });
      } catch (err) {
        result.failed.push({
          name: safeReportText(name, 200),
          reason: safeReportText(err instanceof Error ? err.message : String(err), 300),
        });
      }
    };
    if (!asGame) extract();
    // The game never finds an entry under a name that had to be cleaned up
    // (`./a`), so such an entry does not replace one stored as `a`.
    else if (rawName === name || !chosen.has(name)) chosen.set(name, extract);
  }
  for (const extract of chosen.values()) extract();

  if (result.entries.length === 0) {
    throw new Error("no readable entries in zip");
  }
  return result;
}

/** Parse ZIP64 extended-information extra field values for a central entry. */
function zip64EntrySizes(
  view: DataView,
  bytes: Uint8Array,
  extraStart: number,
  extraLength: number,
  uncompressedSize: number,
  compressedSize: number,
  localOffset: number,
): { uncompressedSize: number; compressedSize: number; localOffset: number } {
  const end = Math.min(bytes.length, extraStart + extraLength);
  let p = extraStart;
  while (p + 4 <= end) {
    const id = view.getUint16(p, true);
    const size = view.getUint16(p + 2, true);
    const dataStart = p + 4;
    if (dataStart + size > end) break;
    if (id === 0x0001) {
      let q = dataStart;
      const read64 = (): number | undefined => {
        if (q + 8 > dataStart + size) return undefined;
        const v = view.getBigUint64(q, true);
        q += 8;
        return v > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(v);
      };
      if (uncompressedSize === 0xffffffff) uncompressedSize = read64() ?? uncompressedSize;
      if (compressedSize === 0xffffffff) compressedSize = read64() ?? compressedSize;
      if (localOffset === 0xffffffff) localOffset = read64() ?? localOffset;
      break;
    }
    p = dataStart + size;
  }
  return { uncompressedSize, compressedSize, localOffset };
}

function extractEntry(
  bytes: Uint8Array,
  view: DataView,
  name: string,
  localOffset: number,
  method: number,
  compressedSize: number,
  uncompressedSize: number,
  budget: ByteBudget,
  sizes: { honest: boolean },
): Uint8Array {
  if (localOffset < 0 || localOffset + 30 > bytes.length) {
    throw new Error("local header out of bounds");
  }
  if (view.getUint32(localOffset, true) !== LOCAL_SIG) {
    throw new Error("corrupt local header signature");
  }
  // Local header name/extra lengths are frequently the corrupted part —
  // read them but sanity-check against the file bounds.
  const localNameLength = view.getUint16(localOffset + 26, true);
  const localExtraLength = view.getUint16(localOffset + 28, true);
  const dataStart = localOffset + 30 + localNameLength + localExtraLength;
  if (dataStart + compressedSize > bytes.length || compressedSize > MAX_ENTRY_SIZE) {
    throw new Error("entry data out of bounds (lying sizes)");
  }
  // The uncompressed-size field is a favourite corruption target (Oraxen sets
  // 0xFFFFFFFF everywhere, which makes size-trusting extractors allocate 4 GB).
  // It only serves as a hint that costs nothing when wrong; the bounded inflate
  // stops the moment the real output passes the entry/total budget.
  const allowance = Math.min(MAX_ENTRY_SIZE, budget.remaining);
  if (allowance <= 0) throw new Error("archive decompression budget exhausted");
  // Charge the allowance up front; refund the unused part only on success. A
  // crafted archive pointing 65k entries at one bomb therefore exhausts the
  // shared budget instead of inflating it 65k times.
  budget.remaining -= allowance;

  const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
  try {
    if (method === 0) {
      if (compressedSize > allowance) throw new Error(`stored entry exceeds the ${allowance} byte decompression budget`);
      budget.remaining += allowance - compressedSize;
      return compressed.slice();
    }
    if (method === 8) {
      const tryExact = sizes.honest && compressedSize <= MAX_EXACT_INPUT && uncompressedSize <= allowance;
      const exact = tryExact ? inflateRawExact(compressed, uncompressedSize) : undefined;
      if (tryExact && exact === undefined) sizes.honest = false;
      const data = exact ?? inflateRawBounded(compressed, allowance, `zip entry ${safeReportText(name, 80)}`);
      budget.remaining += allowance - data.length;
      return data;
    }
    throw new Error(`unsupported compression method ${method}`);
  } catch (err) {
    // Only an actual decompression limit hit may keep the charge (the entry
    // could have produced the full allowance). Corrupt deflate, unsupported
    // methods and oversized stored entries must refund it, or four tiny bad
    // entries can drain a shared 512 MiB budget (R3 area-1 F1).
    if (!(err instanceof DecompressionLimitError)) budget.remaining += allowance;
    throw err;
  }
}

/**
 * Locate the ZIP64 end-of-central-directory record and read the real entry
 * count, directory size and directory offset from it.
 *
 * Layout: the 20-byte ZIP64 *locator* sits immediately before the ordinary
 * EOCD and points at the ZIP64 EOCD itself. The locator is searched for rather
 * than assumed adjacent, because a zip comment or prepended junk can shift it.
 */
function findZip64Eocd(
  view: DataView,
  bytes: Uint8Array,
  eocd: number,
): { totalEntries: number; cdirSize: number; cdirOffset: number } | undefined {
  const locator = eocd - 20;
  let zip64 = -1;
  if (locator >= 0 && view.getUint32(locator, true) === ZIP64_LOCATOR_SIG) {
    // 64-bit offset; only the low half is usable in a browser-sized buffer.
    const offset = Number(view.getBigUint64(locator + 8, true));
    if (offset >= 0 && offset + 56 <= bytes.length && view.getUint32(offset, true) === ZIP64_EOCD_SIG) {
      zip64 = offset;
    }
  }
  if (zip64 === -1) {
    // Offsets are relative to the archive start, so prepended junk breaks them.
    // Scan backwards for the record instead, bounded to 1 MiB so a corrupt
    // archive cannot force an O(file size) scan here too.
    const floor = Math.max(0, eocd - 56 - 1024 * 1024);
    for (let i = eocd - 56; i >= floor; i--) {
      if (view.getUint32(i, true) === ZIP64_EOCD_SIG) {
        zip64 = i;
        break;
      }
    }
  }
  if (zip64 === -1) return undefined;
  const totalEntries = Number(view.getBigUint64(zip64 + 32, true));
  const cdirSize = Number(view.getBigUint64(zip64 + 40, true));
  const cdirOffset = Number(view.getBigUint64(zip64 + 48, true));
  if (!Number.isSafeInteger(totalEntries) || totalEntries < 0) return undefined;
  return { totalEntries, cdirSize, cdirOffset };
}
