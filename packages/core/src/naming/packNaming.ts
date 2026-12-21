import { avoidWindowsDeviceName } from "../util/own.js";
import { fitPathName } from "../util/packPath.js";

/**
 * Naming service (architecture R2): one identifier sanitiser and the shared
 * path-budget templates every stage builds names from. Keeping these out of
 * stage modules removes the stage→stage import cycles (geometry/armor/bow/
 * blocks importing `safeName` from itemsStage, flipbooks importing from
 * blocksStage) and gives Windows device-name avoidance one home.
 */

/** Sanitize a resource location into a safe identifier chunk. */
export function safeName(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

/** Sanitizer for generated identifiers that also avoids Windows device names. */
export function sanitizeIdentifier(id: string): string {
  const base = safeName(id);
  return avoidWindowsDeviceName(base.length > 0 ? base : "item");
}

/** Longest generated path templates; `reserved` is the fixed part's length. */
export const PATH_TEMPLATES = {
  icon: (name: string): string => `textures/geyser_custom/${name}.png`,
  iconTint: (name: string): string => `textures/geyser_custom/${name}_rrggbb.png`,
  heldFrame: (name: string, frame = 0): string => `textures/geyser_custom/anim/${name}_${frame}.png`,
  armorLayer: (name: string, layer: string): string => `textures/geyser_custom/armor/${name}_${layer}.png`,
  blockTexture: (name: string): string => `textures/geyser_custom/blocks/${name}.png`,
  bowTexture: (name: string, stage: string): string => `textures/geyser_custom/bow_${name}_${stage}.png`,
  atlasTexture: (name: string, frame = 0): string =>
    frame === 0
      ? `textures/geyser_custom/atlases/${name}.png`
      : `textures/geyser_custom/atlases/${name}_f${frame}.png`,
  modelEngineFile: (id: string, leaf: string): string => `input/${id}/${leaf}`,
} as const;

/** Reserved-length helper: length of a template with an empty name. */
export function templateReserved(template: string): number {
  return template.length;
}

/** Terrain texture key for a texture id, budgeted for the blocks path template. */
export function terrainTextureKey(textureId: string): string {
  return `gcb_${fitPathName(safeName(textureId), PATH_TEMPLATES.blockTexture("").length)}`;
}
