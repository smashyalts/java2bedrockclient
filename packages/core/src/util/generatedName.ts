import { fitPathName } from "./packPath.js";
import { avoidWindowsDeviceName } from "./own.js";

/** Per-namespace name allocator state threaded through the conversion context. */
export interface GeneratedNames {
  used: Set<string>;
  bySeed: Map<string, string>;
  /** Next suffix to try per base — keeps N colliding seeds O(N) instead of O(N²). */
  next: Map<string, number>;
}

/** Same sanitisation as `itemsStage.safeName` (kept local to avoid an import cycle). */
function identifier(seed: string): string {
  return seed.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * Allocate a path-safe name for `seed` inside `namespace` (e.g. "icon",
 * "model", "armor", "block").
 *
 * The same seed always returns the same name (so one model shared by several
 * variants keeps a single icon/geometry). A seed whose fitted name is already
 * taken by a *different* seed gets a `_2`, `_3`, … suffix — models that
 * sanitise identically (`fixture:item/ruby-sword` and `fixture:item/ruby_sword`)
 * used to derive the same paths and overwrite each other's geometry, atlas,
 * icon and animation files while both mappings pointed at the survivor (R-04).
 *
 * A seed made only of punctuation (`!!!`, `___:___`) sanitises to the empty
 * string; it falls back to the namespace as the base name instead of emitting
 * `geyser_custom:` / `textures/geyser_custom/.png` (R2-16).
 */
export function uniqueGeneratedName(
  registry: Map<string, GeneratedNames>,
  namespace: string,
  seed: string,
  reserved: number,
  /** Identifier source when `seed` carries only a disambiguating prefix (defaults to `seed`). */
  baseSeed: string = seed,
): string {
  let names = registry.get(namespace);
  if (names === undefined) {
    names = { used: new Set(), bySeed: new Map(), next: new Map() };
    registry.set(namespace, names);
  }
  const existing = names.bySeed.get(seed);
  if (existing !== undefined) return existing;
  const base = avoidWindowsDeviceName(identifier(baseSeed) || identifier(namespace) || "item");
  let candidate = fitPathName(base, reserved);
  if (names.used.has(candidate)) {
    let i = names.next.get(base) ?? 2;
    while (names.used.has((candidate = fitPathName(`${base}_${i}`, reserved)))) i++;
    names.next.set(base, i + 1);
  }
  names.used.add(candidate);
  names.bySeed.set(seed, candidate);
  return candidate;
}
