import type { ConversionContext, PipelineStage } from "../context.js";
import { parseLenientJson } from "../../java/json.js";
import { decodePng, encodePng, readPngHeader, type RgbaImage } from "../../image/png.js";
import { fastHash } from "../../util/hash.js";
import { optimizeOgg } from "../../audio/vorbis.js";
import { isVanillaTexturePath } from "../../bedrock/vanillaTextureRoots.js";

/**
 * Lossless pack optimizer (runs last, after every file is written):
 *
 * 1. Duplicate-texture merge: generated textures (textures/geyser_custom/**)
 *    with identical bytes collapse to one file; every JSON reference is
 *    rewritten to the surviving path. Only generated textures are merged —
 *    vanilla passthrough paths are looked up by fixed name and must stay put.
 * 2. Passthrough re-encode: textures copied verbatim from the Java pack keep
 *    whatever bloat the author's tool produced (unfiltered scanlines, text
 *    chunks). Re-encode them (filtered RGBA or indexed palette) and keep the
 *    smaller file — pixels stay bit-identical either way.
 * 3. Sounds: Ogg Vorbis files get codebooks fitted to their own content; the
 *    decoded audio is bit-identical (see audio/vorbis.ts).
 * 4. Zopfli recompress: re-deflate every PNG's pixel stream with the zopfli
 *    wasm (exhaustive deflate; pixels bit-identical). Skipped in fast mode.
 *
 * JSON minification is not a step here: when optimizePack is on, the Bedrock
 * VirtualFs is constructed in minify mode, so every stage's writeJson emits
 * compact JSON as it's written. The texture-rewrite pass below re-stringifies
 * the JSON it touches compactly too.
 *
 * Every transform is lossless for the client: same pixels, same parsed JSON.
 * Disable with optimizePack: false.
 */
/** Only zopfli PNGs at least this large — below it the byte win isn't worth the time. */
const ZOPFLI_MIN_BYTES = 4096;

/** Below this many decoded textures in a chunk, the pool round-trip isn't worth it. */
const ENCODE_POOL_MIN = 8;

/**
 * Output this pipeline generated itself. These already went through encodePng,
 * so a re-encode reproduces the same bytes and is discarded — pure wasted work.
 */
const GENERATED_PNG_PREFIXES = [
  "textures/geyser_custom/",
  "font/",
  "textures/painting/",
  "textures/entity/chest/",
];

/**
 * Budget for one decode batch, in pixels. The old bound was a flat 64 files,
 * which is fine for 16px sprites and about a gigabyte of resident RGBA once a
 * pack ships 2048px textures — the exact blow-up the chunking was meant to
 * prevent. 16M pixels is ~64 MB of RGBA regardless of how big each file is.
 */
const DECODE_PIXEL_BUDGET = 16 * 1024 * 1024;

/**
 * Group paths into batches whose decoded size stays inside
 * {@link DECODE_PIXEL_BUDGET}. Dimensions come from the PNG header, so this
 * costs a 24-byte read per file rather than a decode.
 */
function* chunkByPixels(ctx: ConversionContext, paths: string[]): Generator<string[]> {
  let batch: string[] = [];
  let pixels = 0;
  for (const path of paths) {
    const size = pngPixelCount(ctx.bedrock.read(path));
    if (batch.length > 0 && pixels + size > DECODE_PIXEL_BUDGET) {
      yield batch;
      batch = [];
      pixels = 0;
    }
    batch.push(path);
    pixels += size;
  }
  if (batch.length > 0) yield batch;
}

/** Bits per sample from the IHDR; 0 when the header is unreadable. */
function pngBitDepth(bytes: Uint8Array): number {
  return bytes.length >= 25 ? bytes[24]! : 0;
}

/** width*height straight from a validated PNG IHDR, or a nominal size otherwise. */
function pngPixelCount(bytes: Uint8Array | undefined): number {
  if (bytes === undefined) return 16 * 16;
  const header = readPngHeader(bytes);
  if (header === undefined) return 16 * 16;
  return header.width * header.height;
}

export const optimizeStage: PipelineStage = {
  name: "optimize",
  async run(ctx: ConversionContext): Promise<void> {
    if (!ctx.options.optimizePack) return;

    const before = packSize(ctx);

    // --- 0. Dead-file elimination. ---
    // The textures stage copies every custom-namespace texture (textures/<ns>/…)
    // verbatim so nothing is lost, but the item/block stages then re-encode the
    // ones they use into textures/geyser_custom/…. The verbatim copies that no
    // pack JSON (item_texture, terrain_texture, attachables, flipbooks) points
    // at are pure dead weight — Bedrock never loads them and Geyser addresses
    // custom content by texture key, not path. Sweep them. Vanilla-root textures
    // (textures/blocks, /items, …) are kept: Bedrock loads those by path
    // convention, so their absence from JSON does not mean unused.
    const referenced = collectReferencedTextures(ctx);
    let swept = 0;
    for (const path of ctx.bedrock.list({ prefix: "textures/", suffix: ".png" })) {
      if (isVanillaTexturePath(path)) continue;
      if (referenced.has(stripExt(path))) continue;
      ctx.bedrock.delete(path);
      swept++;
    }
    // Also sweep unreferenced .ogg files — soundsStage copies every .ogg from
    // the pack, but only those referenced by sounds.json are actually used.
    //
    // Only when a definitions file was actually produced. A pack can ship sounds
    // with no sounds.json at all (the server plays them by path via Geyser), and
    // then the reference set is empty because there is nothing to read — not
    // because nothing is used. Sweeping on that emptiness deleted every sound in
    // the pack while the report still listed each one as converted.
    if (ctx.bedrock.has("sounds/sound_definitions.json")) {
      const referencedSounds = collectReferencedSounds(ctx);
      for (const path of ctx.bedrock.list({ prefix: "sounds/", suffix: ".ogg" })) {
        if (referencedSounds.has(path)) continue;
        ctx.bedrock.delete(path);
        swept++;
      }
    }

    // --- 1. Merge duplicate textures (all paths, not just geyser_custom). ---
    // References use the path without extension (attachables, item_texture,
    // terrain_texture, render controllers all point at "textures/..../name").
    // The 64-bit FNV hash is only an index: two different images can collide,
    // and merging on the hash alone would silently replace one with another.
    // Every candidate is compared byte-for-byte before anything is deleted.
    const byHash = new Map<string, string>();
    const rewrites = new Map<string, string>();
    let merged = 0;
    for (const path of ctx.bedrock.list({ prefix: "textures/", suffix: ".png" })) {
      // Vanilla-root textures are loaded by path convention; merging them
      // would break path-based lookups even if byte-identical.
      if (isVanillaTexturePath(path)) continue;
      const bytes = ctx.bedrock.read(path)!;
      const hash = fastHash(bytes);
      const canonical = byHash.get(hash);
      if (canonical === undefined) {
        byHash.set(hash, path);
      } else if (sameBytes(ctx.bedrock.read(canonical), bytes)) {
        ctx.bedrock.delete(path);
        rewrites.set(stripExt(path), stripExt(canonical));
        merged++;
      }
      // Hash collision with different content: keep both files untouched.
    }

    // --- 2. Re-encode passthrough textures, keep the smaller encode. ---
    // Generated textures (geyser_custom) were born from encodePng and are
    // already optimal; everything else came straight from the Java pack.
    // Decode on this thread (cheap: inflate only) but encode across the worker
    // pool when injected (expensive: filter search + deflate). Chunked so at
    // most CHUNK decoded RGBA images are resident at once — unbounded decode
    // would blow browser memory on a texture-heavy pack.
    // 16-bit sources are left alone: decodePng quantizes them to 8 bits, and
    // the smaller 8-bit encode always won the size comparison, so the pass was
    // silently dropping their low bytes. Real packs ship these (one test pack
    // had 22), and whether the client throws that precision away is the
    // client's business, not the optimizer's.
    let reencoded = 0;
    // Only textures copied verbatim from the Java pack are worth re-encoding.
    // Everything this pipeline generated already came out of encodePng, so
    // re-encoding it is deterministic busy-work that can never win the
    // size comparison below — atlases, glyph sheets, the painting atlas and the
    // stitched chest composites all fall in that bucket.
    const passthrough = ctx.bedrock
      .list({ suffix: ".png" })
      .filter(
        (p) =>
          ctx.bedrock.originOf(p)?.origin !== "generated" &&
          !GENERATED_PNG_PREFIXES.some((prefix) => p.startsWith(prefix)),
      );
    const encoder = ctx.options.pngEncoder;
    for (const batch of chunkByPixels(ctx, passthrough)) {
      const decoded: { path: string; origLen: number; image: RgbaImage }[] = [];
      for (const path of batch) {
        const bytes = ctx.bedrock.read(path)!;
        if (pngBitDepth(bytes) > 8) continue;
        try {
          decoded.push({ path, origLen: bytes.length, image: decodePng(bytes) });
        } catch {
          // Undecodable/exotic PNG — ship the original untouched.
        }
      }
      if (decoded.length === 0) continue;
      let encoded: (Uint8Array | undefined)[] | undefined;
      if (encoder !== undefined && decoded.length >= ENCODE_POOL_MIN) {
        try {
          encoded = await encoder.encode(decoded.map((d) => d.image));
        } catch {
          encoded = undefined;
        }
      }
      decoded.forEach((d, j) => {
        let bytes = encoded?.[j];
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
          try {
            bytes = encodePng(d.image);
          } catch {
            return; // keep the original file untouched
          }
        }
        if (bytes.length < d.origLen) {
          ctx.bedrock.write(d.path, bytes);
          reencoded++;
        }
      });
    }

    // --- 2b. Sounds: same audio, Huffman tables rebuilt for each file. ---
    let resounded = 0;
    const sounds = ctx.bedrock.list({ suffix: ".ogg" });
    for (const [i, path] of sounds.entries()) {
      ctx.progress("optimize", i, sounds.length);
      const smaller = optimizeOgg(ctx.bedrock.read(path)!);
      if (smaller === undefined) continue;
      ctx.bedrock.write(path, smaller);
      resounded++;
    }

    if (ctx.options.dropEnglishDuplicates) dropEnglishDuplicates(ctx);

    // --- 3. Rewrite references (only when textures were merged). ---
    // JSON minification is already handled by the Bedrock VirtualFs's minify
    // mode when optimizePack is on — no need to re-parse/re-stringify here
    // unless we have texture path rewrites to apply.
    if (rewrites.size > 0) {
      for (const path of ctx.bedrock.list({ suffix: ".json" })) {
        const text = ctx.bedrock.readText(path);
        if (text === undefined) continue;
        const value = parseLenientJson(text);
        if (value === undefined) continue; // never corrupt a file we can't parse
        const state = { changed: false };
        const rewritten = rewriteStrings(value, rewrites, state);
        // Only write files whose text actually changed (R3 perf): rewriting all
        // JSON on every merge re-minified and re-encoded every manifest.
        if (state.changed) ctx.bedrock.writeText(path, JSON.stringify(rewritten));
      }
    }

    // --- 4. Opt-in zopfli recompression of larger PNGs (maxCompression). ---
    // Off by default: zopfli's single-threaded wasm is ~0.7s per file, so a
    // big pack costs minutes for ~12% off large textures (a few % of the whole
    // pack). The in-process fallback is gated to files above a floor so its
    // time goes where the absolute savings are (atlases / HD / flipbook
    // frames). The injected pool (oxipng across every core) takes every PNG:
    // packs are mostly small sprites, and on a real pack the files under the
    // floor held a third of what oxipng could save (3.4% more off the PNGs).
    let zopflied = 0;
    if (ctx.options.maxCompression || ctx.options.recompressor !== undefined) {
      const floor = ctx.options.recompressor !== undefined ? 0 : ZOPFLI_MIN_BYTES;
      const candidates: { path: string; bytes: Uint8Array }[] = [];
      for (const path of ctx.bedrock.list({ suffix: ".png" })) {
        const bytes = ctx.bedrock.read(path)!;
        if (bytes.length >= floor) candidates.push({ path, bytes });
      }
      const apply = (i: number, smaller: Uint8Array | undefined): void => {
        if (smaller !== undefined) {
          ctx.bedrock.write(candidates[i]!.path, smaller);
          zopflied++;
        }
      };
      const pool = ctx.options.recompressor;
      if (pool !== undefined) {
        // Parallel across a worker pool (browser): dispatch every candidate,
        // the pool distributes them over N cores.
        const results = await pool.run(
          candidates.map((c) => c.bytes),
          (done, total) => ctx.progress("optimize", done, total),
        );
        results.forEach((r, i) => apply(i, r));
      } else {
        // In-process sequential fallback (node CLI/API).
        // Dynamic import so the browser build never loads @gfx/zopfli's wasm.
        const { zopfliRecompressPng } = await import("../../image/zopfliPng.js");
        let done = 0;
        for (let i = 0; i < candidates.length; i++) {
          ctx.progress("optimize", ++done, candidates.length);
          try {
            apply(i, await zopfliRecompressPng(candidates[i]!.bytes));
          } catch {
            // Zopfli failed on this file — ship what we had.
          }
        }
      }
      if (candidates.length > 0) ctx.progress("optimize", candidates.length, candidates.length);
    }

    const after = packSize(ctx);
    if (before > after) {
      const zopfliNote =
        ctx.options.recompressor !== undefined
          ? zopflied === 0
            ? "PNG optimizer pool returned no smaller files (wasm unavailable or already optimal)"
            : `${zopflied} texture(s) losslessly optimized with oxipng`
          : !ctx.options.maxCompression
            ? "max compression off (enable it for a further ~5–7% off the pack)"
            : `${zopflied} texture(s) recompressed`;
      ctx.report.converted("optimize", "lossless pack optimization", [
        `${swept} unreferenced texture(s) removed, ${merged} duplicate texture(s) merged, ${reencoded} texture(s) re-encoded smaller, ${resounded} sound(s) recompressed without audio change, ${zopfliNote}, JSON minified — ${formatBytes(before - after)} saved (${before} → ${after} bytes uncompressed)`,
      ]);
    }
  },
};

/**
 * Leaves out translations equal to the English one. Only for keys that carry
 * one of the pack's own namespaces: a vanilla key missing here would show
 * vanilla's translation, not this pack's English text.
 */
function dropEnglishDuplicates(ctx: ConversionContext): void {
  const own = new Set(ctx.java.namespaces().filter((ns) => ns !== "minecraft"));
  const lines = (path: string): string[] => (ctx.bedrock.readText(path) ?? "").split("\n").filter((l) => l !== "");
  const english = new Set(lines("texts/en_US.lang"));
  let dropped = 0;
  for (const path of ctx.bedrock.list({ prefix: "texts/", suffix: ".lang" })) {
    if (path === "texts/en_US.lang") continue;
    const all = lines(path);
    const kept = all.filter((l) => !english.has(l) || !l.slice(0, l.indexOf("=")).split(".").some((part) => own.has(part)));
    // languages.json still lists the file, so it stays and is never empty.
    if (kept.length === 0) kept.push(...all.slice(0, 1));
    if (kept.length === all.length) continue;
    ctx.bedrock.writeText(path, kept.join("\n") + "\n");
    dropped += all.length - kept.length;
  }
  if (dropped > 0) {
    ctx.report.approximated("lang", "texts/", `${dropped} translation(s) equal to English left out (experimental option)`);
  }
}

function stripExt(path: string): string {
  return path.replace(/\.png$/, "");
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
  if (a === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Every texture path (without extension) referenced by any JSON in the pack.
 * The JSON is parsed and only string values/keys are searched: a raw-text
 * regex missed texture names containing characters outside
 * `[A-Za-z0-9_\-./]` (spaces, `+`, `#`, non-ASCII) and could then sweep a
 * file that was still referenced. Each string is still scanned for embedded
 * `textures/...` substrings, because a few fields carry surrounding text.
 * Unparsable JSON falls back to the raw regex.
 */
function collectReferencedTextures(ctx: ConversionContext): Set<string> {
  const referenced = new Set<string>();
  const re = /textures\/[A-Za-z0-9_\-./]+/g;
  const scanString = (s: string): void => {
    const trimmed = s.trim();
    if (trimmed.startsWith("textures/") && !/\s/.test(trimmed)) referenced.add(stripExt(trimmed));
    for (const match of s.matchAll(re)) referenced.add(stripExt(match[0]));
  };
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      scanString(value);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item);
    } else if (value !== null && typeof value === "object") {
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        scanString(key);
        walk(val);
      }
    }
  };
  for (const path of ctx.bedrock.list({ suffix: ".json" })) {
    const text = ctx.bedrock.readText(path);
    if (text === undefined) continue;
    const value = parseLenientJson(text);
    if (value === undefined) {
      for (const match of text.matchAll(re)) referenced.add(stripExt(match[0]));
      continue;
    }
    walk(value);
  }
  return referenced;
}

/** Every .ogg path referenced by sound_definitions.json (with extension). */
function collectReferencedSounds(ctx: ConversionContext): Set<string> {
  const referenced = new Set<string>();
  const re = /sounds\/[A-Za-z0-9_\-./]+/g;
  const scanString = (s: string): void => {
    const trimmed = s.trim();
    if (trimmed.startsWith("sounds/") && !/\s/.test(trimmed)) referenced.add(trimmed + ".ogg");
    for (const match of s.matchAll(re)) referenced.add(match[0] + ".ogg");
  };
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      scanString(value);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item);
    } else if (value !== null && typeof value === "object") {
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        scanString(key);
        walk(val);
      }
    }
  };
  for (const path of ctx.bedrock.list({ suffix: ".json" })) {
    if (!path.includes("sound")) continue;
    const text = ctx.bedrock.readText(path);
    if (text === undefined) continue;
    // sound_definitions.json stores paths as "sounds/ns/path" (no .ogg extension).
    const value = parseLenientJson(text);
    if (value === undefined) {
      for (const match of text.matchAll(re)) referenced.add(match[0] + ".ogg");
      continue;
    }
    walk(value);
  }
  return referenced;
}

function packSize(ctx: ConversionContext): number {
  let total = 0;
  // Iterate the entries directly — no need to build+sort a path list just to sum lengths.
  for (const [, data] of ctx.bedrock.entries()) total += data.length;
  return total;
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

/** Recursively replace string values that exactly match a rewritten texture path. */
function rewriteStrings(
  value: unknown,
  rewrites: Map<string, string>,
  state?: { changed: boolean },
): unknown {
  if (typeof value === "string") {
    const hit = rewrites.get(value);
    if (hit !== undefined) {
      if (state !== undefined) state.changed = true;
      return hit;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => rewriteStrings(v, rewrites, state));
  }
  if (value !== null && typeof value === "object") {
    // Null prototype + defineProperty so a literal "__proto__" key survives
    // the round-trip as an ordinary data property instead of being dropped
    // (or, with plain assignment, replacing the object's prototype).
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const hit = rewrites.get(k);
      if (hit !== undefined && state !== undefined) state.changed = true;
      Object.defineProperty(out, hit ?? k, {
        value: rewriteStrings(v, rewrites, state),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}
