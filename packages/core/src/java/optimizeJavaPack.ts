import { optimizeOgg } from "../audio/vorbis.js";
import type { PngRecompressor } from "../convert/context.js";
import { decodePng, encodePng, readPngHeader } from "../image/png.js";
import type { VirtualFs } from "../io/vfs.js";
import { DOS_TIME_MIN, readZipDetailed, writeZip } from "../io/zip.js";
import { minifyJsonText } from "./minifyJson.js";
import { parseLenientJson } from "./json.js";

/**
 * Lossless optimizer for Java Edition resource packs: a pack in, the same pack
 * out, smaller. Java finds every asset by its path, so unlike the Bedrock
 * output nothing here may be renamed or merged; the savings come from encoding
 * each file better:
 *
 *  - PNGs are re-encoded with identical pixels (hidden colours under fully
 *    transparent pixels included, since shaders read them);
 *  - JSON loses whitespace and comments, token for token;
 *  - sounds are recompressed without touching the audio;
 *  - leftovers of the operating system are dropped;
 *  - the zip is written with the strongest deflate available and a fixed
 *    timestamp, so an unchanged pack keeps its SHA-1 and players are not made
 *    to download it again.
 */

export interface OptimizeJavaOptions {
  /** PNG optimizer pool; without one, PNGs are re-encoded in-process. */
  recompressor?: PngRecompressor;
  /** Raw-deflate implementation for the zip (e.g. libdeflate-wasm). */
  zipDeflater?: (data: Uint8Array, level: number) => Uint8Array;
  onProgress?: (stage: string, done: number, total: number) => void;
}

export interface OptimizeJavaResult {
  zip: Uint8Array;
  report: {
    bytesBefore: number;
    bytesAfter: number;
    files: number;
    /** Uncompressed bytes before and after, per kind of file that got smaller. */
    images: OptimizeCount;
    json: OptimizeCount;
    sounds: OptimizeCount;
    removed: string[];
    /** Archive entries that could not be read and are therefore missing. */
    unreadable: { name: string; reason: string }[];
  };
}

export interface OptimizeCount {
  files: number;
  changed: number;
  before: number;
  after: number;
}

const JSON_FILES = /\.(json|mcmeta|jem|jpm)$/i;
/** Files an operating system leaves behind; the game never opens them. */
const JUNK_FILES = /(^|\/)(__MACOSX\/|\.DS_Store$|\._[^/]*$|Thumbs\.db$|desktop\.ini$)/i;
/**
 * Banner and shield patterns are blended as raw RGBA by some versions, which
 * reject any other PNG format, so these keep the colour type they came with.
 */
const FIXED_FORMAT = /\/textures\/entity\/(banner|shield)/;
/** pack_format 4 is 1.13, where the game moved off Java's own image reader. */
const FIRST_MODERN_FORMAT = 4;

export async function optimizeJavaPack(bytes: Uint8Array, options: OptimizeJavaOptions = {}): Promise<OptimizeJavaResult> {
  const { vfs, failed } = readZipDetailed(bytes, undefined, true);
  if (vfs.list({ prefix: "assets/" }).length === 0 && !vfs.has("pack.mcmeta")) {
    throw new Error("Nothing to optimize: the upload has no assets folder and no pack.mcmeta at its root.");
  }
  const progress = options.onProgress ?? (() => {});

  const removed = vfs.list().filter((path) => JUNK_FILES.test(path));
  for (const path of removed) vfs.delete(path);

  const json = optimizeEach(vfs, vfs.list().filter((p) => JSON_FILES.test(p)), (data) => {
    const text = decodeUtf8(data);
    const small = text === undefined ? undefined : minifyJsonText(text);
    return small === undefined ? undefined : new TextEncoder().encode(small);
  });
  const sounds = optimizeEach(
    vfs,
    vfs.list().filter((p) => p.toLowerCase().endsWith(".ogg")),
    optimizeOgg,
    (done, total) => progress("optimizing sounds", done, total),
  );
  const images = await optimizeImages(vfs, options.recompressor, (done, total) => progress("optimizing textures", done, total));

  progress("writing zip", 0, 1);
  const zip = writeZip(vfs, { mtime: DOS_TIME_MIN, maxCompression: true, deflateRaw: options.zipDeflater });
  return {
    zip,
    report: {
      bytesBefore: bytes.length,
      bytesAfter: zip.length,
      files: vfs.size,
      images,
      json,
      sounds,
      removed,
      unreadable: failed,
    },
  };
}

function optimizeEach(
  vfs: VirtualFs,
  paths: string[],
  shrink: (data: Uint8Array) => Uint8Array | undefined,
  onProgress?: (done: number, total: number) => void,
): OptimizeCount {
  const count: OptimizeCount = { files: paths.length, changed: 0, before: 0, after: 0 };
  for (const [i, path] of paths.entries()) {
    onProgress?.(i, paths.length);
    const data = vfs.read(path)!;
    keepSmaller(vfs, path, data, shrink(data), count);
  }
  return count;
}

async function optimizeImages(
  vfs: VirtualFs,
  recompressor: PngRecompressor | undefined,
  onProgress: (done: number, total: number) => void,
): Promise<OptimizeCount> {
  const paths = vfs.list().filter((p) => p.toLowerCase().endsWith(".png"));
  const count: OptimizeCount = { files: paths.length, changed: 0, before: 0, after: 0 };
  const originals = paths.map((path) => vfs.read(path)!);
  const pooled = await recompressor?.run(originals, onProgress);
  const legacy = usesLegacyImageReader(vfs);
  for (const [i, path] of paths.entries()) {
    const original = originals[i]!;
    let candidate = pooled !== undefined ? pooled[i] : reencode(original);
    if (candidate !== undefined && !formatAllowed(original, candidate, legacy, FIXED_FORMAT.test(path))) candidate = undefined;
    // The pool only returns encodings that zip smaller, even if the file is not.
    if (pooled !== undefined && candidate !== undefined) replace(vfs, path, original, candidate, count);
    else keepSmaller(vfs, path, original, candidate, count);
    if (pooled === undefined) onProgress(i + 1, paths.length);
  }
  return count;
}

function keepSmaller(
  vfs: VirtualFs,
  path: string,
  original: Uint8Array,
  candidate: Uint8Array | undefined,
  count: OptimizeCount,
): void {
  if (candidate !== undefined && candidate.length < original.length) {
    replace(vfs, path, original, candidate, count);
    return;
  }
  count.before += original.length;
  count.after += original.length;
}

function replace(vfs: VirtualFs, path: string, original: Uint8Array, bytes: Uint8Array, count: OptimizeCount): void {
  count.before += original.length;
  count.after += bytes.length;
  vfs.write(path, bytes);
  count.changed++;
}

function reencode(png: Uint8Array): Uint8Array | undefined {
  // decodePng rounds 16-bit samples to 8.
  if ((readPngHeader(png)?.bitDepth ?? 16) > 8) return undefined;
  try {
    return encodePng(decodePng(png));
  } catch {
    return undefined; // damaged or not a PNG: ship what the author shipped
  }
}

/** Whether the game reads `candidate` the same way it reads `original`. */
function formatAllowed(original: Uint8Array, candidate: Uint8Array, legacy: boolean, fixed: boolean): boolean {
  const from = readPngHeader(original)?.colorType;
  const to = readPngHeader(candidate)?.colorType;
  if (from === to) return true;
  if (fixed) return false;
  // Java's own reader (before 1.13) applies a gamma curve to greyscale PNGs.
  return !legacy || (to !== 0 && to !== 4);
}

function usesLegacyImageReader(vfs: VirtualFs): boolean {
  const mcmeta = parseLenientJson<{ pack?: { pack_format?: unknown; min_format?: unknown } }>(vfs.readText("pack.mcmeta") ?? "");
  // Newer packs may state only min_format; a pack that says neither is treated as old.
  if (mcmeta?.pack?.min_format !== undefined) return false;
  const format = mcmeta?.pack?.pack_format;
  return typeof format !== "number" || format < FIRST_MODERN_FORMAT;
}

function decodeUtf8(data: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
}
