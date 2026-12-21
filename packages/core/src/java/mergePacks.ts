import { VirtualFs } from "../io/vfs.js";
import { readZipDetailed } from "../io/zip.js";
import { MAX_TOTAL_UNCOMPRESSED, type ByteBudget } from "../io/zipReader.js";
import { safeReportText } from "../io/pathSafe.js";
import { parseLenientJson, parseStrictJson } from "./json.js";
import { asRecord } from "./configShared.js";
import { findPackRoot } from "./javaPack.js";

/**
 * Merge several Java resource packs into one tree, the way the client would if
 * they were all enabled at once.
 *
 * Servers routinely run a stack of packs — a base pack, a furniture pack, a HUD
 * pack, a datapack's companion RP — and a Bedrock player can only be sent one.
 * Zipping them together by hand does not work: the archives collide on
 * `pack.mcmeta`, on `sounds.json`, on the atlas and font files that every pack
 * appends to, and whichever copy lands last silently deletes the others'
 * entries.
 *
 * So paths fall into two classes:
 *
 *   *Additive* files (sounds.json, lang, atlases, fonts, pack.mcmeta) are
 *   **deep merged** — every pack's entries survive. These are the ones a naive
 *   file-level merge destroys, and they are why this module exists.
 *
 *   Everything else (textures, models, item definitions) is a single asset that
 *   only one pack can own. The highest-priority pack keeps it and the collision
 *   is reported, so a texture quietly losing to another pack is visible rather
 *   than a mystery in game.
 *
 * Priority is list order, first wins — matching Minecraft, where the pack at the
 * top of the selection list overrides the ones beneath it.
 */

export interface MergeInput {
  /** Display name used in conflict reports (usually the uploaded filename). */
  name: string;
  bytes: Uint8Array;
}

export interface MergeConflict {
  path: string;
  /** Pack whose copy is in the output. */
  kept: string;
  /** Packs whose copy was dropped. */
  overridden: string[];
}

/** An additive file where a key existed in more than one pack. */
export interface MergedFile {
  path: string;
  /** How many packs contributed entries. */
  sources: number;
  /** Keys a later pack also defined, which the earlier pack's value won. */
  shadowedKeys: string[];
}

export interface MergeResult {
  vfs: VirtualFs;
  /** Entries no reader could extract, per source pack. */
  unreadable: { pack: string; name: string; reason: string }[];
  /** Source packs that could not be opened at all. */
  failedPacks: string[];
  /** Single-owner paths more than one pack supplied. */
  conflicts: MergeConflict[];
  /** Additive files combined from several packs. */
  mergedFiles: MergedFile[];
  /** Per-pack file counts, in priority order. */
  packs: { name: string; files: number }[];
  /** Overlay resolution, for each pack that declares overlays. */
  overlays: ({ pack: string } & OverlayResult)[];
}

export interface OverlayResult {
  /** The Java pack format overlays were resolved for. */
  target: number | undefined;
  /** Overlays applied, in the order applied, with the asset files each supplied. */
  applied: { directory: string; files: number; notes?: string[] }[];
  /** Overlays for other versions, left out. */
  skipped: string[];
}

/**
 * Resolve a pack's overlays (pack.mcmeta `overlays.entries`, 1.20.2+) into its
 * base tree, the way a Java client of one particular version would.
 *
 * Overlays are sub-packs in folders at the pack root, each declaring the pack
 * formats it applies to. Packs ship them for exactly the content that differs
 * between versions — item definitions, models, atlases, equipment — and some
 * put whole feature sets there (one real pack had 12,000 BetterModel files
 * only in overlays). The converter used to read `assets/` alone, so all of that
 * was invisible.
 *
 * The version mimicked is the newest one the pack itself targets: the highest
 * of its `pack_format`, its `min_format`, and every overlay's lower bound. That
 * is the client the author last built for, and Geyser servers run current Java.
 * Matching overlays apply in list order, later ones winning. Additive files
 * (lang, sounds.json, atlases, fonts) merge with the base copy, overlay first,
 * because the client stacks those across layers instead of replacing them.
 * Every declared overlay folder is removed afterwards, so stale versions never
 * reach the converter or show up as merge conflicts.
 */
export function applyOverlays(vfs: VirtualFs, root: string): OverlayResult {
  const none: OverlayResult = { target: undefined, applied: [], skipped: [] };
  const meta = asRecord(parseLenientJson(vfs.readText(root + "pack.mcmeta") ?? ""));
  const entries = asRecord(meta?.["overlays"])?.["entries"];
  if (!Array.isArray(entries)) return none;
  const overlayMap = new Map<string, { directory: string; min?: number; max?: number }>();
  // Bound the declared overlay list: every entry used to scan the whole VFS
  // path list, so a multi-MB pack.mcmeta of overlay entries was quadratic in
  // pack size before any overlay was applied (R2-24). Duplicate directories
  // are folded into ONE entry (range union): processing a duplicate after the
  // first pass deleted its files reported a spurious 0-file "applied" and, if
  // the first entry's range did not match, silently lost the overlay (R3-F12).
  const MAX_OVERLAYS = 1024;
  const lowerMin = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : b === undefined ? a : Math.min(a, b);
  const higherMax = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : b === undefined ? a : Math.max(a, b);
  for (const raw of entries.slice(0, MAX_OVERLAYS)) {
    const entry = asRecord(raw);
    const directory = entry?.["directory"];
    if (entry === undefined || typeof directory !== "string") continue;
    // The spec allows [a-z0-9_.-]; anything else (or the base folders
    // themselves) is not an overlay this can safely move.
    if (!/^[a-z0-9_.-]+$/.test(directory) || directory === "assets" || directory === "data") continue;
    const range = overlayRange(entry);
    if (range === undefined) continue;
    const prev = overlayMap.get(directory);
    overlayMap.set(directory, {
      directory,
      min: lowerMin(prev?.min, range.min),
      max: higherMax(prev?.max, range.max),
    });
  }
  const overlays = [...overlayMap.values()];
  if (overlays.length === 0) return none;

  const pack = asRecord(meta?.["pack"]) ?? {};
  // Loop instead of Math.max(...known): 200k overlay entries overflowed the
  // argument stack and failed the pack as unreadable (R2-24).
  let target: number | undefined;
  const consider = (declared: number | undefined): void => {
    if (declared !== undefined && (target === undefined || declared > target)) target = declared;
  };
  consider(formatMajor(pack["pack_format"]));
  consider(formatMajor(pack["min_format"]));
  for (const o of overlays) consider(o.min);

  const result: OverlayResult = { target, applied: [], skipped: [] };
  const encoder = new TextEncoder();
  const removedDirs = new Set<string>();
  const removedPaths = new Set<string>();
  const allPaths = vfs.list();
  /** Paths under `prefix` from the snapshot, via binary search (list is sorted). */
  const filesUnder = (prefix: string): string[] => {
    let lo = 0;
    let hi = allPaths.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (allPaths[mid]! < prefix) lo = mid + 1;
      else hi = mid;
    }
    const out: string[] = [];
    for (let i = lo; i < allPaths.length; i++) {
      const p = allPaths[i]!;
      if (!p.startsWith(prefix)) break;
      if (!removedPaths.has(p)) out.push(p);
    }
    return out;
  };
  for (const overlay of overlays) {
    const prefix = root + overlay.directory + "/";
    const files = filesUnder(prefix);
    const applies =
      target !== undefined &&
      (overlay.min === undefined || overlay.min <= target) &&
      (overlay.max === undefined || target <= overlay.max);
    if (applies && files.length > 0) {
      let count = 0;
      const notes: string[] = [];
      for (const path of files) {
        const rel = path.slice(prefix.length);
        // pack.mcmeta and pack.png inside an overlay are ignored by the
        // client; data/ is a datapack's business, not the resource pack's.
        if (!rel.startsWith("assets/")) continue;
        const bytes = vfs.read(path)!;
        const dest = root + rel;
        const base = isAdditive(rel) ? vfs.readText(dest) : undefined;
        let baseDoc = base !== undefined ? parseStrictJson(base) : undefined;
        let topDoc = baseDoc !== undefined ? parseStrictJson(vfs.readText(path) ?? "") : undefined;
        if (baseDoc !== undefined && !mergeSafe(baseDoc)) baseDoc = undefined;
        if (topDoc !== undefined && !mergeSafe(topDoc)) topDoc = undefined;
        if (baseDoc !== undefined && topDoc !== undefined) {
          const shadowed: string[] = [];
          try {
            vfs.write(
              dest,
              encoder.encode(JSON.stringify(mergeAdditive(rel, [topDoc, baseDoc], shadowed))),
            );
          } catch {
            // Pathological value rejected by JSON.stringify despite the depth
            // check: keep the overlay copy rather than aborting the whole pack.
            notes.push(`${rel}: additive merge failed — overlay copy replaces the base entry whole`);
            vfs.write(dest, bytes);
          }
          if (shadowed.length > 0) {
            const shown = shadowed.slice(0, 8).map(displayKey);
            notes.push(
              `${rel}: ${shadowed.length} key(s) from the base pack shadowed by the overlay (${shown.join(", ")}${shadowed.length > 8 ? ", …" : ""})`,
            );
          }
        } else {
          // An additive file that does not parse on either side cannot be
          // merged; the overlay copy replaces the base whole. Say so for a
          // broken overlay too — that silently wiped a valid base (R2-23).
          // A NEW file (no base) loses nothing, so it gets no note (R3-F12).
          if (isAdditive(rel) && base !== undefined) {
            if (baseDoc === undefined) {
              notes.push(`${rel}: additive file could not be merged — overlay copy replaces the base entry whole`);
            } else {
              notes.push(`${rel}: overlay copy is not valid JSON — replaces the base entry whole`);
            }
          }
          vfs.write(dest, bytes);
        }
        count++;
      }
      result.applied.push({ directory: overlay.directory, files: count, ...(notes.length > 0 ? { notes } : {}) });
    } else {
      result.skipped.push(overlay.directory);
    }
    if (files.length > 0) removedDirs.add(overlay.directory);
    for (const path of files) {
      removedPaths.add(path);
      vfs.delete(path);
    }
  }
  // Every overlay folder that existed has now been folded in (or skipped) and
  // deleted, so root `overlays.entries` would point at directories that no
  // longer exist. Drop those entries so the merged pack does not tell the
  // client to look for them; declarations whose folder was never present are
  // left alone.
  const metaPath = root + "pack.mcmeta";
  const metaText = vfs.readText(metaPath);
  const doc = asRecord(parseLenientJson(metaText ?? ""));
  const overlaysSection = asRecord(doc?.["overlays"]);
  if (removedDirs.size > 0 && doc !== undefined && overlaysSection !== undefined && Array.isArray(overlaysSection["entries"])) {
    const surviving = (overlaysSection["entries"] as unknown[]).filter((entry) => {
      const dir = asRecord(entry)?.["directory"];
      return typeof dir === "string" && !removedDirs.has(dir);
    });
    if (surviving.length !== overlaysSection["entries"].length) {
      if (surviving.length === 0) delete doc["overlays"];
      else doc["overlays"] = { ...overlaysSection, entries: surviving };
      vfs.writeText(metaPath, JSON.stringify(doc));
    }
  }
  return result;
}

/**
 * An overlay's format range. Newer packs say `min_format`/`max_format` (an int,
 * or `[major, minor]`); older ones say `formats` (an int, `[min, max]`, or
 * `{min_inclusive, max_inclusive}`); many say both. Only majors matter here.
 */
function overlayRange(entry: Record<string, unknown>): { min?: number; max?: number } | undefined {
  let min = formatMajor(entry["min_format"]);
  let max = formatMajor(entry["max_format"]);
  const formats = entry["formats"];
  if (typeof formats === "number") {
    min ??= formatMajor(formats);
    max ??= formatMajor(formats);
  } else if (Array.isArray(formats) && formats.length > 0) {
    min ??= formatMajor(formats[0]);
    max ??= formatMajor(formats[formats.length - 1]);
  } else {
    const range = asRecord(formats);
    if (range !== undefined) {
      min ??= formatMajor(range["min_inclusive"]);
      max ??= formatMajor(range["max_inclusive"]);
    }
  }
  return min === undefined && max === undefined ? undefined : { min, max };
}

/** Major pack format from an int or a `[major, minor]` pair. */
function formatMajor(raw: unknown): number | undefined {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : undefined;
}

/** One pack's contribution to an additive path. */
interface Contribution {
  pack: string;
  /** Parsed document, or undefined when the file did not parse. */
  doc: unknown;
  bytes: Uint8Array;
}

/**
 * Read and combine every pack.
 *
 * A single input is returned untouched — not even re-serialised — so a one-pack
 * conversion behaves exactly as it did before merging existed. This matters
 * because the lenient parser recovers what it can from a malformed file, and
 * writing that recovery back over the original would discard whatever it could
 * not parse before any stage ever saw it. For the same reason the multi-pack
 * path parses additive files with {@link parseStrictJson}.
 */
export function mergeJavaPacks(inputs: MergeInput[]): MergeResult {
  const result: MergeResult = {
    vfs: new VirtualFs(),
    unreadable: [],
    failedPacks: [],
    conflicts: [],
    mergedFiles: [],
    packs: [],
    overlays: [],
  };

  const opened: { name: string; vfs: VirtualFs; root: string }[] = [];
  // One shared decompression budget across every input pack (R3-F10): each
  // pack previously got its own 512 MB allowance while all VFSs stayed alive,
  // so a handful of small deflate-bomb zips could exhaust the browser tab.
  const mergeBudget: ByteBudget = { remaining: MAX_TOTAL_UNCOMPRESSED };
  for (const input of inputs) {
    try {
      const read = readZipDetailed(input.bytes, mergeBudget);
      for (const entry of read.failed) {
        result.unreadable.push({ pack: input.name, name: entry.name, reason: entry.reason });
      }
      const root = findPackRoot(read.vfs);
      // Overlays belong to their own pack's base, so they are resolved here,
      // before the pack competes with the others for paths.
      const overlays = applyOverlays(read.vfs, root);
      if (overlays.applied.length > 0 || overlays.skipped.length > 0) {
        result.overlays.push({ pack: input.name, ...overlays });
      }
      opened.push({ name: input.name, vfs: read.vfs, root });
      result.packs.push({ name: input.name, files: read.vfs.list().length });
    } catch (error) {
      result.failedPacks.push(input.name);
      result.unreadable.push({
        pack: input.name,
        name: input.name,
        reason: error instanceof Error ? error.message : "unreadable archive",
      });
    }
  }

  if (opened.length === 1) {
    result.vfs = opened[0]!.vfs;
    return result;
  }

  // path -> the packs that supplied it, in priority order. Keyed for O(1)
  // conflict lookup: two packs overriding a common base collide on thousands of
  // paths, and a linear scan of the conflict list would make that quadratic.
  const owners = new Map<string, string[]>();
  const conflicts = new Map<string, MergeConflict>();
  const additive = new Map<string, Contribution[]>();

  for (const pack of opened) {
    for (const path of pack.vfs.list()) {
      const bytes = pack.vfs.read(path);
      if (bytes === undefined) continue;
      // Packs zipped from their containing folder sit one directory deep. Strip
      // each pack's own root so every tree lands at a common one — otherwise
      // JavaPack.open resolves a single root and everything under the others is
      // invisible, with no conflict and no error to show for it.
      if (!path.startsWith(pack.root)) continue;
      const rel = path.slice(pack.root.length);
      if (rel === "") continue;

      if (isAdditive(rel)) {
        const list = additive.get(rel) ?? [];
        let doc = parseStrictJson(pack.vfs.readText(path) ?? "");
        if (doc !== undefined && !mergeSafe(doc)) doc = undefined;
        list.push({ pack: pack.name, doc, bytes });
        additive.set(rel, list);
        continue;
      }

      const seen = owners.get(rel);
      if (seen === undefined) {
        owners.set(rel, [pack.name]);
        result.vfs.write(rel, bytes);
        continue;
      }
      // A later pack lost this path; record it unless it is byte-identical
      // (packs sharing a common upstream asset is not a conflict).
      seen.push(pack.name);
      const existing = result.vfs.read(rel);
      if (existing !== undefined && !sameBytes(existing, bytes)) {
        recordConflict(conflicts, rel, seen[0]!, pack.name);
      }
    }
  }

  // Combine the additive files now that every contributor is known.
  const encoder = new TextEncoder();
  for (const [path, contributions] of additive) {
    const first = contributions[0]!;
    if (contributions.length === 1) {
      // Sole contributor: keep its bytes verbatim rather than round-tripping
      // through the parser.
      result.vfs.write(path, first.bytes);
      continue;
    }
    // A file we cannot parse cannot be merged, so the path falls back to
    // single-owner semantics — first pack wins, and the rest are reported.
    // Without this a later pack's parsed copy would overwrite an earlier
    // pack's unparseable one, inverting priority silently.
    const unparsed = contributions.filter((c) => c.doc === undefined);
    if (unparsed.length > 0) {
      result.vfs.write(path, first.bytes);
      for (const loser of contributions.slice(1)) {
        if (!sameBytes(first.bytes, loser.bytes)) {
          recordConflict(conflicts, path, first.pack, loser.pack);
        }
      }
      continue;
    }

    const shadowed: string[] = [];
    let combined: unknown;
    try {
      combined = mergeAdditive(path, contributions.map((c) => c.doc), shadowed);
      result.vfs.write(path, encoder.encode(JSON.stringify(combined)));
    } catch {
      // One pathological additive file must not abort the whole merge: fall
      // back to first-pack-wins bytes and record the conflicts.
      result.vfs.write(path, first.bytes);
      for (const loser of contributions.slice(1)) {
        if (!sameBytes(first.bytes, loser.bytes)) recordConflict(conflicts, path, first.pack, loser.pack);
      }
      continue;
    }
    result.mergedFiles.push({
      path,
      sources: contributions.length,
      shadowedKeys: shadowed.slice(0, 64).map((k) => displayKey(k)),
    });
  }

  result.conflicts = [...conflicts.values()];
  return result;
}

function recordConflict(
  conflicts: Map<string, MergeConflict>,
  path: string,
  kept: string,
  overridden: string,
): void {
  const existing = conflicts.get(path);
  if (existing === undefined) conflicts.set(path, { path, kept, overridden: [overridden] });
  else existing.overridden.push(overridden);
}

/**
 * Where this pack's root sits inside its archive, mirroring
 * {@link JavaPack.open}: "" normally, or "Folder/" when the pack was zipped
 * from its containing directory.
 */
/**
 * Files every pack appends to rather than owns. Overwriting one of these drops
 * the other packs' entries entirely — a pack's sounds go silent, its glyphs
 * vanish, its atlas sources stop being stitched.
 */
function isAdditive(path: string): boolean {
  if (path === "pack.mcmeta" || path.endsWith("/pack.mcmeta")) return true;
  if (!path.endsWith(".json")) return false;
  return (
    /(?:^|\/)assets\/[^/]+\/sounds\.json$/.test(path) ||
    /(?:^|\/)assets\/[^/]+\/lang\/[^/]+\.json$/.test(path) ||
    /(?:^|\/)assets\/[^/]+\/atlases\/[^/]+\.json$/.test(path) ||
    /(?:^|\/)assets\/[^/]+\/font\/[^/]+\.json$/.test(path)
  );
}

/** Dispatch an additive path to the merge its schema needs. */
function mergeAdditive(path: string, docs: unknown[], shadowed: string[]): unknown {
  if (path === "pack.mcmeta" || path.endsWith("/pack.mcmeta")) return mergePackMeta(docs);
  if (/(?:^|\/)assets\/[^/]+\/atlases\//.test(path)) return mergeListField(docs, "sources");
  if (/(?:^|\/)assets\/[^/]+\/font\//.test(path)) return mergeListField(docs, "providers");
  if (/(?:^|\/)assets\/[^/]+\/sounds\.json$/.test(path)) return mergeSounds(docs, shadowed);
  // lang: flat key -> value maps; first pack wins a shared key.
  return mergeKeys(docs, shadowed);
}

/**
 * Shallow key union, first contributor winning a duplicate key. Shared keys are
 * recorded: they are a real (if small) loss, and the report must not claim
 * every pack's entries survived when one pack's value was dropped.
 */
function mergeKeys(docs: unknown[], shadowed: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const seenShadowed = new Set<string>();
  for (const doc of docs) {
    const obj = asRecord(doc);
    if (obj === undefined) continue;
    for (const [key, value] of Object.entries(obj)) {
      if (Object.hasOwn(out, key)) {
        if (!seenShadowed.has(key)) {
          seenShadowed.add(key);
          shadowed.push(key);
        }
        continue;
      }
      setOwn(out, key, value);
    }
  }
  return out;
}

/**
 * True when a parsed value can be merged and re-serialised safely. Native
 * JSON.parse accepts extremely deep input (~200k brackets); `JSON.stringify`
 * on it throws RangeError, which used to abort conversion or fail a pack
 * (R3-F02). Values past the depth cap are treated as unparseable so the
 * existing fallback (first pack's bytes + conflict note) applies.
 */
function mergeSafe(value: unknown, maxDepth = 150): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = stack.pop()!;
    if (v === null || typeof v !== "object") continue;
    if (d > maxDepth) return false;
    if (Array.isArray(v)) {
      for (const x of v) stack.push([x, d + 1]);
    } else {
      for (const x of Object.values(v as Record<string, unknown>)) stack.push([x, d + 1]);
    }
  }
  return true;
}

/** Display a shadowed key safely in a report note (length + control chars). */
function displayKey(key: string): string {
  return safeReportText(key, 120);
}

/** Define a key as an own data property — `__proto__` included. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Merge Java `sounds.json` files the way the client stacks packs (docs are
 * ordered highest priority first).
 *
 * For a shared event the `sounds` arrays are concatenated (higher-priority
 * pack's entries first), other event fields keep the first pack's value and
 * record a shadow. `replace: true` replaces the packs BELOW that document:
 *  - a higher-priority `replace: true` discards lower packs' sounds and fields
 *    for that event entirely;
 *  - a lower-priority `replace: true` does NOT erase a higher pack's event —
 *    it only stops even-lower packs from contributing (R2-22).
 */
function mergeSounds(docs: unknown[], shadowed: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const mergedLists = new Map<string, unknown[]>();
  /** Events whose defining (higher) document had replace:true — lower docs ignored. */
  const replacedEvents = new Set<string>();
  const seenShadowed = new Set<string>();
  const noteShadow = (key: string): void => {
    if (!seenShadowed.has(key)) {
      seenShadowed.add(key);
      shadowed.push(key);
    }
  };
  for (const doc of docs) {
    const obj = asRecord(doc);
    if (obj === undefined) continue;
    for (const [key, value] of Object.entries(obj)) {
      const incoming = asRecord(value);
      const existing = asRecord(out[key]);
      if (incoming === undefined) {
        // Non-object event definitions: first wins.
        if (replacedEvents.has(key)) {
          noteShadow(key);
          continue;
        }
        if (Object.hasOwn(out, key)) noteShadow(key);
        else setOwn(out, key, value);
        continue;
      }
      const sounds = Array.isArray(incoming["sounds"]) ? [...(incoming["sounds"] as unknown[])] : [];
      if (!Object.hasOwn(out, key)) {
        const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const [k, v] of Object.entries(incoming)) setOwn(copy, k, v);
        setOwn(copy, "sounds", sounds);
        setOwn(out, key, copy);
        mergedLists.set(key, sounds);
        if (incoming["replace"] === true) replacedEvents.add(key);
        continue;
      }
      if (existing === undefined) {
        // An earlier non-object definition already owns this event: first wins.
        noteShadow(key);
        continue;
      }
      if (replacedEvents.has(key)) {
        // A higher-priority pack replaced the event wholesale: this pack's
        // definition (sounds AND fields) is not part of the merged event.
        noteShadow(key);
        continue;
      }
      for (const [k, v] of Object.entries(incoming)) {
        if (k === "sounds" || k === "replace") continue;
        if (Object.hasOwn(existing, k)) {
          if (JSON.stringify(existing[k]) !== JSON.stringify(v)) noteShadow(key);
        } else {
          setOwn(existing, k, v);
        }
      }
      const list = mergedLists.get(key) ?? (Array.isArray(existing["sounds"]) ? (existing["sounds"] as unknown[]) : []);
      list.push(...sounds);
      setOwn(existing, "sounds", list);
      mergedLists.set(key, list);
      // This document's replace discards everything BELOW it, not above it.
      if (incoming["replace"] === true) replacedEvents.add(key);
    }
  }
  return out;
}

/**
 * Concatenate one array field across packs (atlas `sources`, font `providers`),
 * dropping entries that are structurally identical so a shared upstream file
 * does not get stitched or drawn twice.
 */
function mergeListField(docs: unknown[], field: string): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const items: unknown[] = [];
  const seen = new Set<string>();
  for (const doc of docs) {
    const obj = asRecord(doc);
    if (obj === undefined) continue;
    for (const [key, value] of Object.entries(obj)) {
      if (key !== field && !Object.hasOwn(out, key)) setOwn(out, key, value);
    }
    const list = obj[field];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const fingerprint = JSON.stringify(entry);
      if (seen.has(fingerprint)) continue;
      seen.add(fingerprint);
      items.push(entry);
    }
  }
  out[field] = items;
  return out;
}

/**
 * Combine pack.mcmeta.
 *
 * Every top-level section is carried over (`language`, `filter`, … — not just
 * `pack` and `overlays`), overlay entries are unioned by directory since each
 * pack brings its own, and the declared format range only ever widens: the
 * merged pack must still load on every client any input pack supported. A pack
 * that declares `supported_formats` gets that range honoured rather than having
 * it recomputed from `pack_format` alone, which would narrow it.
 */
function mergePackMeta(docs: unknown[]): unknown {
  // Plain objects with defineProperty: "__proto__" stays an own data key
  // instead of hitting the setter and vanishing from the output (R2-25).
  const out: Record<string, unknown> = {};
  const packSection: Record<string, unknown> = {};
  const overlays: unknown[] = [];
  const overlayDirs = new Set<string>();
  let format: number | undefined;
  let min: number | undefined;
  let max: number | undefined;

  for (const doc of docs) {
    const obj = asRecord(doc);
    if (obj === undefined) continue;
    for (const [key, value] of Object.entries(obj)) {
      if (key !== "pack" && key !== "overlays" && !Object.hasOwn(out, key)) setOwn(out, key, value);
    }
    const pack = asRecord(obj["pack"]);
    if (pack !== undefined) {
      for (const [key, value] of Object.entries(pack)) {
        if (!Object.hasOwn(packSection, key)) setOwn(packSection, key, value);
      }
      const declared = formatRange(pack);
      format = pickMax(format, pack["pack_format"]);
      min = pickMin(min, declared.min);
      max = pickMax(max, declared.max);
    }
    const entries = asRecord(obj["overlays"])?.["entries"];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const dir = asRecord(entry)?.["directory"];
      if (typeof dir !== "string" || overlayDirs.has(dir)) continue;
      overlayDirs.add(dir);
      overlays.push(entry);
    }
  }

  if (format !== undefined) packSection["pack_format"] = format;
  if (min !== undefined) packSection["min_format"] = min;
  if (max !== undefined) packSection["max_format"] = max;
  // supported_formats has to agree with the widened range, or the client
  // rejects the pack on the versions the range just gained.
  if (min !== undefined && max !== undefined) packSection["supported_formats"] = [min, max];

  out["pack"] = packSection;
  if (overlays.length > 0) out["overlays"] = { entries: overlays };
  return out;
}

/**
 * The format range one pack declares. `supported_formats` may be a two-element
 * array or an object with `min_inclusive`/`max_inclusive`; either way it is
 * authoritative and wider than `pack_format` alone.
 */
function formatRange(pack: Record<string, unknown>): { min?: number; max?: number } {
  let min = numberOf(pack["min_format"]);
  let max = numberOf(pack["max_format"]);
  const supported = pack["supported_formats"];
  if (Array.isArray(supported) && supported.length === 2) {
    min = pickMin(min, supported[0]);
    max = pickMax(max, supported[1]);
  } else {
    const range = asRecord(supported);
    if (range !== undefined) {
      min = pickMin(min, range["min_inclusive"]);
      max = pickMax(max, range["max_inclusive"]);
    } else {
      const single = numberOf(supported);
      if (single !== undefined) {
        min = pickMin(min, single);
        max = pickMax(max, single);
      }
    }
  }
  const format = numberOf(pack["pack_format"]);
  return { min: pickMin(min, format), max: pickMax(max, format) };
}

function numberOf(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function pickMax(current: number | undefined, raw: unknown): number | undefined {
  const value = numberOf(raw);
  if (value === undefined) return current;
  return current === undefined ? value : Math.max(current, value);
}

function pickMin(current: number | undefined, raw: unknown): number | undefined {
  const value = numberOf(raw);
  if (value === undefined) return current;
  return current === undefined ? value : Math.min(current, value);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
