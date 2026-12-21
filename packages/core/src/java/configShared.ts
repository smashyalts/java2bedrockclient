/**
 * Helpers shared by every item-plugin config parser (Oraxen/Nexo/ItemsAdder in
 * {@link ./oraxen.ts}, CraftEngine in {@link ./craftEngine.ts}). Kept in their
 * own module so the parsers stay one-way dependencies of it rather than of each
 * other.
 */

import type { JavaDisplayContext } from "./model.js";

/**
 * How a plugin places one furniture piece. `context` is the Java display
 * transform the plugin asks the item_display to render with: NONE leaves it
 * undefined (identity), anything else names the model `display` entry Java's
 * client applies on top — a scale/rotation Bedrock has no equivalent for, so
 * the converter has to reproduce it through the extension mapping. `scale` is
 * the plugin's own entity scale, which the extension already applies live.
 */
export interface FurnitureTransform {
  /** True when the plugin places with ItemDisplayContext.NONE. */
  none: boolean;
  /** The furniture's own scale (Nexo `scale: x,y,z`, CraftEngine element `scale`). */
  scale: number;
  /** Model `display` key the plugin's transform maps to; absent for NONE. */
  context?: JavaDisplayContext;
}

/**
 * Everything the converter learns from a server's item-plugin configs. Every
 * map is keyed the way the pipeline looks items up: the config key, the
 * `item_model` path, and the model file's last path segment — all namespace
 * stripped and lowercased.
 */
export interface ConfigHints {
  /** item key (e.g. "ruby_sword") → java item id (e.g. "minecraft:diamond_sword"). */
  baseItems: Record<string, string>;
  /** item key → display name from the config (colour codes stripped). */
  displayNames: Record<string, string>;
  /** item key → equippable armor link from the config. */
  equippables: Record<string, { asset: string; slot: string }>;
  /**
   * item key → fixed dye colour (0xRRGGBB) from the config (leather armor,
   * potions). Java applies it server-side; Bedrock icons need it baked in.
   */
  colors: Record<string, number>;
  /** "minecraft:material|cmd" → item key (for packs dispatching on custom_model_data). */
  cmdKeys: Record<string, string>;
  /**
   * Item keys worn as back cosmetics (HMCCosmetics BACKPACK entries — armor
   * stand head items that Bedrock renders lower than Java).
   */
  backpacks: string[];
  /**
   * Item keys placed in the world as furniture (Oraxen/Nexo Mechanics.furniture,
   * ItemsAdder behaviours.furniture, CraftEngine furniture_item behaviour and
   * `furniture:` definitions) — display-entity items that need the
   * GeyserDisplayEntity extension to show on Bedrock.
   */
  furniture: string[];
  /** Per-furniture-key placement hints from the plugin's furniture mechanic. */
  furnitureTransforms: Record<string, FurnitureTransform>;
  /** yml files parsed / items discovered, for reporting. */
  files: number;
  items: number;
}

/**
 * Minecraft ItemDisplayContext name (as plugin configs spell it) → the model
 * `display` key Java's client reads for it. NONE and unknown values map to
 * nothing: the item renders with no display transform.
 */
const DISPLAY_CONTEXTS: Record<string, JavaDisplayContext> = {
  FIXED: "fixed",
  HEAD: "head",
  GUI: "gui",
  GROUND: "ground",
  THIRDPERSONLEFTHAND: "thirdperson_lefthand",
  THIRDPERSONRIGHTHAND: "thirdperson_righthand",
  FIRSTPERSONLEFTHAND: "firstperson_lefthand",
  FIRSTPERSONRIGHTHAND: "firstperson_righthand",
};

/** Model `display` key for a plugin's `display_transform` value, if it has one. */
export function displayContextOf(raw: unknown): JavaDisplayContext | undefined {
  if (typeof raw !== "string") return undefined;
  return DISPLAY_CONTEXTS[raw.trim().toUpperCase().replace(/[_\s-]/g, "")];
}

/** Whether a plugin's `display_transform` value is the identity (NONE) context. */
export function isNoneTransform(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim().toUpperCase() === "NONE";
}

/** Drop the `namespace:` prefix and lowercase — the form every hint map is keyed by. */
export function stripNamespace(id: string): string {
  const idx = id.indexOf(":");
  return (idx === -1 ? id : id.slice(idx + 1)).toLowerCase();
}

/**
 * Largest absolute component of a `scale` value ("x,y,z", [x,y,z], or a bare
 * number); 1 when absent. Drives whether furniture should use the entity's
 * vanilla scale on Bedrock.
 */
export function parseScaleMagnitude(scale: unknown): number {
  let max = 0;
  const consider = (n: number): void => {
    if (Number.isFinite(n)) {
      const abs = Math.abs(n);
      if (abs > max) max = abs;
    }
  };
  // Scan with a hard cap and no spread: a YAML scale string/array with 200k
  // parts made `Math.max(...finite)` throw RangeError and aborted the whole
  // config parse (R2-24).
  const MAX_PARTS = 64;
  if (typeof scale === "number") consider(scale);
  else if (typeof scale === "string") {
    const parts = scale.split(",", MAX_PARTS + 1);
    for (let i = 0; i < parts.length && i < MAX_PARTS; i++) consider(Number.parseFloat(parts[i]!.trim()));
  } else if (Array.isArray(scale)) {
    for (let i = 0; i < scale.length && i < MAX_PARTS; i++) {
      const s = scale[i];
      consider(typeof s === "number" ? s : Number.parseFloat(String(s)));
    }
  }
  return max > 0 ? max : 1;
}

/**
 * Strip legacy colour codes (`&c`, `§c`) and MiniMessage tags (`<red>`,
 * `<#FF8C00>`, `<!i>`) from a display name. Returns undefined when nothing
 * printable is left.
 */
export function stripFormatting(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const stripped = raw
    .replace(/[§&][0-9a-fk-orx]/gi, "")
    .replace(/<[^<>]+>/g, "")
    .trim();
  return stripped.length > 0 ? stripped : undefined;
}

/** Parse a colour written as "#RRGGBB", "R,G,B", [R,G,B], or a packed integer. */
export function parseColor(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw)) return raw & 0xffffff;
  if (Array.isArray(raw) && raw.length === 3) {
    const [r, g, b] = raw.map((v) => (typeof v === "number" ? v : Number.parseInt(String(v), 10)));
    if ([r, g, b].every((n) => Number.isInteger(n) && n! >= 0 && n! <= 255)) {
      return (r! << 16) | (g! << 8) | b!;
    }
    return undefined;
  }
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  const hex = text.match(/^#?([0-9a-fA-F]{6})$/);
  if (hex) return parseInt(hex[1]!, 16);
  const rgb = text.match(/^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})$/);
  if (rgb) {
    const [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    if (r <= 255 && g <= 255 && b <= 255) return (r << 16) | (g << 8) | b;
  }
  // Packed decimal integer (custom plugins like oxywire: color: "10568504").
  // Only 7+ digits — a 6-digit value is ambiguous with bare hex, handled above.
  if (/^\d{7,}$/.test(text)) {
    const n = Number.parseInt(text, 10);
    if (Number.isFinite(n)) return n & 0xffffff;
  }
  return undefined;
}

/** Narrow an unknown to a plain object (not null, not an array). */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}
