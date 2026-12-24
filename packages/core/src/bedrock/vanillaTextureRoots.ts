/**
 * Bedrock texture roots the client loads by path (vanilla overrides). Files
 * here are legitimately absent from every JSON in the pack, so they may not be
 * swept, merged or renamed just because nothing references them.
 */
const VANILLA_TEXTURE_ROOTS = [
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

/**
 * Every subfolder vanilla has under the two roots whose files are only reached
 * through vanilla's own item_texture.json / terrain_texture.json (from Mojang's
 * bedrock-samples, December 2026). Plugins drop custom sprites into the
 * minecraft namespace (`item/customitems/…`), and the copy that lands in such a
 * made-up folder overrides nothing: no vanilla file has that path.
 */
const VANILLA_SUBFOLDERS: Record<string, readonly string[]> = {
  "textures/items/": ["candles", "harness", "nautilus_armor", "spawn_eggs", "spear"],
  "textures/blocks/": ["candles", "deepslate", "huge_fungus"],
};

/** True when the client may load this file by path, without a reference in the pack. */
export function isVanillaTexturePath(path: string): boolean {
  const root = VANILLA_TEXTURE_ROOTS.find((r) => path.startsWith(r));
  if (root === undefined) return false;
  const known = VANILLA_SUBFOLDERS[root];
  const slash = path.indexOf("/", root.length);
  return known === undefined || slash < 0 || known.includes(path.slice(root.length, slash));
}
