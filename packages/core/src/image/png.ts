import { decode } from "fast-png";
import UPNG from "upng-js";
import { zlibSync } from "fflate";
import { Inflate as PakoInflate } from "pako";
import { DecompressionLimitError, unzlibBounded } from "../io/inflate.js";
import { DEFAULT_LIMITS } from "../policy.js";
import { timeOp } from "../report/timings.js";
import { crc32 } from "../util/crc32.js";
import type { ImageCache } from "./textureCache.js";

/** Always 8-bit RGBA. */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array; // width * height * 4
}

export function decodePng(bytes: Uint8Array): RgbaImage {
  return timeOp("png.decode", () => decodePngUntimed(bytes));
}

/**
 * Decode a PNG from a Java pack path, memoizing the result on the provided
 * cache. Multiple stages that need the same texture share one decode.
 *
 * The returned image is the **shared** cached instance. `tint`, `alphaBleed`,
 * `blendOver` and `blit` all mutate in place, so anything that mutates what it
 * gets back must go through {@link decodeCachedForEdit} instead — otherwise it
 * silently rewrites the texture every other stage will read.
 */
export function decodeCached(
  read: (path: string) => Uint8Array | undefined,
  path: string,
  cache: ImageCache,
): RgbaImage | undefined {
  if (cache.has(path)) return cache.get(path);
  const bytes = read(path);
  // A corrupt or non-PNG file is treated as a missing texture: callers already
  // handle that path, and one bad file must not abort the whole stage.
  let result: RgbaImage | undefined;
  try {
    result = bytes === undefined ? undefined : decodePng(bytes);
  } catch {
    result = undefined;
  }
  cache.set(path, result);
  return result;
}

/**
 * Same as {@link decodeCached}, but hands back a private copy safe to mutate.
 *
 * The cache exists so one texture is decoded once, but it means every caller
 * holds the *same* `RgbaImage`. Dyeing a leather icon or alpha-bleeding a block
 * face in place therefore leaks into every later consumer of that path — a
 * different item rendering pre-tinted, an atlas hashing differently, an indexed
 * palette gaining colours the source never had. Callers that mutate use this;
 * callers that only read stay on the shared decode.
 */
export function decodeCachedForEdit(
  read: (path: string) => Uint8Array | undefined,
  path: string,
  cache: ImageCache,
): RgbaImage | undefined {
  const image = decodeCached(read, path, cache);
  return image === undefined ? undefined : cloneImage(image);
}

/** Deep copy, so in-place mutators cannot reach the original. */
export function cloneImage(image: RgbaImage): RgbaImage {
  return { width: image.width, height: image.height, data: image.data.slice() };
}

function decodePngUntimed(bytes: Uint8Array): RgbaImage {
  // Structural validation FIRST, fail-closed (R2-01/R2-11):
  //  - the first chunk must be a valid 13-byte IHDR (fast-png would accept one
  //    after a dummy chunk and skip every cap below);
  //  - the IDAT must be a plain zlib stream (a gzip-wrapped IDAT is rejected by
  //    the zlib header check, closing the fail-open where fflate's non-limit
  //    errors were swallowed and fast-png's pako auto-detected gzip);
  //  - the deflate stream is measured with the SAME pako engine the decoder
  //    uses, bounded to the scanline size, before fast-png sees it. There is no
  //    error class that falls through to an uncapped decode any more.
  precheckPngBytes(bytes);
  let img;
  try {
    img = decode(bytes);
  } catch (err) {
    // Packs shipped by ItemsAdder (and other "texture protection" tooling) carry
    // PNGs whose IDAT zlib checksum is wrong. Minecraft's own loader ignores the
    // checksum, so they look fine in Java — strict decoders refuse them. Rebuild
    // the stream and retry rather than dropping the texture.
    const repaired = repairPngStream(bytes);
    if (repaired === undefined) throw err;
    img = decode(repaired);
  }
  const { width, height, depth, channels } = img;
  // Re-check after decode: a PNG whose IHDR was missing/corrupt at the header
  // check must still not allocate unbounded RGBA.
  if (width > MAX_PNG_DIM || height > MAX_PNG_DIM || width * height > MAX_PNG_PIXELS) {
    throw new Error(`PNG ${width}x${height} exceeds the supported limit (${MAX_PNG_DIM}px side, ${MAX_PNG_PIXELS} pixels)`);
  }
  const out = new Uint8Array(width * height * 4);
  const palette = img.palette as number[][] | undefined;
  // Palette alpha can come from tRNS as a separate per-index array.
  const transparency = (img as { transparency?: Uint16Array | number[] }).transparency;

  // Sub-byte depths (1/2/4-bit palette or grayscale) are bit-packed with each
  // ROW padded to a byte boundary — unpack to one index/value per pixel first.
  let src: ArrayLike<number> = img.data;
  if (depth < 8) {
    const unpacked = new Uint8Array(width * height);
    const bytesPerRow = Math.ceil((width * depth) / 8);
    const packed = img.data as Uint8Array;
    const perByte = 8 / depth;
    const mask = (1 << depth) - 1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const byte = packed[y * bytesPerRow + Math.floor(x / perByte)]!;
        const shift = 8 - depth * ((x % perByte) + 1);
        unpacked[y * width + x] = (byte >> shift) & mask;
      }
    }
    src = unpacked;
  }

  const maxVal = depth === 16 ? 65535 : (1 << Math.min(depth, 8)) - 1;
  const to8 = (v: number): number => Math.round((v / maxVal) * 255);
  // Greyscale and RGB images carry transparency as a single colour key in
  // tRNS, compared against the raw samples: every pixel of exactly that colour
  // is fully transparent. Without this the "transparent" background of such a
  // texture comes out as an opaque block of the key colour.
  const key = palette === undefined && transparency !== undefined && transparency.length > 0 ? transparency : undefined;
  const grayKey = channels === 1 && key !== undefined ? Number(key[0]) : -1;
  const rgbKey = channels === 3 && key !== undefined && key.length >= 3 ? [Number(key[0]), Number(key[1]), Number(key[2])] : undefined;

  for (let i = 0; i < width * height; i++) {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 255;
    if (palette !== undefined && channels === 1) {
      const idx = src[i]!;
      const entry = palette[idx] ?? [0, 0, 0];
      [r, g, b] = [entry[0]!, entry[1]!, entry[2]!];
      a = entry.length > 3 ? entry[3]! : transparency?.[idx] !== undefined ? Number(transparency[idx]) : 255;
    } else if (channels === 1) {
      r = g = b = to8(src[i]!);
      if (src[i] === grayKey) a = 0;
    } else if (channels === 2) {
      r = g = b = to8(src[i * 2]!);
      a = to8(src[i * 2 + 1]!);
    } else if (channels === 3) {
      r = to8(src[i * 3]!);
      g = to8(src[i * 3 + 1]!);
      b = to8(src[i * 3 + 2]!);
      if (rgbKey !== undefined && src[i * 3] === rgbKey[0] && src[i * 3 + 1] === rgbKey[1] && src[i * 3 + 2] === rgbKey[2]) a = 0;
    } else {
      r = to8(src[i * 4]!);
      g = to8(src[i * 4 + 1]!);
      b = to8(src[i * 4 + 2]!);
      a = to8(src[i * 4 + 3]!);
    }
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = a;
  }
  return { width, height, data: out };
}

interface PngChunks {
  before: Uint8Array[];
  after: Uint8Array[];
  idat: Uint8Array[];
}

/**
 * Fail-closed structural + inflate-size precheck for any PNG decoder that
 * would otherwise inflate the IDAT with an unbounded pako (fast-png, UPNG).
 * Throws when the file is not a valid, size-bounded PNG. Exported for the
 * lossless verifier, which keeps UPNG for its 16-bit output.
 */
/** Cap on an inflated ancillary PNG text/profile chunk (iCCP, zTXt, iTXt). */
const MAX_PNG_ANCILLARY_BYTES = DEFAULT_LIMITS.pngAncillaryBytes;

/**
 * Bound-inflate every compressed ancillary chunk before a decoder sees it.
 * Only iCCP / zTXt / compressed iTXt carry zlib streams; unknown chunks pass.
 */
function assertAncillaryWithinLimit(bytes: Uint8Array): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return; // malformed; the IDAT check/decoder reports it
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    try {
      if (type === "iCCP") {
        const nul = data.indexOf(0);
        if (nul >= 0 && nul + 2 < data.length) {
          unzlibBounded(data.subarray(nul + 2), MAX_PNG_ANCILLARY_BYTES, "PNG iCCP profile");
        }
      } else if (type === "zTXt") {
        const nul = data.indexOf(0);
        if (nul >= 0 && nul + 2 <= data.length) {
          unzlibBounded(data.subarray(nul + 2), MAX_PNG_ANCILLARY_BYTES, "PNG zTXt text");
        }
      } else if (type === "iTXt") {
        const nul = data.indexOf(0);
        if (nul >= 0 && nul + 3 <= data.length && data[nul + 1] === 1) {
          // keyword\0 compFlag compMethod language\0 translated\0 text
          let p = nul + 3;
          const langEnd = data.indexOf(0, p);
          p = langEnd < 0 ? data.length : langEnd + 1;
          const transEnd = data.indexOf(0, p);
          p = transEnd < 0 ? data.length : transEnd + 1;
          if (p < data.length) unzlibBounded(data.subarray(p), MAX_PNG_ANCILLARY_BYTES, "PNG iTXt text");
        }
      }
    } catch (err) {
      if (err instanceof DecompressionLimitError) {
        throw new Error(`PNG ${type} chunk expands past the ${MAX_PNG_ANCILLARY_BYTES} byte limit (refusing possible decompression bomb)`);
      }
      // Corrupt ancillary stream: let the decoder decide, as long as it was bounded.
    }
    offset = end;
    if (type === "IEND") break;
  }
}

export function precheckPngBytes(bytes: Uint8Array): PngHeader {
  const header = readPngHeader(bytes);
  if (header === undefined) throw new Error("not a PNG file, or its first chunk is not a valid IHDR");
  assertPngSize(header);
  // fast-png also inflates ancillary text/profile chunks (iCCP/zTXt/iTXt) with
  // unbounded pako. Validate those streams now too, fail-closed (R3 perf).
  assertAncillaryWithinLimit(bytes);
  const idat = collectIdatChunks(bytes);
  try {
    assertPngIdatWithinLimit(idat, header, pngRawLimit(header));
  } catch (err) {
    if (err instanceof DecompressionLimitError) {
      throw new Error(
        `PNG ${header.width}x${header.height}: IDAT expands past its scanline size (refusing possible decompression bomb)`,
      );
    }
    throw err;
  }
  return header;
}

/** Split a PNG into chunks around its IDAT runs; undefined when not a readable PNG. */
function readPngChunks(bytes: Uint8Array): PngChunks | undefined {
  if (bytes.length < 8) return undefined;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const before: Uint8Array[] = [];
  const after: Uint8Array[] = [];
  const idat: Uint8Array[] = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return undefined;
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    if (type === "IDAT") idat.push(bytes.subarray(offset + 8, offset + 8 + length));
    else (idat.length === 0 ? before : after).push(bytes.subarray(offset, end));
    offset = end;
    if (type === "IEND") break;
  }
  if (idat.length === 0) return undefined;
  return { before, after, idat };
}

/**
 * Rebuild a PNG's IDAT stream so its zlib checksum is valid, leaving every other
 * chunk untouched. `unzlibSync` inflates without verifying the trailing adler32,
 * so a pack whose textures were written with a bogus checksum still decodes.
 * Returns undefined when the file isn't a PNG or the deflate data is truly
 * unrecoverable — callers then treat it as a broken texture.
 */
export function repairPngStream(bytes: Uint8Array): Uint8Array | undefined {
  const chunks = readPngChunks(bytes);
  if (chunks === undefined) return undefined;
  const header = readPngHeader(bytes);
  if (header === undefined || !pngSizeOk(header)) return undefined;
  let raw: Uint8Array;
  try {
    raw = unzlibBounded(concat(chunks.idat), pngRawLimit(header), "PNG IDAT");
  } catch {
    return undefined;
  }
  const rebuilt = pngChunk("IDAT", zlibSync(raw, { level: 1 }));
  return concat([PNG_SIGNATURE, ...chunks.before, rebuilt, ...chunks.after]);
}

/**
 * Pass a PNG through unchanged unless its zlib checksum is invalid, in which
 * case return a rebuilt copy. Textures copied byte-for-byte into the Bedrock
 * pack go through here so a pack that only Minecraft's lenient loader accepts
 * doesn't ship textures Bedrock may refuse.
 *
 * One chunk walk and one inflate: the checksum probe used to inflate the IDAT
 * stream, and the repair then inflated the same stream a second time.
 */
export function sanitizePng(bytes: Uint8Array): Uint8Array {
  const chunks = readPngChunks(bytes);
  if (chunks === undefined) return bytes;
  const stream = concat(chunks.idat);
  if (stream.length < 6) return bytes;
  const header = readPngHeader(bytes);
  if (header === undefined || !pngSizeOk(header)) return bytes;
  try {
    const raw = unzlibBounded(stream, pngRawLimit(header), "PNG IDAT");
    const stored = new DataView(stream.buffer, stream.byteOffset, stream.byteLength).getUint32(stream.length - 4);
    if (stored === adler32(raw)) return bytes;
    const rebuilt = pngChunk("IDAT", zlibSync(raw, { level: 1 }));
    return concat([PNG_SIGNATURE, ...chunks.before, rebuilt, ...chunks.after]);
  } catch {
    return bytes; // Not repairable either — leave it to the decoder to report.
  }
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  // Deferred modulus: NMAX = 5552 is the largest run that cannot overflow a
  // 32-bit accumulator (per zlib's adler32). One modulo per 5552 bytes instead
  // of two per byte took a 512² PNG from 4.9 ms to sub-millisecond (R3 perf).
  let i = 0;
  while (i < bytes.length) {
    const end = Math.min(i + 5552, bytes.length);
    for (; i < end; i++) {
      a += bytes[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Largest side length accepted for any decoded PNG. */
export const MAX_PNG_DIM = DEFAULT_LIMITS.pngDim;
/** Largest pixel count accepted for any decoded PNG (32 Mpx ≈ 128 MB RGBA). */
export const MAX_PNG_PIXELS = DEFAULT_LIMITS.pngPixels;
/**
 * Fallback inflate cap when a PNG's IHDR is unreadable. Also covers a valid
 * 16-bit RGBA image at the full 32 Mpx cap: 8 bytes/pixel + one filter byte
 * per row (16384×2048 → 268,437,504 bytes, which the old 256 MiB cap wrongly
 * rejected as a bomb, R2-31).
 */
const MAX_PNG_RAW_BYTES = DEFAULT_LIMITS.pngRawBytes;

export interface PngHeader {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
}

/** Valid bit depths per PNG colour type. */
const VALID_DEPTHS: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

/**
 * Read the IHDR fields without decoding the image. Strict: the PNG signature
 * must be present and the IHDR must be the FIRST chunk (the spec requires it,
 * and fast-png would otherwise accept it after a dummy chunk — skipping every
 * dimension cap, R2-11). Returns undefined for anything else.
 */
export function readPngHeader(bytes: Uint8Array): PngHeader | undefined {
  if (bytes.length < 33) return undefined;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) if (bytes[i] !== PNG_SIGNATURE[i]) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13) return undefined;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return undefined;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const bitDepth = bytes[24]!;
  const colorType = bytes[25]!;
  const compression = bytes[26]!;
  const filter = bytes[27]!;
  const interlace = bytes[28]!;
  const depths = VALID_DEPTHS[colorType];
  if (depths === undefined || !depths.includes(bitDepth)) return undefined;
  if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) return undefined;
  return { width, height, bitDepth, colorType, interlace };
}

function pngSizeOk(header: PngHeader): boolean {
  const { width, height } = header;
  return width > 0 && height > 0 && width <= MAX_PNG_DIM && height <= MAX_PNG_DIM && width * height <= MAX_PNG_PIXELS;
}

function assertPngSize(header: PngHeader): void {
  if (!pngSizeOk(header)) {
    throw new Error(
      `PNG ${header.width}x${header.height} exceeds the supported limit (${MAX_PNG_DIM}px side, ${MAX_PNG_PIXELS} pixels)`,
    );
  }
}

/**
 * Upper bound on the inflated IDAT stream: one filter byte + the scanline bytes
 * per row, plus slack for Adam7 interlacing (which adds up to 7 extra passes).
 */
function pngRawLimit(header: PngHeader): number {
  const channels = header.colorType === 0 ? 1 : header.colorType === 2 ? 3 : header.colorType === 3 ? 1 : header.colorType === 4 ? 2 : 4;
  const rowBytes = Math.ceil((header.width * channels * header.bitDepth) / 8);
  const expected = header.height * (rowBytes + 1);
  return Math.min(MAX_PNG_RAW_BYTES, expected + 4096 + header.height * 8);
}

/**
 * Walk every chunk of a structurally valid PNG and return its IDAT payload
 * slices (no concatenation, so chunked IDAT cannot double memory). Throws on a
 * truncated or malformed chunk stream.
 */
function collectIdatChunks(bytes: Uint8Array): Uint8Array[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idat: Uint8Array[] = [];
  let offset = 8;
  let sawIhdr = false;
  let sawIend = false;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) throw new Error("PNG chunk extends past the end of the file");
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) throw new Error("PNG first chunk is not IHDR");
      sawIhdr = true;
    } else if (type === "IDAT") {
      idat.push(bytes.subarray(offset + 8, offset + 8 + length));
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = end;
  }
  if (!sawIhdr) throw new Error("PNG has no IHDR chunk");
  if (idat.length === 0) throw new Error("PNG has no IDAT chunk");
  void sawIend; // a missing IEND is tolerated (decoder stops at EOF)
  return idat;
}

/**
 * Measure a PNG's IDAT stream with the same pako engine fast-png uses, but in
 * raw-deflate streaming mode so we can (a) reject gzip-wrapped IDATs and zlib
 * dictionaries up front and (b) count output bytes and abort the instant they
 * pass `limit` (R2-01). Output is discarded chunk by chunk. Throws on any
 * invalid stream — nothing falls through to an uncapped decode.
 */
function assertPngIdatWithinLimit(idat: Uint8Array[], header: PngHeader, limit: number): void {
  let total = 0;
  for (const chunk of idat) total += chunk.length;
  if (total < 6) throw new Error("PNG IDAT is too short to be a zlib stream");
  const byteAt = (index: number): number => {
    let at = 0;
    for (const chunk of idat) {
      if (index < at + chunk.length) return chunk[index - at]!;
      at += chunk.length;
    }
    return 0;
  };
  const cmf = byteAt(0);
  const flg = byteAt(1);
  const method = cmf & 0x0f;
  const window = cmf >> 4;
  if (method !== 8 || window > 7 || ((cmf << 8) | flg) % 31 !== 0 || (flg & 0x20) !== 0) {
    throw new Error("PNG IDAT is not a valid zlib stream (gzip-wrapped or dictionary-based streams are rejected)");
  }
  // Raw deflate body: skip the 2-byte zlib header and the trailing 4-byte adler.
  const bodyStart = 2;
  const bodyEnd = total - 4;
  if (bodyEnd <= bodyStart) throw new Error("PNG IDAT has no deflate body");
  interface PakoStream {
    onData: (chunk: Uint8Array) => void;
    push(data: Uint8Array, final?: boolean): boolean;
    err: number;
    msg: string;
  }
  const inflator = new PakoInflate({ raw: true, chunkSize: 65536 }) as unknown as PakoStream;
  let produced = 0;
  let exceeded = false;
  inflator.onData = (chunk: Uint8Array) => {
    produced += chunk.length;
    if (produced > limit) {
      exceeded = true;
      throw new DecompressionLimitError(`PNG IDAT (${header.width}x${header.height})`, limit);
    }
  };
  let at = 0;
  let fedLast = false;
  try {
    for (let i = 0; i < idat.length; i++) {
      const chunk = idat[i]!;
      const chunkEnd = at + chunk.length;
      const from = Math.max(bodyStart, at);
      const to = Math.min(bodyEnd, chunkEnd);
      if (to > from) {
        const last = to === bodyEnd;
        const ok = inflator.push(chunk.subarray(from - at, to - at), last);
        if (last) fedLast = true;
        if (!ok) throw new Error(`invalid PNG deflate stream${inflator.msg ? `: ${inflator.msg}` : ""}`);
      }
      at = chunkEnd;
    }
  } catch (err) {
    if (exceeded && err instanceof DecompressionLimitError) throw err;
    if (err instanceof DecompressionLimitError) throw err;
    throw new Error(`invalid PNG deflate stream${inflator.msg ? `: ${inflator.msg}` : ""}`);
  }
  if (!fedLast) throw new Error("PNG IDAT has no deflate body");
  if (inflator.err !== 0) throw new Error(`invalid PNG deflate stream (${inflator.msg || inflator.err})`);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function encodePng(image: RgbaImage): Uint8Array {
  // Opaque grayscale textures (masks, ao maps, some blocks) encode smallest as
  // colour-type-0: no PLTE/tRNS palette overhead at all. The check early-outs
  // on the first coloured or translucent pixel, so coloured art pays ~nothing.
  const gray = timeOp("png.encode.gray", () => encodeGrayscalePng(image));
  // Pixel art almost always fits a ≤256-colour palette, where an indexed PNG
  // is both smaller and far cheaper than UPNG's filter search. Ship the smaller
  // of the two palette-free/indexed encodings when either fits — skipping the
  // expensive RGBA encode entirely. Only images with >256 colours (photographic
  // textures) fall back to UPNG.
  // Grayscale skips PLTE but is stuck at whatever bit depth its gray values
  // need; an indexed encode of the same image can drop to 4 or 2 bits. Neither
  // dominates, so ship whichever came out smaller.
  const indexed = timeOp("png.encode.indexed", () => encodeIndexedPng(image));
  if (gray !== undefined && (indexed === undefined || gray.length < indexed.length)) return gray;
  if (indexed !== undefined) return indexed;
  return timeOp("png.encode.rgba", () => {
    const buf = image.data.buffer.slice(
      image.data.byteOffset,
      image.data.byteOffset + image.data.byteLength,
    ) as ArrayBuffer;
    return new Uint8Array(UPNG.encode([buf], image.width, image.height, 0));
  });
}

/* ---------- Indexed (palette) PNG encoder — lossless when ≤256 colours ---------- */

export function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * Encode as colour-type-3 (indexed) PNG at the smallest bit depth that fits.
 * Palette entries with transparency sort first so tRNS truncates. Returns
 * undefined when the image has more than 256 distinct colours.
 */
export function encodeIndexedPng(image: RgbaImage): Uint8Array | undefined {
  const { width, height, data } = image;
  // Skip runs of one colour: atlases are mostly long transparent runs, and a
  // Set lookup per pixel dominated the encode.
  const seen = new Set<number>();
  let runKey = -1;
  for (let i = 0; i < data.length; i += 4) {
    const key = ((data[i]! << 24) | (data[i + 1]! << 16) | (data[i + 2]! << 8) | data[i + 3]!) >>> 0;
    if (key === runKey) continue;
    runKey = key;
    seen.add(key);
    if (seen.size > 256) return undefined;
  }
  // Translucent entries first (shortest tRNS chunk), then by colour value, so
  // similar shades get neighbouring indices. Measured on real packs this beats
  // the previous most-frequent-first order on most textures.
  const palette = [...seen].sort((a, b) => {
    const aOpaque = (a & 0xff) === 255 ? 1 : 0;
    const bOpaque = (b & 0xff) === 255 ? 1 : 0;
    return aOpaque - bOpaque || a - b;
  });
  const indexOf = new Map<number, number>();
  palette.forEach((c, i) => indexOf.set(c, i));

  const count = palette.length;
  const depth = count <= 2 ? 1 : count <= 4 ? 2 : count <= 16 ? 4 : 8;
  const rowBytes = Math.ceil((width * depth) / 8);
  // Filter 0 per scanline; palette indices carry no gradient for filters to exploit.
  const raw = new Uint8Array((rowBytes + 1) * height);
  let lastKey = -1;
  let lastIndex = 0;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (rowBytes + 1);
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const key = ((data[p]! << 24) | (data[p + 1]! << 16) | (data[p + 2]! << 8) | data[p + 3]!) >>> 0;
      if (key !== lastKey) {
        lastKey = key;
        lastIndex = indexOf.get(key)!;
      }
      const bitPos = x * depth;
      raw[rowStart + 1 + (bitPos >> 3)]! |= lastIndex << (8 - depth - (bitPos & 7));
    }
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = depth;
  ihdr[9] = 3; // indexed colour

  const plte = new Uint8Array(count * 3);
  palette.forEach((c, i) => {
    plte[i * 3] = c >>> 24;
    plte[i * 3 + 1] = (c >>> 16) & 0xff;
    plte[i * 3 + 2] = (c >>> 8) & 0xff;
  });

  let trnsLen = 0;
  palette.forEach((c, i) => {
    if ((c & 0xff) !== 255) trnsLen = i + 1;
  });
  const trns = new Uint8Array(trnsLen);
  for (let i = 0; i < trnsLen; i++) trns[i] = palette[i]! & 0xff;

  return assemblePng([
    pngChunk("IHDR", ihdr),
    pngChunk("PLTE", plte),
    ...(trnsLen > 0 ? [pngChunk("tRNS", trns)] : []),
    // Level 8, not 9: on 12,000 real atlases level 9 cost 37% more deflate
    // time (20.0 s vs 12.6 s) for 0.024% smaller output.
    pngChunk("IDAT", zlibSync(raw, { level: 8 })),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** Sample grids each type-0 bit depth can represent losslessly (step = 255/(2^d−1)). */
const GRAY_DEPTHS: { depth: number; step: number }[] = [
  { depth: 1, step: 255 },
  { depth: 2, step: 85 },
  { depth: 4, step: 17 },
  { depth: 8, step: 1 },
];

/**
 * Encode as colour-type-0 (grayscale) PNG at the smallest lossless bit depth.
 * Returns undefined unless every pixel is fully opaque and r=g=b — otherwise a
 * palette (indexed) or RGBA encode is needed. Beats indexed on true grayscale
 * because it carries no PLTE/tRNS chunk.
 */
export function encodeGrayscalePng(image: RgbaImage): Uint8Array | undefined {
  const { width, height, data } = image;
  const grays = new Set<number>();
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!;
    if (data[i + 3] !== 255 || data[i + 1] !== r || data[i + 2] !== r) return undefined;
    grays.add(r);
  }
  // Smallest depth whose sample grid represents every gray value exactly.
  const grid = GRAY_DEPTHS.find(({ step }) => [...grays].every((g) => g % step === 0));
  if (grid === undefined) return undefined; // unreachable: depth 8 (step 1) always fits
  const { depth, step } = grid;

  const rowBytes = Math.ceil((width * depth) / 8);
  const raw = new Uint8Array((rowBytes + 1) * height); // filter 0 per scanline
  for (let y = 0; y < height; y++) {
    const rowStart = y * (rowBytes + 1);
    for (let x = 0; x < width; x++) {
      const sample = data[(y * width + x) * 4]! / step;
      const bitPos = x * depth;
      raw[rowStart + 1 + (bitPos >> 3)]! |= sample << (8 - depth - (bitPos & 7));
    }
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = depth;
  ihdr[9] = 0; // grayscale

  return assemblePng([
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlibSync(raw, { level: 9 })),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** Prefix the PNG signature and concatenate chunks into one buffer. */
export function assemblePng(chunks: Uint8Array[]): Uint8Array {
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const all = [signature, ...chunks];
  const total = all.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of all) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function createImage(width: number, height: number): RgbaImage {
  return { width, height, data: new Uint8Array(width * height * 4) };
}

/** Nearest-neighbour scale (pixel-art safe). */
export function scaleNearest(src: RgbaImage, width: number, height: number): RgbaImage {
  if (src.width === width && src.height === height) return src;
  const dst = createImage(width, height);
  for (let y = 0; y < height; y++) {
    const sy = Math.floor((y * src.height) / height);
    for (let x = 0; x < width; x++) {
      const sx = Math.floor((x * src.width) / width);
      const si = (sy * src.width + sx) * 4;
      const di = (y * width + x) * 4;
      dst.data[di] = src.data[si]!;
      dst.data[di + 1] = src.data[si + 1]!;
      dst.data[di + 2] = src.data[si + 2]!;
      dst.data[di + 3] = src.data[si + 3]!;
    }
  }
  return dst;
}

/** Alpha-blend `top` over `base` in place (sizes must match). */
export function blendOver(base: RgbaImage, top: RgbaImage): void {
  const n = base.width * base.height * 4;
  for (let i = 0; i < n; i += 4) {
    const ta = top.data[i + 3]! / 255;
    if (ta === 0) continue;
    const ba = base.data[i + 3]! / 255;
    const outA = ta + ba * (1 - ta);
    if (outA === 0) continue;
    for (let c = 0; c < 3; c++) {
      const tc = top.data[i + c]!;
      const bc = base.data[i + c]!;
      base.data[i + c] = Math.round((tc * ta + bc * ba * (1 - ta)) / outA);
    }
    base.data[i + 3] = Math.round(outA * 255);
  }
}

/** Multiply every pixel by an RGB tint (0xRRGGBB). */
export function tint(image: RgbaImage, rgb: number): void {
  const tr = ((rgb >> 16) & 0xff) / 255;
  const tg = ((rgb >> 8) & 0xff) / 255;
  const tb = (rgb & 0xff) / 255;
  const n = image.width * image.height * 4;
  for (let i = 0; i < n; i += 4) {
    image.data[i] = Math.round(image.data[i]! * tr);
    image.data[i + 1] = Math.round(image.data[i + 1]! * tg);
    image.data[i + 2] = Math.round(image.data[i + 2]! * tb);
  }
}

/**
 * Crop a vertical animation strip (flipbook) to its first frame.
 * Returns the image unchanged when it is not taller than wide.
 */
export function firstFrame(image: RgbaImage): RgbaImage {
  if (image.height <= image.width) {
    // Non-animated — return a copy so callers can mutate safely.
    return { width: image.width, height: image.height, data: image.data.slice() };
  }
  return {
    width: image.width,
    height: image.width,
    data: image.data.slice(0, image.width * image.width * 4),
  };
}

/**
 * Alpha bleed: copy the colour of the nearest opaque pixel into fully
 * transparent pixels. Prevents black fringing when the texture is rendered
 * with bilinear filtering (Bedrock UI does this for non-16px icons).
 *
 * Only fills 1-pixel-deep transparent neighbors of opaque pixels — bilinear
 * filtering only samples a 2×2 neighborhood, so deeper bleeding inflates the
 * color count (hurting indexed PNG compression) without visual benefit.
 */
export function alphaBleed(image: RgbaImage): void {
  const { width, height, data } = image;
  const stride = width * 4;
  // Only RGB of fully transparent pixels is written, never alpha, so which
  // pixels count as sources is fixed by the input and the scan order cannot
  // change the result. Neighbours are tried right, left, down, up; the first
  // non-transparent one wins. Written without a per-pixel offsets array: on
  // large, mostly transparent atlases that allocation was ~20% of a build.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * stride + x * 4;
      if (data[i + 3] !== 0) continue;
      let n = -1;
      if (x + 1 < width && data[i + 7] !== 0) n = i + 4;
      else if (x > 0 && data[i - 1] !== 0) n = i - 4;
      else if (y + 1 < height && data[i + stride + 3] !== 0) n = i + stride;
      else if (y > 0 && data[i - stride + 3] !== 0) n = i - stride;
      if (n < 0) continue;
      data[i] = data[n]!;
      data[i + 1] = data[n + 1]!;
      data[i + 2] = data[n + 2]!;
    }
  }
}

/**
 * Settle the colour under fully transparent pixels of a texture that a model
 * samples. Bedrock's entity materials sample the nearest pixel, never a blend
 * of neighbours, and the alpha-tested and alpha-blended ones do not draw a
 * transparent pixel, so its colour is cleared: up to a quarter of the PNG.
 * Any other material could show it, so there it is bled as for icons.
 */
export function settleModelTexture(image: RgbaImage, material: string): void {
  if (!/alphatest|alphablend/.test(material)) return alphaBleed(image);
  const { data } = image;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) data[i] = data[i + 1] = data[i + 2] = 0;
  }
}

/** Copy a rectangular region out of an image. */
export function crop(image: RgbaImage, x: number, y: number, w: number, h: number): RgbaImage {
  const out = createImage(w, h);
  const rowBytes = w * 4;
  for (let row = 0; row < h; row++) {
    const srcY = y + row;
    if (srcY < 0 || srcY >= image.height) continue;
    // Clip horizontally to image bounds.
    const startCol = Math.max(0, -x);
    const endCol = Math.min(w, image.width - x);
    if (startCol >= endCol) continue;
    const srcOff = (srcY * image.width + x + startCol) * 4;
    const dstOff = (row * w + startCol) * 4;
    out.data.set(image.data.subarray(srcOff, srcOff + (endCol - startCol) * 4), dstOff);
  }
  return out;
}

/** Rotate an image 180°. */
export function rotate180(image: RgbaImage): RgbaImage {
  const out = createImage(image.width, image.height);
  const n = image.width * image.height;
  for (let i = 0; i < n; i++) {
    out.data.set(image.data.subarray(i * 4, i * 4 + 4), (n - 1 - i) * 4);
  }
  return out;
}

/** Flip an image vertically (top ↔ bottom). */
export function flipVertical(image: RgbaImage): RgbaImage {
  const out = createImage(image.width, image.height);
  const rowBytes = image.width * 4;
  for (let y = 0; y < image.height; y++) {
    out.data.set(
      image.data.subarray(y * rowBytes, (y + 1) * rowBytes),
      (image.height - 1 - y) * rowBytes,
    );
  }
  return out;
}

/** Paste src into dst at (x, y), overwriting pixels (no blending). */
export function blit(dst: RgbaImage, src: RgbaImage, x: number, y: number): void {
  const rowBytes = src.width * 4;
  for (let row = 0; row < src.height; row++) {
    const dy = y + row;
    if (dy < 0 || dy >= dst.height) continue;
    // Clip horizontally to dst bounds.
    const startCol = Math.max(0, -x);
    const endCol = Math.min(src.width, dst.width - x);
    if (startCol >= endCol) continue;
    const srcOff = (row * src.width + startCol) * 4;
    const dstOff = (dy * dst.width + x + startCol) * 4;
    dst.data.set(src.data.subarray(srcOff, srcOff + (endCol - startCol) * 4), dstOff);
  }
}

/** Composite sprite layers bottom-first into one image, scaling to the largest layer. */
export function compositeLayers(layers: RgbaImage[]): RgbaImage {
  if (layers.length === 0) throw new Error("no layers to composite");
  if (layers.length === 1) {
    // Copy — callers may mutate the result (alphaBleed, tint) and the input
    // might be a shared cached image.
    return { width: layers[0]!.width, height: layers[0]!.height, data: layers[0]!.data.slice() };
  }
  const width = Math.max(...layers.map((l) => l.width));
  const height = Math.max(...layers.map((l) => l.height));
  const out = createImage(width, height);
  for (const layer of layers) {
    blendOver(out, scaleNearest(layer, width, height));
  }
  return out;
}
