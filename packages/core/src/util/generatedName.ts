import { fitPathName } from "./packPath.js";

/** Per-namespace name allocator state threaded through the conversion context. */
export interface GeneratedNames {
  used: Set<string>;
  bySeed: Map<string, string>;
}

/** Same sanitisation as `itemsStage.safeName` (kept local to avoid an import cycle). */
function identifier(seed: string): string {
  return seed.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * Allocate a path-safe name for `seed` inside `namespace` (e.g. "icon",
 * "model", "armor").
 *
 * The same seed always returns the same name (so one model shared by several
 * variants keeps a single icon/geometry). A seed whose fitted name is already
 * taken by a *different* seed gets a `_2`, `_3`, … suffix — models that
 * sanitise identically (`fixture:item/ruby-sword` and `fixture:item/ruby_sword`)
 * used to derive the same paths and overwrite each other's geometry, atlas,
 * icon and animation files while both mappings pointed at the survivor (R-04).
 */
export function uniqueGeneratedName(
  registry: Map<string, GeneratedNames>,
  namespace: string,
  seed: string,
  reserved: number,
): string {
  let names = registry.get(namespace);
  if (names === undefined) {
    names = { used: new Set(), bySeed: new Map() };
    registry.set(namespace, names);
  }
  const existing = names.bySeed.get(seed);
  if (existing !== undefined) return existing;
  const base = identifier(seed);
  let candidate = fitPathName(base, reserved);
  for (let i = 2; names.used.has(candidate); i++) {
    candidate = fitPathName(`${base}_${i}`, reserved);
  }
  names.used.add(candidate);
  names.bySeed.set(seed, candidate);
  return candidate;
}
