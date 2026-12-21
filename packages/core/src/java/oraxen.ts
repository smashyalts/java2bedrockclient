import { load } from "js-yaml";
import { readZipDetailed } from "../io/zip.js";
import type { ByteBudget } from "../io/zipReader.js";
import type { VirtualFs } from "../io/vfs.js";
import {
  displayContextOf,
  isNoneTransform,
  parseColor,
  parseScaleMagnitude,
  stripFormatting,
  stripNamespace,
  type ConfigHints,
  type FurnitureTransform,
} from "./configShared.js";
import {
  finalizeCraftEngine,
  isCraftEngineDoc,
  newCraftEngineState,
  parseCraftEngineDoc,
  type CraftEngineState,
} from "./craftEngine.js";
import { isDatapack, parseDatapack } from "./datapack.js";

/**
 * Extracts base-item hints from item-plugin server config YAMLs.
 *
 * Oraxen/Nexo (plugins/Oraxen/items/*.yml):
 *   ruby_sword:
 *     displayname: "&cRuby Sword"
 *     material: DIAMOND_SWORD
 *     Pack: { ... }
 *
 * ItemsAdder (plugins/ItemsAdder/contents/&lt;ns&gt;/configs/*.yml):
 *   info:
 *     namespace: myitems
 *   items:
 *     ruby_sword:
 *       resource:
 *         material: DIAMOND_SWORD
 *         model_path: item/ruby_sword
 *
 * CraftEngine's layout is different enough to warrant its own parser — see
 * {@link ./craftEngine.ts} — but it produces the same hints and its documents
 * are routed here, so callers pass every plugin's config zips to one function.
 *
 * The item key doubles as the item-model / model name, and the material is
 * the vanilla item the server actually gives players — exactly the "host
 * item" our Geyser mappings need, so parsing these files removes manual
 * per-item base assignment entirely.
 */
export type OraxenHints = ConfigHints & {
  /** Parsed config-zip VFSs, reused by the ModelEngine scan (no second inflate). */
  sources?: VirtualFs[];
};

/** Maximum plugin config zips parsed for one conversion. */
export const MAX_CONFIG_ZIPS = 16;
/** Shared uncompressed-byte budget across every plugin config zip. */
export const MAX_CONFIG_ZIP_BYTES = 512 * 1024 * 1024;

export function parseOraxenConfigZip(zipBytes: Uint8Array): OraxenHints {
  return parseOraxenConfigZips([zipBytes]);
}

/**
 * Parse any number of plugin config zips (Nexo/Oraxen items, ItemsAdder
 * contents, CraftEngine configuration, HMCCosmetics cosmetics — in any
 * combination and order) into one merged hint set. Cross-zip references (an
 * HMCC backpack pointing at a Nexo item by material+cmd, a CraftEngine
 * furniture block displaying an item defined in another file) resolve after all
 * files are read.
 */
export function parseOraxenConfigZips(zips: Uint8Array[]): OraxenHints {
  // Null-prototype hint tables: keys come from plugin configs / the pack, so a
  // key like "constructor" or "__proto__" must be stored as an ordinary entry
  // rather than hitting Object.prototype (R-09/R-29).
  const hints: OraxenHints = {
    baseItems: Object.create(null) as Record<string, string>,
    displayNames: Object.create(null) as Record<string, string>,
    equippables: Object.create(null) as Record<string, { asset: string; slot: string }>,
    colors: Object.create(null) as Record<string, number>,
    cmdKeys: Object.create(null) as Record<string, string>,
    backpacks: [],
    furniture: [],
    furnitureTransforms: Object.create(null) as Record<string, FurnitureTransform>,
    files: 0,
    items: 0,
    sources: [],
  };
  const backpackSet = new Set<string>();
  const furnitureSet = new Set<string>();
  // Pre-pass: collect every top-level entry across all zips so `template:`
  // references (Nexo templates that carry the material/model, often in a
  // separate core file) resolve regardless of file/zip order. Each zip is
  // opened once and each YAML is parsed once; both passes share the parsed
  // documents (the zip and YAML used to be read twice per upload).
  const templates = new Map<string, Record<string, unknown>>();
  const opened: { vfs: VirtualFs; docs: Map<string, unknown> }[] = [];
  // One decompression budget shared by every config zip: each archive having
  // its own 512 MB allowance let a handful of small zips exhaust the worker
  // (R2-26). The parsed VFSs are kept and handed to the ModelEngine scan so
  // the zips are inflated once, not twice.
  const budget: ByteBudget = { remaining: MAX_CONFIG_ZIP_BYTES };
  for (const zipBytes of zips.slice(0, MAX_CONFIG_ZIPS)) {
    const { vfs } = readZipDetailed(zipBytes, budget);
    const docs = new Map<string, unknown>();
    for (const path of listYaml(vfs)) {
      const text = vfs.readText(path);
      if (text === undefined) continue;
      let doc: unknown;
      try {
        doc = load(text);
      } catch {
        doc = undefined;
      }
      docs.set(path, doc);
      collectTemplateDoc(doc, templates);
    }
    opened.push({ vfs, docs });
  }
  const craftEngine = newCraftEngineState();
  for (const { vfs, docs } of opened) {
    parseOne(vfs, docs, hints, backpackSet, furnitureSet, templates, craftEngine);
  }
  // Resolve material+cmd backpack refs now that every item is known.
  for (const ref of backpackSet) {
    if (ref.includes("|") && hints.cmdKeys[ref] !== undefined) backpackSet.add(hints.cmdKeys[ref]!);
  }
  finalizeCraftEngine(craftEngine, furnitureSet, hints);
  hints.backpacks = [...backpackSet].filter((k) => !k.includes("|"));
  hints.furniture = [...furnitureSet];
  hints.sources = opened.map((o) => o.vfs);
  return hints;
}

/** Every YAML file in the zip — CraftEngine packs use `.yaml`, the rest `.yml`. */
function listYaml(vfs: VirtualFs): string[] {
  return [...vfs.list({ suffix: ".yml" }), ...vfs.list({ suffix: ".yaml" })];
}

/** Collect every top-level yml entry (potential `template:` target) by key. */
function collectTemplateDoc(doc: unknown, templates: Map<string, Record<string, unknown>>): void {
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return;
  const root = doc as Record<string, unknown>;
  const add = (key: string, value: unknown): void => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      templates.set(key.toLowerCase(), value as Record<string, unknown>);
    }
  };
  for (const [key, value] of Object.entries(root)) add(key, value);
  // ItemsAdder nests item/template definitions under an `items:` section, and
  // references templates with `variant_of` (see resolveTemplate).
  const items = root["items"];
  if (items !== null && typeof items === "object" && !Array.isArray(items)) {
    for (const [key, value] of Object.entries(items as Record<string, unknown>)) add(key, value);
  }
}

/** The template a Nexo (`template`) or ItemsAdder (`variant_of`) item inherits. */
function templateRef(obj: Record<string, unknown>): string | undefined {
  const t = obj["template"];
  if (typeof t === "string") return t;
  const v = obj["variant_of"];
  return typeof v === "string" ? v : undefined;
}

/**
 * Resolve a Nexo `template:` chain: deep-merge each referenced template's fields
 * as defaults (the item's own fields win), then substitute the `<item_id>`
 * placeholder (used in template model paths) with the item's key. Returns the
 * value unchanged when it has no template.
 */
interface TemplateWork {
  nodes: number;
  /** Set once the archive-wide expansion budget is exhausted. */
  exhausted: boolean;
}

/** Hard cap on template-expansion node work per config archive (~1M nodes). */
const MAX_TEMPLATE_WORK_NODES = 1_000_000;

function countNodes(value: unknown, work: TemplateWork, cap: number): number {
  if (work.exhausted) return 0;
  let n = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    n++;
    if (++work.nodes > MAX_TEMPLATE_WORK_NODES) {
      work.exhausted = true;
      return n;
    }
    if (Array.isArray(v)) {
      for (const x of v) stack.push(x);
    } else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (k === "sounds") continue;
        stack.push(x);
      }
    }
    if (n > cap) break;
  }
  return n;
}

function hasPlaceholderDeep(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (v.includes("<item_id>")) return true;
    } else if (Array.isArray(v)) {
      for (const x of v) stack.push(x);
    } else if (v !== null && typeof v === "object") {
      for (const x of Object.values(v as Record<string, unknown>)) stack.push(x);
    }
  }
  return false;
}

function resolveTemplate(
  key: string,
  value: unknown,
  templates: Map<string, Record<string, unknown>>,
  cache?: Map<string, { merged: Record<string, unknown>; hasPlaceholder: boolean }>,
  work?: TemplateWork,
): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  const ref = templateRef(obj);
  const w = work ?? { nodes: 0, exhausted: false };
  if (ref === undefined) {
    // Very large items with placeholders are still deep-copied, so they count
    // against the same archive budget as template expansion (R3-F01).
    if (w.exhausted) return obj;
    if (hasPlaceholderDeep(obj) && countNodes(obj, w, MAX_TEMPLATE_WORK_NODES) > 0 && w.exhausted) return obj;
    return substitutePlaceholders(obj, key);
  }

  // The merged template chain depends only on the chain, not on the item, so
  // cache it per archive: N items sharing a template used to re-walk and
  // re-merge the template chain N times (O(N²) object copies).
  let entry = cache?.get(ref.toLowerCase());
  if (entry === undefined) {
    const chain: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let next: string | undefined = ref;
    // Cap the chain so a long template ladder cannot make merging quadratic.
    while (next !== undefined && !seen.has(next.toLowerCase()) && chain.length < 16) {
      seen.add(next.toLowerCase());
      const tmpl = templates.get(next.toLowerCase());
      if (tmpl === undefined) break;
      chain.push(tmpl);
      next = templateRef(tmpl);
    }
    // Merge templates root-first (deepest default).
    let merged: Record<string, unknown> = {};
    for (const t of chain.reverse()) merged = deepMerge(merged, t);
    delete merged["template"];
    delete merged["variant_of"];
    entry = { merged, hasPlaceholder: hasPlaceholderDeep(merged) };
    cache?.set(ref.toLowerCase(), entry);
  }
  const merged = entry.merged;
  // Fast path: neither side uses <item_id>, so a shallow copy of the merged
  // template plus the item's own keys is equivalent to a full deep merge and
  // avoids copying every template node per item (R3-F01: 16 KB zip → 4.9 s
  // with 3k template nodes × 1k items). Nested keys present on BOTH sides are
  // still deep-merged for correctness.
  const itemHasPlaceholder = hasPlaceholderDeep(obj);
  if (!entry.hasPlaceholder && !itemHasPlaceholder && !w.exhausted) {
    w.nodes += 1; // shallow copy cost is charged as one unit per item
    const combined: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(merged)) {
      Object.defineProperty(combined, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "template" || k === "variant_of") continue;
      const b = Object.hasOwn(combined, k) ? combined[k] : undefined;
      let mergedValue: unknown = v;
      if (
        b !== null && typeof b === "object" && !Array.isArray(b) &&
        v !== null && typeof v === "object" && !Array.isArray(v)
      ) {
        const baseNodes = countNodes(b, w, 10_000);
        if (w.exhausted) return combined;
        if (baseNodes <= 10_000) mergedValue = deepMerge(b as Record<string, unknown>, v as Record<string, unknown>);
      }
      Object.defineProperty(combined, k, { value: mergedValue, enumerable: true, writable: true, configurable: true });
    }
    return combined;
  }
  // Budget check: deep copy + substitution cost is proportional to the merged
  // template plus the item. Once the archive budget is spent, keep only the
  // item's own fields (minus template refs) instead of expanding unboundedly.
  const projected = (entry.hasPlaceholder ? countNodes(merged, w, MAX_TEMPLATE_WORK_NODES) : 0) + 1;
  if (w.exhausted || w.nodes + projected > MAX_TEMPLATE_WORK_NODES) {
    w.exhausted = true;
    const own: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (k === "template" || k === "variant_of") continue;
      Object.defineProperty(own, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    return own;
  }
  // Item fields win over the template chain.
  const combined = deepMerge(merged, obj);
  delete combined["template"];
  delete combined["variant_of"];
  return substitutePlaceholders(combined, key);
}

/** Upper bound on objects visited by one YAML walk (alias-DAG defense). */
const MAX_YAML_VISITS = 200_000;

interface MergeWalkState {
  /** Memo keyed by (base object, override object): a YAML alias merged over two
   * different bases must not reuse the first base's merge (R3-F09). */
  cache: WeakMap<object, WeakMap<object, Record<string, unknown>>>;
  visits: number;
}

/** Copy own properties onto a fresh null-prototype record (defines, never assigns). */
function copyRecord(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(base)) {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  for (const [k, v] of Object.entries(over)) {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** Deep-merge `over` onto `base` (objects merge recursively, scalars/arrays overwrite). */
function deepMerge(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
  depth = 0,
  state?: MergeWalkState,
): Record<string, unknown> {
  const st: MergeWalkState = state ?? { cache: new WeakMap<object, WeakMap<object, Record<string, unknown>>>(), visits: 0 };
  // YAML anchors can build cyclic graphs AND alias DAGs (one subgraph referenced
  // twice per level = 2^depth work). A depth cap alone bounded the stack but not
  // the work (R2-10). Memoize the merged result per visited source object so a
  // shared subgraph is expanded once, and stop recursing past a visit budget.
  st.visits++;
  if (depth > 32 || st.visits > MAX_YAML_VISITS) return copyRecord(base, over);
  let byOver = st.cache.get(base);
  const cached = byOver?.get(over);
  if (cached !== undefined) return copyRecord(base, cached);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(base)) {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  for (const [k, v] of Object.entries(over)) {
    const b = Object.hasOwn(out, k) ? out[k] : undefined;
    let merged: unknown = v;
    if (
      b !== null && typeof b === "object" && !Array.isArray(b) &&
      v !== null && typeof v === "object" && !Array.isArray(v)
    ) {
      merged = deepMerge(b as Record<string, unknown>, v as Record<string, unknown>, depth + 1, st);
    }
    Object.defineProperty(out, k, { value: merged, enumerable: true, writable: true, configurable: true });
  }
  if (byOver === undefined) {
    byOver = new WeakMap<object, Record<string, unknown>>();
    st.cache.set(base, byOver);
  }
  byOver.set(over, out);
  return out;
}

/** Replace the Nexo `<item_id>` placeholder with the item key in all strings. */
function substitutePlaceholders(
  value: unknown,
  itemId: string,
  depth = 0,
  state?: { cache: WeakMap<object, unknown>; visits: number },
): unknown {
  if (typeof value === "string") return value.replace(/<item_id>/g, itemId);
  if (value === null || typeof value !== "object") return value;
  const st = state ?? { cache: new WeakMap<object, unknown>(), visits: 0 };
  // Alias DAG: a shared node substituted once and reused (R2-10), rather than
  // re-walked once per path (2^depth for a diamond chain of anchors).
  if (st.cache.has(value)) return st.cache.get(value);
  st.visits++;
  if (depth > 32 || st.visits > MAX_YAML_VISITS) {
    st.cache.set(value, value);
    return value;
  }
  if (Array.isArray(value)) {
    const out = value.map((v) => substitutePlaceholders(v, itemId, depth + 1, st));
    st.cache.set(value, out);
    return out;
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    Object.defineProperty(out, k, {
      value: substitutePlaceholders(v, itemId, depth + 1, st),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  st.cache.set(value, out);
  return out;
}

function parseOne(
  vfs: VirtualFs,
  docs: Map<string, unknown>,
  hints: OraxenHints,
  backpackSet: Set<string>,
  furnitureSet: Set<string>,
  templates: Map<string, Record<string, unknown>>,
  craftEngine: CraftEngineState,
): void {
  // A datapack carries its item/material bindings in loot tables, recipes and
  // advancements rather than YAML, so read those too. Deliberately not an early
  // return: one upload can legitimately hold both (a zipped `plugins/` folder,
  // or a plugin shipped alongside its companion datapack), and skipping the
  // YAML loop there would drop every base item, display name, furniture flag
  // and back-cosmetic position the configs declare.
  if (isDatapack(vfs)) parseDatapack(vfs, hints);

  const templateCache = new Map<string, { merged: Record<string, unknown>; hasPlaceholder: boolean }>();
  const templateWork: TemplateWork = { nodes: 0, exhausted: false };
  for (const doc of docs.values()) {
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) continue;
    const root = doc as Record<string, unknown>;

    // CraftEngine's sections collide with ItemsAdder's `items:` but mean
    // different things, so route its documents away from the generic parser.
    if (isCraftEngineDoc(root)) {
      const ceFound = parseCraftEngineDoc(root, hints, craftEngine);
      if (ceFound > 0) {
        hints.files++;
        hints.items += ceFound;
      }
      continue;
    }

    let found = 0;
    const register = (key: string, value: unknown): void => {
      // Skip pure template definitions (ItemsAdder marks them `template: true`).
      if (value !== null && typeof value === "object" && (value as Record<string, unknown>)["template"] === true) {
        return;
      }
      // Material is optional: ItemsAdder 1.21.4+ items declare only an
      // item_model and inherit their base item from ItemsAdder's default, so we
      // still register their display name, furniture flag and model aliases
      // (the base item falls back to the modern base item downstream).
      const material = extractMaterial(value);
      const base = material !== undefined ? `minecraft:${material.toLowerCase()}` : undefined;
      const lowerKey = key.toLowerCase();
      const displayName = extractDisplayName(value);
      const color = extractColor(value);
      const aliases = extractModelAliases(value);
      const isFurniture = extractIsFurniture(value);
      const furnitureTransform = isFurniture ? extractFurnitureTransform(value) : undefined;

      // Nothing identifying → not one of our item entries.
      if (base === undefined && displayName === undefined && aliases.length === 0 && !isFurniture) return;
      found++;

      if (base !== undefined) hints.baseItems[lowerKey] = base;
      if (displayName !== undefined) hints.displayNames[lowerKey] = displayName;
      const equippable = extractEquippable(value);
      if (equippable !== undefined) hints.equippables[lowerKey] = equippable;
      if (color !== undefined) hints.colors[lowerKey] = color;
      const cmd = extractCmd(value);
      if (cmd !== undefined && base !== undefined) {
        hints.cmdKeys[`${base}|${cmd}`] = lowerKey;
        // Resolve cmd-style backpack refs (HMCC "material + model-data" form).
        if (backpackSet.has(`${base}|${cmd}`)) backpackSet.add(lowerKey);
      }
      if (isFurniture) {
        furnitureSet.add(lowerKey);
        if (furnitureTransform !== undefined) hints.furnitureTransforms[lowerKey] = furnitureTransform;
      }
      // Model-id overrides (Oraxen Components.item_model / Pack.model,
      // ItemsAdder item_model / resource.model_path) — register those names too.
      for (const alias of aliases) {
        if (base !== undefined) hints.baseItems[alias] = base;
        if (displayName !== undefined) hints.displayNames[alias] = displayName;
        if (isFurniture) {
          furnitureSet.add(alias);
          if (furnitureTransform !== undefined) hints.furnitureTransforms[alias] = furnitureTransform;
        }
        if (color !== undefined) hints.colors[alias] = color;
      }
    };

    // HMCCosmetics layout: entries with type/slot BACKPACK reference an item
    // (often a Nexo/Oraxen key via "material: nexo:<key>" or an ItemsAdder id).
    for (const value of Object.values(root)) {
      if (value === null || typeof value !== "object") continue;
      const obj = value as Record<string, unknown>;
      const kind = obj["type"] ?? obj["slot"];
      if (typeof kind !== "string" || !kind.toUpperCase().includes("BACKPACK")) continue;
      const item = obj["item"];
      if (item === null || typeof item === "undefined" || typeof item !== "object") continue;
      const material = (item as Record<string, unknown>)["material"];
      if (typeof material === "string" && material.includes(":")) {
        backpackSet.add(stripNamespace(material));
      }
      const modelData = (item as Record<string, unknown>)["model-data"];
      if (typeof material === "string" && !material.includes(":") && typeof modelData === "number") {
        // vanilla material + cmd — resolve to the config key later via cmdKeys
        backpackSet.add(`minecraft:${material.toLowerCase()}|${modelData}`);
      }
    }

    // ItemsAdder layout: items live under an "items" section.
    const iaItems = root["items"];
    if (iaItems !== null && typeof iaItems === "object" && !Array.isArray(iaItems)) {
      for (const [key, value] of Object.entries(iaItems as Record<string, unknown>)) {
        register(key, resolveTemplate(key, value, templates, templateCache, templateWork));
      }
    }
    // Oraxen/Nexo layout: items are top-level keys.
    for (const [key, value] of Object.entries(root)) {
      if (key === "items" || key === "info") continue;
      register(key, resolveTemplate(key, value, templates, templateCache, templateWork));
    }

    if (found > 0) {
      hints.files++;
      hints.items += found;
    }
  }
}

function extractMaterial(item: unknown): string | undefined {
  if (item === null || typeof item !== "object") return undefined;
  const obj = item as Record<string, unknown>;
  // Oraxen/Nexo: top-level material. ItemsAdder: resource.material.
  let material = obj["material"];
  if (material === undefined) {
    const resource = obj["resource"];
    if (resource !== null && typeof resource === "object") {
      material = (resource as Record<string, unknown>)["material"];
      // ItemsAdder defaults to PAPER when a generated item omits material.
      if (material === undefined && (resource as Record<string, unknown>)["generate"] === true) {
        material = "PAPER";
      }
    }
  }
  return typeof material === "string" && /^[A-Za-z_]+$/.test(material) ? material : undefined;
}

function extractModelAliases(item: unknown): string[] {
  const aliases: string[] = [];
  if (item === null || typeof item !== "object") return aliases;
  const obj = item as Record<string, unknown>;
  const components = obj["Components"];
  if (components !== null && typeof components === "object") {
    const itemModel = (components as Record<string, unknown>)["item_model"];
    if (typeof itemModel === "string") aliases.push(stripNamespace(itemModel));
  }
  // Custom plugins (e.g. oxywire): top-level `item-model` / `item_model`, whose
  // path can be nested (oxywire:cosmetics/hats/farmer_hat). Register both the
  // full path (matches the modern item-model lookup) and the last segment
  // (matches the model's last-segment lookup).
  const topModel = obj["item-model"] ?? obj["item_model"];
  if (typeof topModel === "string") {
    aliases.push(stripNamespace(topModel));
    const last = topModel.split("/").pop();
    if (last !== undefined && last !== topModel) aliases.push(stripNamespace(last));
  }
  const pack = obj["Pack"];
  if (pack !== null && typeof pack === "object") {
    const model = (pack as Record<string, unknown>)["model"];
    if (typeof model === "string") aliases.push(stripNamespace(model));
  }
  // ItemsAdder: resource.model_path ("item/ruby_sword") — register the last
  // path segment, which is how models are matched against hints.
  const resource = obj["resource"];
  if (resource !== null && typeof resource === "object") {
    const modelPath = (resource as Record<string, unknown>)["model_path"];
    if (typeof modelPath === "string") {
      const last = modelPath.split("/").pop();
      if (last) aliases.push(stripNamespace(last));
    }
  }
  return aliases;
}

/**
 * Fixed dye colour: Oraxen/Nexo top-level `color` ("R,G,B" or "#RRGGBB"),
 * or Components.dyed_color. Returns 0xRRGGBB.
 */
function extractColor(item: unknown): number | undefined {
  if (item === null || typeof item !== "object") return undefined;
  const obj = item as Record<string, unknown>;
  let raw: unknown = obj["color"];
  if (raw === undefined) {
    const components = obj["Components"];
    if (components !== null && typeof components === "object") {
      raw = (components as Record<string, unknown>)["dyed_color"];
    }
  }
  return parseColor(raw);
}

/** Oraxen/Nexo Mechanics.furniture, ItemsAdder behaviours.furniture — world-placed display-entity items. */
function extractIsFurniture(item: unknown): boolean {
  if (item === null || typeof item !== "object") return false;
  const obj = item as Record<string, unknown>;
  for (const sectionKey of ["Mechanics", "mechanics", "behaviours", "behaviors"]) {
    const section = obj[sectionKey];
    if (section !== null && typeof section === "object" && "furniture" in (section as object)) {
      return true;
    }
  }
  return false;
}

/**
 * Furniture placement transform from the plugin's furniture mechanic. Reads
 * `Mechanics.furniture.properties.display_transform` (NONE/FIXED/HEAD/…) and
 * `scale` (e.g. "1,1,1" or [1,1,1]). NONE means the item_display carries no
 * transform, so the piece is authored upright in block space and gets no
 * runtime reposition — the converter must seat it by y-offset. scale drives
 * whether the extension should apply the entity's vanilla scale.
 */
function extractFurnitureTransform(item: unknown): FurnitureTransform | undefined {
  if (item === null || typeof item !== "object") return undefined;
  const obj = item as Record<string, unknown>;
  for (const sectionKey of ["Mechanics", "mechanics", "behaviours", "behaviors"]) {
    const section = obj[sectionKey];
    if (section === null || typeof section !== "object") continue;
    const furniture = (section as Record<string, unknown>)["furniture"];
    if (furniture === null || typeof furniture !== "object") continue;
    const props = (furniture as Record<string, unknown>)["properties"];
    const p = (props !== null && typeof props === "object" ? props : furniture) as Record<
      string,
      unknown
    >;
    const dt = p["display_transform"] ?? p["displayTransform"];
    const context = displayContextOf(dt);
    const scale = parseScaleMagnitude(p["scale"]);
    return { none: isNoneTransform(dt), scale, ...(context !== undefined ? { context } : {}) };
  }
  return undefined;
}

/** Pack.custom_model_data (Oraxen/Nexo) — links cmd-dispatched items to their config key. */
function extractCmd(item: unknown): number | undefined {
  if (item === null || typeof item !== "object") return undefined;
  const pack = (item as Record<string, unknown>)["Pack"];
  if (pack === null || typeof pack !== "object") return undefined;
  const cmd = (pack as Record<string, unknown>)["custom_model_data"];
  return typeof cmd === "number" && Number.isFinite(cmd) ? cmd : undefined;
}

/** Components.equippable (slot + asset_id / model) — the armor-set link. */
function extractEquippable(item: unknown): { asset: string; slot: string } | undefined {
  if (item === null || typeof item !== "object") return undefined;
  const components = (item as Record<string, unknown>)["Components"];
  if (components === null || typeof components !== "object") return undefined;
  const equippable = (components as Record<string, unknown>)["equippable"];
  if (equippable === null || typeof equippable !== "object") return undefined;
  const eq = equippable as Record<string, unknown>;
  const asset = eq["asset_id"] ?? eq["model"];
  const slot = eq["slot"];
  if (typeof asset !== "string" || typeof slot !== "string") return undefined;
  return { asset: stripNamespace(asset), slot: slot.toLowerCase() };
}

/** Oraxen `displayname` / Nexo `customname` / ItemsAdder `display_name`, colour codes stripped. */
function extractDisplayName(item: unknown): string | undefined {
  if (item === null || typeof item !== "object") return undefined;
  const obj = item as Record<string, unknown>;
  // Oraxen displayname / Nexo customname / ItemsAdder display_name / itemname,
  // plus plain `name` (custom plugins like oxywire).
  return stripFormatting(
    obj["displayname"] ?? obj["customname"] ?? obj["display_name"] ?? obj["itemname"] ?? obj["name"],
  );
}
