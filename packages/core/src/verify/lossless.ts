import UPNG from "upng-js";
import { sha256 } from "@noble/hashes/sha2";
import { readZipDetailed } from "../io/zip.js";
import { VirtualFs } from "../io/vfs.js";
import { vorbisIdentity } from "../audio/vorbis.js";
import { parseLenientJson } from "../java/json.js";
import { precheckPngBytes, repairPngStream } from "../image/png.js";

/**
 * Lossless verifier for the pack optimizer.
 *
 * The converter's output is a different format from its input, so "lossless"
 * cannot mean "output equals source". It means: turning the optimizer on must
 * not change anything the Bedrock client sees. The check is therefore between
 * two conversions of the same input, one with `optimizePack: false` (the
 * reference) and one with it on, at a fixed `buildTime` so the manifest
 * version matches:
 *
 *  - every PNG decodes to the same pixels, compared at 16 bits per channel so
 *    a 16→8-bit quantisation counts as a loss;
 *  - every JSON file parses to the same value once keys are sorted and every
 *    texture reference is replaced by the pixels it points at (so a duplicate
 *    merge that rewrites a path to an identical texture is equal, and a rewrite
 *    to a different or missing texture is not);
 *  - every sound holds the same Vorbis values in the same order (only the
 *    codewords standing for them, and the paging, may differ);
 *  - every other file is byte-identical;
 *  - a file may only disappear if nothing could load it: a texture no JSON
 *    references and that is outside the roots Bedrock loads by path, or a
 *    sound sound_definitions.json does not name, or a texture merged into an
 *    identical one that every reference now points at;
 *  - no file may appear that the reference lacks.
 *
 * A compact-layout build also moves and merges files, so both packs are first
 * brought into one layout ({@link resolveLayout}): every attachable is looked
 * up by its identifier and has the geometry, animations and render controllers
 * it names written out in place of their ids. If those agree, the client
 * builds the same item whatever the files were called. Numbers in those
 * definitions are compared as the 32-bit floats the client stores.
 *
 * The PNG decoder here is deliberately not the converter's (that one is
 * fast-png plus our own expansion in image/png.ts): UPNG inflates and
 * unfilters, and the colour expansion below is written from the PNG spec, so a
 * bug in the converter's decoder cannot hide itself by being used on both
 * sides of the comparison.
 */

export type LosslessIssueKind =
  | "pixels"
  | "json"
  | "bytes"
  | "audio"
  | "missing"
  | "extra"
  | "undecodable";

export interface LosslessIssue {
  kind: LosslessIssueKind;
  path: string;
  detail: string;
}

export interface LosslessReport {
  ok: boolean;
  issues: LosslessIssue[];
  stats: {
    referenceFiles: number;
    optimizedFiles: number;
    pngsCompared: number;
    jsonCompared: number;
    bytesCompared: number;
    deadTexturesRemoved: number;
    deadSoundsRemoved: number;
    duplicatesMerged: number;
  };
}

/**
 * Texture roots Bedrock loads by file path rather than through a JSON
 * reference. A file under one of these is in use even if no JSON names it, so
 * it may never be removed. This is a statement about the client, kept here
 * independently of the optimizer's own list so the two can disagree.
 */
const CONVENTION_TEXTURE_ROOTS = [
  "textures/blocks/",
  "textures/items/",
  "textures/entity/",
  "textures/environment/",
  "textures/colormap/",
  "textures/misc/",
  "textures/models/",
  "textures/map/",
  "textures/painting/",
  "textures/particle/",
  "textures/gui/",
  "textures/ui/",
  "textures/trims/",
  "textures/flame_atlas/",
];

/** Files outside textures/ that the client also loads by path. */
const CONVENTION_FILES = ["pack_icon.png"];

/**
 * Check on the Java pack optimizer: every file still there under its own name,
 * PNGs with the same pixels, JSON with the same tokens, sounds with the same
 * audio, anything else byte for byte. `removed` lists the only files that may
 * be gone.
 */
export function verifyJavaPack(original: Uint8Array, optimized: Uint8Array, removed: string[]): LosslessIssue[] {
  const ref = readZipDetailed(original, undefined, true).vfs;
  const opt = readZipDetailed(optimized, undefined, true).vfs;
  const refPixels = new PixelIndex(ref);
  const optPixels = new PixelIndex(opt);
  const issues: LosslessIssue[] = [];
  for (const path of opt.list()) if (!ref.has(path)) issues.push({ kind: "extra", path, detail: "not in the original" });
  for (const path of ref.list()) {
    const a = ref.read(path)!;
    const b = opt.read(path);
    if (b === undefined) {
      if (!removed.includes(path)) issues.push({ kind: "missing", path, detail: "removed" });
    } else if (!bytesEqual(a, b)) {
      const lower = path.toLowerCase();
      const same =
        lower.endsWith(".png") ? refPixels.key(path) !== undefined && refPixels.key(path) === optPixels.key(path)
        : lower.endsWith(".ogg") ? vorbisIdentity(a) !== undefined && vorbisIdentity(a) === vorbisIdentity(b)
        : JSON_LIKE.test(lower) ? sameJsonTokens(ref.readText(path)!, opt.readText(path)!)
        : false;
      const kind = lower.endsWith(".png") ? "pixels" : lower.endsWith(".ogg") ? "audio" : JSON_LIKE.test(lower) ? "json" : "bytes";
      if (!same) issues.push({ kind, path, detail: `${a.length} B → ${b.length} B` });
    }
  }
  return issues;
}

/** Same JSON tokens in the same order, whatever is between them. */
function sameJsonTokens(a: string, b: string): boolean {
  const token = /\/\/[^\n]*|\/\*[^]*?\*\/|"(?:[^"\\]|\\[^])*"|[^\s",:[\]{}/]+|[,:[\]{}]/g;
  const tokens = (text: string): string[] =>
    (text.replace(/^\uFEFF/, "").match(token) ?? []).filter((t) => !t.startsWith("//") && !t.startsWith("/*"));
  const x = tokens(a);
  const y = tokens(b);
  return x.length === y.length && x.every((t, i) => t === y[i]);
}

/** Folders vanilla has under textures/items and textures/blocks; no other one is loaded by path. */
const CONVENTION_SUBFOLDERS =
  /^textures\/(?:items\/(?:candles|harness|nautilus_armor|spawn_eggs|spear)|blocks\/(?:candles|deepslate|huge_fungus))\//;

function loadedByConvention(path: string): boolean {
  if (/^textures\/(?:items|blocks)\/[^/]+\//.test(path)) return CONVENTION_SUBFOLDERS.test(path);
  return CONVENTION_TEXTURE_ROOTS.some((root) => path.startsWith(root));
}

function isMovableTexture(path: string): boolean {
  return /^textures\/.*\.png$/i.test(path) && !loadedByConvention(path);
}

const JSON_LIKE = /\.(json|mcmeta|jem|jpm)$/;

const TEXTURE_REF = /^textures\/[^"]+$/;

export interface VerifyOptions {
  /** The optimized pack was built with compactLayout. */
  compactLayout?: boolean;
  /** The optimized pack was built with dropEnglishDuplicates: a key it leaves out must equal en_US. */
  englishFallback?: boolean;
  /**
   * Text shipped next to the pack that names definitions inside it (the Geyser
   * mappings). Ids found here must still exist, unchanged.
   */
  externalText?: string;
}

export function verifyLosslessPacks(
  reference: Uint8Array,
  optimized: Uint8Array,
  options: VerifyOptions = {},
): LosslessReport {
  const refZip = readZipDetailed(reference);
  const optZip = readZipDetailed(optimized);
  const report = verifyLossless(refZip.vfs, optZip.vfs, options);
  // An entry the reader could not extract is a file missing from the
  // comparison. Silently dropping it would let an optimizer deletion hide
  // behind a corrupt entry (R3 area-1 F9).
  for (const [side, result] of [
    ["reference", refZip],
    ["optimized", optZip],
  ] as const) {
    for (const failed of result.failed) {
      report.issues.push({
        kind: "undecodable",
        path: failed.name,
        detail: `${side} archive entry could not be read: ${failed.reason}`,
      });
      report.stats[side === "reference" ? "referenceFiles" : "optimizedFiles"]++;
    }
  }
  report.ok = report.issues.length === 0;
  return report;
}

export function verifyLossless(ref: VirtualFs, opt: VirtualFs, options: VerifyOptions = {}): LosslessReport {
  const issues: LosslessIssue[] = [];
  if (options.compactLayout === true) {
    ref = resolveLayout(ref, options.externalText ?? "");
    opt = resolveLayout(opt, options.externalText ?? "");
  }
  const stats: LosslessReport["stats"] = {
    referenceFiles: ref.size,
    optimizedFiles: opt.size,
    pngsCompared: 0,
    jsonCompared: 0,
    bytesCompared: 0,
    deadTexturesRemoved: 0,
    deadSoundsRemoved: 0,
    duplicatesMerged: 0,
  };

  const refPixels = new PixelIndex(ref);
  const optPixels = new PixelIndex(opt);
  const refTextureRefs = collectTextureRefs(ref);
  const refSoundRefs = collectSoundRefs(ref);
  const optPixelSet = new Set<string>();
  for (const path of opt.list({ suffix: ".png" })) {
    const key = optPixels.key(path);
    if (key !== undefined) optPixelSet.add(key);
  }

  for (const path of ref.list()) {
    const refBytes = ref.read(path)!;
    const optBytes = opt.read(path);

    if (optBytes === undefined) {
      const why = removalAllowed(path, ref, refPixels, refTextureRefs, refSoundRefs, optPixelSet);
      if (why === "dead-texture") stats.deadTexturesRemoved++;
      else if (why === "dead-sound") stats.deadSoundsRemoved++;
      else if (why === "merged") stats.duplicatesMerged++;
      else issues.push({ kind: "missing", path, detail: why });
      continue;
    }

    if (path.toLowerCase().endsWith(".png")) {
      stats.pngsCompared++;
      const a = refPixels.key(path);
      const b = optPixels.key(path);
      if (a === undefined || b === undefined) {
        // Neither side decodes: the file must be untouched.
        if (a === b && bytesEqual(refBytes, optBytes)) continue;
        issues.push({
          kind: "undecodable",
          path,
          detail: `reference ${a === undefined ? "undecodable" : "decodes"}, optimized ${b === undefined ? "undecodable" : "decodes"}`,
        });
      } else if (a !== b) {
        issues.push({ kind: "pixels", path, detail: describePixelDiff(refBytes, optBytes) });
      }
      continue;
    }

    if (path.toLowerCase().endsWith(".json")) {
      stats.jsonCompared++;
      const a = canonicalJson(ref.readText(path)!, refPixels);
      const b = canonicalJson(opt.readText(path)!, optPixels);
      if (a === undefined || b === undefined) {
        if (bytesEqual(refBytes, optBytes)) continue;
        issues.push({ kind: "json", path, detail: "unparseable JSON was rewritten" });
      } else if (a !== b) {
        issues.push({ kind: "json", path, detail: firstDifference(a, b) });
      }
      continue;
    }

    stats.bytesCompared++;
    if (options.englishFallback === true && /^texts\/.*\.lang$/.test(path)) {
      const detail = langDifference(ref.readText(path)!, opt.readText(path)!, opt.readText("texts/en_US.lang") ?? "");
      if (detail !== undefined) issues.push({ kind: "bytes", path, detail });
      continue;
    }
    if (path.toLowerCase().endsWith(".ogg") && !bytesEqual(refBytes, optBytes)) {
      const identity = vorbisIdentity(refBytes);
      if (identity === undefined || identity !== vorbisIdentity(optBytes)) {
        issues.push({ kind: "audio", path, detail: "decodes to different audio" });
      }
      continue;
    }
    if (!bytesEqual(refBytes, optBytes)) {
      issues.push({ kind: "bytes", path, detail: `${refBytes.length} B → ${optBytes.length} B` });
    }
  }

  const refPixelSet = new Set<string | undefined>();
  if (options.compactLayout === true) {
    for (const path of ref.list({ suffix: ".png" })) refPixelSet.add(refPixels.key(path));
  }
  for (const path of opt.list()) {
    // A renamed texture: fine if the reference has the image. That each
    // reference to it was redirected correctly is checked by the JSON compare.
    if (options.compactLayout === true && isMovableTexture(path)) {
      const key = optPixels.key(path);
      if (key !== undefined && refPixelSet.has(key)) continue;
    }
    if (!ref.has(path)) issues.push({ kind: "extra", path, detail: "not in the reference build" });
  }

  return { ok: issues.length === 0, issues, stats };
}

function removalAllowed(
  path: string,
  ref: VirtualFs,
  refPixels: PixelIndex,
  textureRefs: { refs: Set<string>; complete: boolean },
  soundRefs: Set<string>,
  optPixelSet: Set<string>,
): "dead-texture" | "dead-sound" | "merged" | string {
  if (CONVENTION_FILES.includes(path)) return "loaded by path convention";
  if (path.startsWith("textures/") && path.toLowerCase().endsWith(".png")) {
    if (loadedByConvention(path)) {
      return "under a texture root Bedrock loads by path";
    }
    if (!textureRefs.complete) return "texture reference scan was truncated (deep JSON); cannot prove texture is dead";
    if (!textureRefs.refs.has(stripPng(path))) return "dead-texture";
    // Referenced: only allowed if an identical texture survives. Whether every
    // reference was actually redirected to it is the JSON comparison's job.
    const key = refPixels.key(path);
    if (key !== undefined && optPixelSet.has(key)) return "merged";
    return "referenced texture removed with no identical survivor";
  }
  if (path.startsWith("sounds/") && path.toLowerCase().endsWith(".ogg")) {
    if (!ref.has("sounds/sound_definitions.json")) return "sounds removed with no sound_definitions.json";
    if (!soundRefs.has(path.replace(/\.ogg$/i, ""))) return "dead-sound";
    return "referenced sound removed";
  }
  return "removed";
}

/**
 * The pack with its file layout taken out of the picture. Attachables move to a
 * path made from their identifier, with every geometry / animation / render
 * controller id replaced by the definition itself and the file-local animation
 * names numbered. The definition files are replaced by one listing: the set of
 * distinct definitions, and by name those that `externalText` mentions.
 */
function resolveLayout(pack: VirtualFs, externalText: string): VirtualFs {
  const vfs = withTexturesFolder(pack);
  const out = new VirtualFs();
  const definitions = new Map<string, unknown>();
  const attachables: Record<string, unknown>[] = [];
  const problems: string[] = [];
  const define = (id: string, value: unknown): void => {
    if (definitions.has(id)) problems.push(`defined twice: ${id}`);
    definitions.set(id, value);
  };
  for (const path of vfs.list()) {
    const folder = path.split("/")[0]!;
    const value = path.endsWith(".json") ? (parseLenientJson(vfs.readText(path)!) as Record<string, unknown> | undefined) : undefined;
    if (value !== undefined && folder === "models") {
      for (const g of value["minecraft:geometry"] as { description: Record<string, unknown> }[]) {
        const { identifier, ...description } = g.description;
        define(String(identifier), [folder, value["format_version"], asFloats({ ...g, description })]);
      }
    } else if (value !== undefined && (folder === "animations" || folder === "render_controllers")) {
      for (const [id, def] of Object.entries(value[folder] as Record<string, unknown>)) {
        define(id, [folder, value["format_version"], asFloats(def)]);
      }
    } else if (value !== undefined && folder === "attachables") {
      attachables.push(value);
    } else {
      out.write(path, vfs.read(path)!);
    }
  }
  const inline = (v: unknown): unknown => {
    if (typeof v === "string") return definitions.get(v) ?? v;
    if (Array.isArray(v)) return v.map(inline);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inline(x)]));
    }
    return v;
  };
  const perId = new Map<string, number>();
  for (const attachable of attachables) {
    const description = (attachable["minecraft:attachable"] as { description: Record<string, unknown> }).description;
    const animations = description["animations"] as Record<string, unknown> | undefined;
    const scripts = description["scripts"] as { animate?: (string | Record<string, unknown>)[] } | undefined;
    if (animations !== undefined && scripts?.animate !== undefined) {
      // Numbered in the order the attachable plays them, each with its animation.
      scripts.animate = scripts.animate.map((entry) =>
        typeof entry === "string"
          ? { name: animations[entry] ?? `<undefined:${entry}>` }
          : Object.fromEntries(Object.entries(entry).map(([k, when]) => ["play", { name: animations[k] ?? `<undefined:${k}>`, when }])),
      );
      description["animations"] = Object.values(animations);
    }
    const id = String(description["identifier"]).replace(/[^A-Za-z0-9_]+/g, "/");
    const nth = perId.get(id) ?? 0;
    perId.set(id, nth + 1);
    out.writeJson(`attachables/${id}.${nth}.json`, inline(attachable));
  }
  const distinct = [...new Set([...definitions.values()].map((d) => JSON.stringify(d)))].sort();
  const mentioned = new Set(externalText.match(/(?:geometry|animation|controller\.render)\.[A-Za-z0-9_.]+/g) ?? []);
  const named = [...definitions].filter(([id]) => mentioned.has(id));
  out.writeJson("definitions.json", { distinct, named: Object.fromEntries(named), problems });
  return out;
}

/**
 * The pack with textures from its root folder (the rootTextures option) moved
 * into `textures/`, references included, so the rest can treat both forms alike.
 */
function withTexturesFolder(vfs: VirtualFs): VirtualFs {
  const moved = new Map<string, string>();
  for (const path of vfs.list({ suffix: ".png" })) {
    if (!path.includes("/") && !CONVENTION_FILES.includes(path)) moved.set(path.slice(0, -4), `textures/${path.slice(0, -4)}`);
  }
  if (moved.size === 0) return vfs;
  const move = (v: unknown): unknown => {
    if (typeof v === "string") return moved.get(v) ?? (v.endsWith(".png") && moved.has(v.slice(0, -4)) ? `textures/${v}` : v);
    if (Array.isArray(v)) return v.map(move);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, move(x)]));
    return v;
  };
  const out = new VirtualFs();
  for (const path of vfs.list()) {
    const value = path.endsWith(".json") ? parseLenientJson(vfs.readText(path)!) : undefined;
    if (value !== undefined) out.writeJson(path, move(value));
    else out.write(moved.has(path.slice(0, -4)) && path.endsWith(".png") ? `textures/${path}` : path, vfs.read(path)!);
  }
  return out;
}

/**
 * Numbers as the client holds them, in 32 bits: the compact layout leaves out
 * digits beyond that, and nothing else about a number may change.
 */
function asFloats(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (_key, v: unknown) => (typeof v === "number" ? Math.fround(v) : v)));
}

/** First key a player would read differently, when keys missing from `optimized` come from `english`. */
function langDifference(reference: string, optimized: string, english: string): string | undefined {
  const parse = (text: string): Map<string, string> =>
    new Map(text.split("\n").filter((l) => l !== "").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const [a, b, en] = [parse(reference), parse(optimized), parse(english)];
  for (const [key, value] of a) if ((b.get(key) ?? en.get(key)) !== value) return `${key} reads differently`;
  for (const key of b.keys()) if (!a.has(key)) return `${key} is not in the reference`;
  return undefined;
}

/** Every string in any JSON that looks like a texture path, extension stripped. */
function collectTextureRefs(vfs: VirtualFs): { refs: Set<string>; complete: boolean } {
  const refs = new Set<string>();
  let complete = true;
  for (const path of vfs.list()) {
    if (!path.toLowerCase().endsWith(".json")) continue;
    const value = parseLenientJson(vfs.readText(path) ?? "");
    if (!walkStrings(value, (s) => {
      if (TEXTURE_REF.test(s)) refs.add(stripPng(s));
    })) complete = false;
  }
  return { refs, complete };
}

function collectSoundRefs(vfs: VirtualFs): Set<string> {
  const refs = new Set<string>();
  const defs = parseLenientJson(vfs.readText("sounds/sound_definitions.json") ?? "");
  walkStrings(defs, (s) => {
    if (s.startsWith("sounds/")) refs.add(s.replace(/\.ogg$/i, ""));
  });
  return refs;
}

function walkStrings(value: unknown, visit: (s: string) => void, depth = 0): boolean {
  // Depth cap: deep JSON must not overflow the stack in the verifier. Returns
  // false when the walk was truncated so callers can fail closed instead of
  // treating a deeply referenced texture as dead (R3 area-1 F3).
  if (depth > 200) return false;
  if (typeof value === "string") {
    visit(value);
    return true;
  }
  if (Array.isArray(value)) {
    let complete = true;
    for (const v of value) if (!walkStrings(v, visit, depth + 1)) complete = false;
    return complete;
  }
  if (value !== null && typeof value === "object") {
    let complete = true;
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (!walkStrings(v, visit, depth + 1)) complete = false;
    }
    return complete;
  }
  return true;
}

/**
 * Sorted keys, and every texture reference replaced by the identity of the
 * pixels it resolves to in its own pack (or a marker if it resolves to
 * nothing). Two files are equal under this exactly when the client would load
 * the same values and the same images from them.
 */
function canonicalJson(text: string, pixels: PixelIndex): string | undefined {
  const value = parseLenientJson(text.replace(/^﻿/, ""));
  if (value === undefined) return undefined;
  let tooDeep = false;
  const canon = (v: unknown, depth = 0): unknown => {
    // Fail closed: returning a shared marker for both sides let deep writes
    // and removals compare equal (R3 area-1 F3). Flagging the truncation makes
    // the whole document unverifiable, reported as an issue when bytes differ.
    if (depth > 200) {
      tooDeep = true;
      return null;
    }
    if (typeof v === "string") {
      if (!TEXTURE_REF.test(v)) return v;
      const path = stripPng(v) + ".png";
      const key = pixels.key(path);
      return key !== undefined ? `<pixels:${key}>` : pixels.has(path) ? `<undecodable:${v}>` : `<missing:${v}>`;
    }
    if (Array.isArray(v)) return v.map((x) => canon(x, depth + 1));
    if (v !== null && typeof v === "object") {
      const out: [string, unknown][] = Object.keys(v as object)
        .sort()
        .map((k) => [k, canon((v as Record<string, unknown>)[k], depth + 1)]);
      return out;
    }
    return v;
  };
  const normalized = canon(value);
  if (tooDeep) return undefined;
  return JSON.stringify(normalized);
}

function firstDifference(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return `differs at char ${i}: …${a.slice(Math.max(0, i - 40), i + 40)}… vs …${b.slice(Math.max(0, i - 40), i + 40)}…`;
}

function stripPng(path: string): string {
  return path.replace(/\.png$/i, "");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Memoised pixel identity per PNG path. */
class PixelIndex {
  private cache = new Map<string, string | undefined>();
  constructor(private vfs: VirtualFs) {}

  has(path: string): boolean {
    return this.vfs.has(path);
  }

  key(path: string): string | undefined {
    if (this.cache.has(path)) return this.cache.get(path);
    const bytes = this.vfs.read(path);
    let key: string | undefined;
    if (bytes !== undefined) {
      const image = decodeReferencePng(bytes);
      if (image !== undefined) key = pixelKey(image);
    }
    this.cache.set(path, key);
    return key;
  }
}

export interface Rgba16Image {
  width: number;
  height: number;
  /** width * height * 4 samples, each scaled to 0..65535. */
  data: Uint16Array;
}

function pixelKey(image: Rgba16Image): string {
  const head = new Uint8Array(new Uint32Array([image.width, image.height]).buffer);
  const body = new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  return [...sha256(all).subarray(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function describePixelDiff(a: Uint8Array, b: Uint8Array): string {
  const x = decodeReferencePng(a);
  const y = decodeReferencePng(b);
  if (x === undefined || y === undefined) return "one side undecodable";
  if (x.width !== y.width || x.height !== y.height) {
    return `size ${x.width}x${x.height} → ${y.width}x${y.height}`;
  }
  let differing = 0;
  let maxDelta = 0;
  for (let i = 0; i < x.data.length; i++) {
    const d = Math.abs(x.data[i]! - y.data[i]!);
    if (d > 0) differing++;
    if (d > maxDelta) maxDelta = d;
  }
  return `${differing} of ${x.data.length} samples differ (max delta ${maxDelta}/65535)`;
}

/**
 * PNG → RGBA at 16 bits per sample, from the spec: colour types 0/2/3/4/6,
 * bit depths 1–16, tRNS (palette alpha, or a grey/RGB colour key). UPNG does
 * the inflate, unfilter and Adam7 de-interlace. Returns undefined for anything
 * that is not a decodable PNG.
 */
export function decodeReferencePng(bytes: Uint8Array): Rgba16Image | undefined {
  // Validate IHDR + the IDAT stream with the shared fail-closed precheck
  // before handing bytes to UPNG, whose pako inflate and unfilter are
  // otherwise unbounded (R2-27).
  try {
    precheckPngBytes(bytes);
  } catch {
    return undefined;
  }
  let png: {
    width: number;
    height: number;
    depth: number;
    ctype: number;
    data: Uint8Array;
    tabs: { PLTE?: number[]; tRNS?: number | number[] | Uint8Array };
  };
  const upngDecode = (b: Uint8Array): typeof png => {
    const buf = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    return (UPNG as unknown as { decode(b: ArrayBuffer): typeof png }).decode(buf);
  };
  try {
    png = upngDecode(bytes);
  } catch {
    // "Protected" packs (ItemsAdder and others) ship PNGs with every chunk CRC
    // and the zlib checksum deliberately wrong. Java ignores both and shows
    // the pixels, so that is the image the comparison must use. UPNG skips
    // chunk CRCs already; recompute only the zlib checksum and decode again.
    const repaired = repairPngStream(bytes);
    if (repaired === undefined) return undefined;
    try {
      png = upngDecode(repaired);
    } catch {
      return undefined;
    }
  }
  const { width, height, depth, ctype, data, tabs } = png;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype];
  if (channels === undefined || width <= 0 || height <= 0) return undefined;
  const bitsPerPixel = channels * depth;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  if (data.length < rowBytes * height) return undefined;

  const max = (1 << Math.min(depth, 16)) - 1;
  const scale = (v: number): number => (depth === 16 ? v : Math.round((v * 65535) / max));
  const sample = (row: number, index: number): number => {
    const base = row * rowBytes;
    if (depth === 16) return (data[base + index * 2]! << 8) | data[base + index * 2 + 1]!;
    if (depth === 8) return data[base + index]!;
    const bit = index * depth;
    return (data[base + (bit >> 3)]! >> (8 - depth - (bit & 7))) & max;
  };

  const out = new Uint16Array(width * height * 4);
  const trns = tabs.tRNS;
  const palette = tabs.PLTE;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let r: number, g: number, b: number, a: number;
      if (ctype === 3) {
        const idx = sample(y, x);
        if (palette === undefined || idx * 3 + 2 >= palette.length) return undefined;
        r = palette[idx * 3]! * 257;
        g = palette[idx * 3 + 1]! * 257;
        b = palette[idx * 3 + 2]! * 257;
        const alphas = trns as Uint8Array | number[] | undefined;
        a = alphas !== undefined && idx < alphas.length ? alphas[idx]! * 257 : 65535;
      } else if (ctype === 0) {
        const v = sample(y, x);
        r = g = b = scale(v);
        a = typeof trns === "number" && v === trns ? 0 : 65535;
      } else if (ctype === 4) {
        r = g = b = scale(sample(y, x * 2));
        a = scale(sample(y, x * 2 + 1));
      } else if (ctype === 2) {
        const vr = sample(y, x * 3);
        const vg = sample(y, x * 3 + 1);
        const vb = sample(y, x * 3 + 2);
        r = scale(vr);
        g = scale(vg);
        b = scale(vb);
        const key = trns as number[] | undefined;
        a = Array.isArray(key) && key[0] === vr && key[1] === vg && key[2] === vb ? 0 : 65535;
      } else {
        r = scale(sample(y, x * 4));
        g = scale(sample(y, x * 4 + 1));
        b = scale(sample(y, x * 4 + 2));
        a = scale(sample(y, x * 4 + 3));
      }
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = a;
    }
  }
  return { width, height, data: out };
}
