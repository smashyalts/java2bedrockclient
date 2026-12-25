import type { VirtualFs } from "../io/vfs.js";
import { parseLenientJson } from "../java/json.js";
import { fastHashString } from "../util/hash.js";
import { isVanillaTexturePath } from "./vanillaTextureRoots.js";

/**
 * Compact pack layout: same client-visible content, far fewer and shorter
 * files.
 *
 * A zip stores every file name twice plus 76 bytes of headers, and none of it
 * is compressed. A converted pack is thousands of 100-byte sprites and
 * 400-byte JSON files with 60-character names, so on real packs those headers
 * were 19–45% of the whole download. Two things fix that:
 *
 *  - names nothing outside the pack can see (textures, attachable files,
 *    geometry / animation / render controller ids) become a short counter;
 *  - geometry, animation and render controller files, which Bedrock indexes by
 *    the ids inside them and not by file name, are merged into a few files.
 *    That also lets deflate see the repetition between them, and identical
 *    entries collapse to one. Vanilla ships files with dozens of animations
 *    and geometries in the same format.
 *
 * Numbers in those files lose the digits a 32-bit float cannot hold, and
 * similar geometries are placed next to each other so deflate finds the overlap.
 *
 * Attachables hold exactly one definition per file, so those are only renamed.
 *
 * Every short name starts with a tag derived from the pack name. A client can
 * have several converted packs active, and files with equal paths override each
 * other across the stack, so plain counters would mix two packs' textures up.
 */

/**
 * Upper bound for one merged JSON file. Deflate only looks back 32 KB, so
 * bigger files compress no better and cost a phone more memory to parse.
 */
const MAX_MERGED_CHARS = 512 * 1024;

export interface CompactLayoutOptions {
  /** Identity of the pack; the short names' prefix is derived from it. */
  packName: string;
  /**
   * JSON text of everything that is shipped outside the pack and names things
   * inside it (Geyser mappings). Ids that occur in it are never changed.
   */
  externalText: string;
  /** Put renamed textures in the pack's root folder instead of `textures/`. */
  rootTextures?: boolean;
}

export interface CompactLayoutStats {
  filesBefore: number;
  filesAfter: number;
  texturesRenamed: number;
  /** Geometries, animations and render controllers dropped as exact duplicates. */
  duplicatesMerged: number;
}

type Json = Record<string, unknown>;

interface Definition {
  id: string;
  value: Json;
  /** Directory the merged file goes to, e.g. "models/entity/". */
  dir: string;
  formatVersion: string;
}

interface Family {
  suffix: string;
  idPrefix: string;
  /** Id prefix the converter generates; anything else is left alone. */
  ownPrefix: string;
  definitions: Definition[];
}

/** Four base-36 characters derived from the pack name. */
export function layoutTag(packName: string): string {
  const n = parseInt(fastHashString(packName).slice(0, 8), 16) % 36 ** 4;
  return n.toString(36).padStart(4, "0");
}

/**
 * Rewrites the pack in place. If anything fails the pack is put back as it was:
 * a half-renamed pack has dangling references, a long-named one just is bigger.
 */
export function compactLayout(vfs: VirtualFs, options: CompactLayoutOptions): CompactLayoutStats {
  const before = vfs.list().map((path) => ({ path, bytes: vfs.read(path)!, meta: vfs.originOf(path) }));
  try {
    return rewriteLayout(vfs, options);
  } catch (err) {
    for (const path of vfs.list()) vfs.delete(path);
    for (const { path, bytes, meta } of before) vfs.write(path, bytes, meta);
    throw err;
  }
}

function rewriteLayout(vfs: VirtualFs, options: CompactLayoutOptions): CompactLayoutStats {
  const tag = layoutTag(options.packName);
  const stats: CompactLayoutStats = {
    filesBefore: vfs.size,
    filesAfter: 0,
    texturesRenamed: 0,
    duplicatesMerged: 0,
  };

  // Every JSON document, parsed once. A file that does not parse may still
  // name something, so the ids in its raw text are kept as well.
  const docs = new Map<string, Json>();
  const external = new Set<string>();
  const keepIdsIn = (text: string): void => {
    for (const match of text.matchAll(ID_IN_TEXT)) external.add(match[0].replace(/\.png$/, ""));
  };
  keepIdsIn(options.externalText);
  for (const path of vfs.list({ suffix: ".json" })) {
    const text = vfs.readText(path)!;
    const value = parseLenientJson(text);
    if (isObject(value) || Array.isArray(value)) docs.set(path, value as Json);
    else keepIdsIn(text);
  }

  const geometry: Family = { suffix: ".geo.json", idPrefix: "geometry.", ownPrefix: "geometry.geyser_custom.", definitions: [] };
  const animation: Family = { suffix: ".animation.json", idPrefix: "animation.", ownPrefix: "animation.geyser_custom.", definitions: [] };
  const controller: Family = {
    suffix: ".render_controllers.json",
    idPrefix: "controller.render.",
    ownPrefix: "controller.render.gc_",
    definitions: [],
  };
  const consumed: string[] = [];
  for (const [path, doc] of docs) {
    const found =
      path.startsWith("models/") ? readGeometryFile(path, doc)
      : path.startsWith("animations/") ? readMapFile(path, doc, "animations", "animations/")
      : path.startsWith("render_controllers/") ? readMapFile(path, doc, "render_controllers", "render_controllers/")
      : undefined;
    if (found === undefined) continue;
    const family = path.startsWith("models/") ? geometry : path.startsWith("animations/") ? animation : controller;
    family.definitions.push(...found);
    consumed.push(path);
  }

  // Ids used as part of a longer string (a Molang expression, say) cannot be
  // rewritten by exact match, so those keep their name.
  const embedded = collectEmbeddedIds([...docs.values()]);
  const renames = new Map<string, string>();
  for (const family of [geometry, animation, controller]) {
    // Two files defining one id override each other by load order; leave such
    // an id alone rather than decide the winner here.
    const seen = new Map<string, number>();
    for (const d of family.definitions) seen.set(d.id, (seen.get(d.id) ?? 0) + 1);
    const byContent = new Map<string, string>();
    const kept: Definition[] = [];
    let next = 0;
    for (const d of family.definitions) {
      const own =
        d.id.startsWith(family.ownPrefix) &&
        seen.get(d.id) === 1 &&
        !embedded.has(d.id) &&
        !external.has(d.id);
      if (!own) {
        kept.push(d);
        continue;
      }
      const key = `${d.dir}\n${d.formatVersion}\n${JSON.stringify(d.value)}`;
      const same = byContent.get(key);
      if (same !== undefined) {
        renames.set(d.id, same);
        stats.duplicatesMerged++;
        continue;
      }
      const id = `${family.idPrefix}${tag}${(next++).toString(36)}`;
      renames.set(d.id, id);
      byContent.set(key, id);
      kept.push({ ...d, id });
    }
    family.definitions = kept;
  }

  let textureCount = 0;
  for (const path of vfs.list({ prefix: "textures/", suffix: ".png" })) {
    const from = path.slice(0, -4);
    if (isVanillaTexturePath(path) || embedded.has(from) || external.has(from)) continue;
    const to = `${options.rootTextures === true ? "" : "textures/"}${tag}${(textureCount++).toString(36)}`;
    const meta = vfs.originOf(path);
    const bytes = vfs.read(path)!;
    vfs.delete(path);
    vfs.write(`${to}.png`, bytes, meta);
    renames.set(from, to);
    renames.set(path, `${to}.png`);
    stats.texturesRenamed++;
  }

  // Rewrite everything that stays in place first; attachables also move.
  for (const path of consumed) {
    vfs.delete(path);
    docs.delete(path);
  }
  let attachableCount = 0;
  for (const [path, doc] of docs) {
    const isAttachable = path.startsWith("attachables/") && isObject(doc["minecraft:attachable"]);
    if (isAttachable) shortenAnimationNames(doc);
    const state = { changed: isAttachable };
    const out = renameStrings(doc, renames, state);
    if (isAttachable) {
      vfs.delete(path);
      vfs.writeText(`attachables/${tag}${(attachableCount++).toString(36)}.json`, JSON.stringify(out));
    } else if (state.changed) {
      vfs.writeText(path, JSON.stringify(out));
    }
  }

  geometry.definitions = orderBySimilarity(geometry.definitions);
  const rewrite = (value: Json): Json => renameStrings(value, renames, { changed: false }) as Json;
  writeMerged(vfs, geometry, tag, (formatVersion, group) => ({
    format_version: formatVersion,
    "minecraft:geometry": group.map((d) => ({
      ...(shortNumbers(d.value) as Json),
      description: { identifier: d.id, ...(shortNumbers(d.value["description"]) as Json) },
    })),
  }));
  writeMerged(vfs, animation, tag, (formatVersion, group) => ({
    format_version: formatVersion,
    animations: Object.fromEntries(group.map((d) => [d.id, shortNumbers(d.value)])),
  }));
  writeMerged(vfs, controller, tag, (formatVersion, group) => ({
    format_version: formatVersion,
    render_controllers: Object.fromEntries(group.map((d) => [d.id, rewrite(d.value)])),
  }));

  stats.filesAfter = vfs.size;
  return stats;
}

/** Definitions of a "minecraft:geometry" array file; undefined for any other shape. */
function readGeometryFile(path: string, doc: Json): Definition[] | undefined {
  const list = doc["minecraft:geometry"];
  const formatVersion = doc["format_version"];
  if (!Array.isArray(list) || typeof formatVersion !== "string" || Object.keys(doc).length !== 2) return undefined;
  const dir = path.split("/").slice(0, 2).join("/") + "/";
  const out: Definition[] = [];
  for (const entry of list) {
    if (!isObject(entry) || !isObject(entry["description"])) return undefined;
    const { identifier, ...description } = entry["description"];
    if (typeof identifier !== "string") return undefined;
    out.push({ id: identifier, value: { ...entry, description }, dir, formatVersion });
  }
  return out;
}

/** Definitions of an id → definition map file; undefined for any other shape. */
function readMapFile(path: string, doc: Json, key: string, dir: string): Definition[] | undefined {
  const map = doc[key];
  const formatVersion = doc["format_version"];
  if (!isObject(map) || typeof formatVersion !== "string" || Object.keys(doc).length !== 2) return undefined;
  const out: Definition[] = [];
  for (const [id, value] of Object.entries(map)) {
    if (!isObject(value)) return undefined;
    out.push({ id, value, dir, formatVersion });
  }
  return out;
}

function writeMerged(
  vfs: VirtualFs,
  family: Family,
  tag: string,
  build: (formatVersion: string, group: Definition[]) => Json,
): void {
  const groups = new Map<string, Definition[]>();
  for (const d of family.definitions) {
    const key = `${d.dir}\n${d.formatVersion}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [d]);
    else group.push(d);
  }
  let count = 0;
  for (const group of groups.values()) {
    let chunk: Definition[] = [];
    let chars = 0;
    let ids = new Set<string>();
    const flush = (): void => {
      if (chunk.length === 0) return;
      const path = `${chunk[0]!.dir}${tag}${(count++).toString(36)}${family.suffix}`;
      vfs.writeText(path, JSON.stringify(build(chunk[0]!.formatVersion, chunk)));
      chunk = [];
      chars = 0;
      ids = new Set();
    };
    for (const d of group) {
      const size = JSON.stringify(d.value).length;
      // An id defined twice must not land in one map, where one would vanish.
      if (chars + size > MAX_MERGED_CHARS || ids.has(d.id)) flush();
      chunk.push(d);
      ids.add(d.id);
      chars += size;
    }
    flush();
  }
}

/**
 * The same JSON with every number cut to the fewest digits that still give the
 * same 32-bit float, which is what the client keeps. UV arithmetic in doubles
 * leaves values like 3.6666799999999995, and those digits do not compress.
 */
function shortNumbers(value: unknown): unknown {
  if (typeof value === "number") return Number.isInteger(value) && Math.abs(value) < 10 ? value : shortNumber(value);
  if (Array.isArray(value)) return value.map(shortNumbers);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shortNumbers(v)]));
  return value;
}

function shortNumber(value: number): number {
  const float = Math.fround(value);
  if (!Number.isFinite(float)) return value;
  for (let digits = 1; digits < 10; digits++) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === float) return short;
  }
  return value;
}

const SIGNATURE_SIZE = 32;
/** Definitions compared per step; keeps packs with 10,000+ models quick. */
const SIMILARITY_WINDOW = 1500;

/**
 * Puts definitions that share cubes next to each other: a sword and its longer
 * variant, the pieces of a furniture set. Each is described by a MinHash of its
 * cubes, and the most similar remaining one goes next.
 */
function orderBySimilarity(definitions: Definition[]): Definition[] {
  const signatures = definitions.map((d) => {
    const signature = new Uint32Array(SIGNATURE_SIZE).fill(0xffffffff);
    for (const bone of Array.isArray(d.value["bones"]) ? d.value["bones"] : []) {
      for (const cube of isObject(bone) && Array.isArray(bone["cubes"]) ? bone["cubes"] : []) {
        const parts = isObject(cube) ? [[cube["origin"], cube["size"]], cube["uv"], [cube["pivot"], cube["rotation"]]] : [];
        for (const part of parts) {
          let hash = 0x811c9dc5;
          for (const c of JSON.stringify(part) ?? "") hash = Math.imul(hash ^ c.charCodeAt(0), 0x01000193);
          for (let i = 0; i < SIGNATURE_SIZE; i++) {
            hash = Math.imul(hash ^ (hash >>> 15), 0x85ebca77 + i * 2) >>> 0;
            if (hash < signature[i]!) signature[i] = hash;
          }
        }
      }
    }
    return signature;
  });
  const left = definitions.map((_, i) => i);
  const order: Definition[] = [];
  let at = 0;
  while (left.length > 0) {
    const [current] = left.splice(at, 1) as [number];
    order.push(definitions[current]!);
    const signature = signatures[current]!;
    let best = -1;
    at = 0;
    for (let i = 0; i < Math.min(left.length, SIMILARITY_WINDOW); i++) {
      const other = signatures[left[i]!]!;
      let score = 0;
      for (let k = 0; k < SIGNATURE_SIZE; k++) if (signature[k] === other[k]) score++;
      if (score > best) {
        best = score;
        at = i;
      }
    }
  }
  return order;
}

/**
 * An attachable's animation names are local to that file. They are the longest
 * repeated text in it, and each attachable is compressed on its own.
 */
function shortenAnimationNames(doc: Json): void {
  const description = (doc["minecraft:attachable"] as Json)["description"];
  if (!isObject(description)) return;
  const animations = description["animations"];
  const scripts = description["scripts"];
  if (!isObject(animations) || !isObject(scripts) || !Array.isArray(scripts["animate"])) return;
  // Every use has to be one this function understands, or nothing is renamed.
  const nameOf = (entry: unknown): string | undefined =>
    typeof entry === "string" ? entry
    : isObject(entry) && Object.keys(entry).length === 1 ? Object.keys(entry)[0]
    : undefined;
  const used = scripts["animate"].map(nameOf);
  if (used.some((name) => name === undefined || !Object.hasOwn(animations, name))) return;
  if (Object.keys(scripts).some((key) => key !== "animate" && key !== "pre_animation")) return;
  const short = new Map(Object.keys(animations).map((name, i) => [name, `a${i.toString(36)}`]));
  description["animations"] = Object.fromEntries(Object.entries(animations).map(([k, v]) => [short.get(k)!, v]));
  scripts["animate"] = scripts["animate"].map((entry: unknown) =>
    typeof entry === "string" ? short.get(entry)!
    : { [short.get(Object.keys(entry as Json)[0]!)!]: Object.values(entry as Json)[0] },
  );
}

const ID_IN_TEXT = /(?:geometry|animation|controller\.render)\.[A-Za-z0-9_.]+|textures\/[^\s"'`,;()[\]{}]+/g;

/** Ids and texture paths that occur inside a longer string somewhere. */
function collectEmbeddedIds(docs: unknown[]): Set<string> {
  const found = new Set<string>();
  const scan = (text: string): void => {
    for (const match of text.matchAll(ID_IN_TEXT)) {
      if (match[0] !== text) found.add(match[0].replace(/\.png$/, ""));
    }
  };
  const walk = (value: unknown): void => {
    if (typeof value === "string") scan(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (isObject(value)) {
      for (const [key, v] of Object.entries(value)) {
        scan(key);
        walk(v);
      }
    }
  };
  docs.forEach(walk);
  return found;
}

function renameStrings(value: unknown, renames: Map<string, string>, state: { changed: boolean }): unknown {
  const rename = (text: string): string => {
    const to = renames.get(text);
    if (to === undefined) return text;
    state.changed = true;
    return to;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return rename(v);
    if (Array.isArray(v)) return v.map(walk);
    // fromEntries defines own properties, so a "__proto__" key survives.
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [rename(k), walk(x)]));
    return v;
  };
  return walk(value);
}

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
