import { blit, createImage, scaleNearest, type RgbaImage } from "./png.js";
import { DEFAULT_LIMITS } from "../policy.js";
import { timeOp } from "../report/timings.js";

/** Bedrock rejects textures with a side longer than this (and so do we). */
export const MAX_ATLAS_DIM = DEFAULT_LIMITS.atlasDim;
/** Total atlas pixels (4096² = 16.7 Mpx ≈ 64 MB RGBA). */
export const MAX_ATLAS_PIXELS = DEFAULT_LIMITS.atlasPixels;

export interface AtlasPlacement {
  /** Pixel offset of this texture's tile in the atlas. */
  x: number;
  y: number;
  /** Texture size in atlas pixels (scaled down from the source when needed). */
  width: number;
  height: number;
}

export interface Atlas {
  image: RgbaImage;
  placements: Map<string, AtlasPlacement>;
  /**
   * Set when the source tiles had to be downscaled to stay inside Bedrock's
   * 4096px / 16.7 Mpx limits. Geometry UVs are built from the placements, so
   * they follow the scaled tiles automatically; the caller reports the loss.
   */
  downscaled?: { factor: number; originalWidth: number; originalHeight: number };
}

/**
 * Packs textures into a square-ish atlas. Bedrock geometry references a single
 * texture, so multi-texture Java models get their textures stitched and UVs
 * remapped into atlas pixel space.
 *
 * Shelf packer (next-fit, height-sorted): rows are as wide as a square grid of
 * the widest tile but only as TALL as the tallest tile they actually hold, so a
 * model mixing texture sizes (16px + 32px) no longer pads every tile to the max
 * — the atlas shrinks with no pixel or UV change. For uniform-size textures the
 * layout is byte-identical to the old max-tile grid. Placements are keyed by id,
 * so packing order never affects geometry UVs; the order is deterministic
 * (height desc, stable) so every animation frame stitches the same way.
 *
 * Dimension cap (R-06): an atlas wider/taller than 4096px fails to load on
 * Bedrock and a handful of 4096² textures would allocate hundreds of MB. When
 * the layout overflows, every tile is downscaled by one uniform factor (so
 * relative sizes and UV mapping stay intact) and re-packed. Geometry UVs derive
 * from the returned placements, so they track the scaled sizes.
 */
export function buildAtlas(textures: Map<string, RgbaImage>): Atlas {
  return timeOp("atlas.build", () => buildAtlasUntimed(textures));
}

interface Layout {
  placements: Map<string, AtlasPlacement>;
  atlasW: number;
  atlasH: number;
}

function shelfLayout(textures: Map<string, RgbaImage>): Layout {
  const ids = [...textures.keys()];
  const maxW = Math.max(...[...textures.values()].map((t) => t.width));
  // Row width matches a square grid of the widest tile — for uniform tiles this
  // reproduces the old columns×maxW layout exactly.
  const shelfWidth = Math.ceil(Math.sqrt(ids.length)) * maxW;
  // Tallest tiles first so short tiles fill the gaps rather than heightening a
  // shelf that already carries a tall tile.
  const ordered = ids.sort((a, b) => textures.get(b)!.height - textures.get(a)!.height);

  const placements = new Map<string, AtlasPlacement>();
  let x = 0;
  let y = 0;
  let shelfH = 0;
  let atlasW = 0;
  for (const id of ordered) {
    const tex = textures.get(id)!;
    if (x > 0 && x + tex.width > shelfWidth) {
      y += shelfH; // start a new shelf
      x = 0;
      shelfH = 0;
    }
    placements.set(id, { x, y, width: tex.width, height: tex.height });
    x += tex.width;
    shelfH = Math.max(shelfH, tex.height);
    atlasW = Math.max(atlasW, x);
  }
  return { placements, atlasW, atlasH: y + shelfH };
}

function fitsCaps(layout: Layout): boolean {
  return (
    layout.atlasW <= MAX_ATLAS_DIM &&
    layout.atlasH <= MAX_ATLAS_DIM &&
    layout.atlasW * layout.atlasH <= MAX_ATLAS_PIXELS
  );
}

function buildAtlasUntimed(textures: Map<string, RgbaImage>): Atlas {
  if (textures.size === 0) throw new Error("atlas needs at least one texture");

  let tiles = textures;
  let layout = shelfLayout(tiles);
  let factor = 1;
  if (!fitsCaps(layout)) {
    const originalWidth = layout.atlasW;
    const originalHeight = layout.atlasH;
    for (let attempt = 0; attempt < 16 && !fitsCaps(layout); attempt++) {
      // One step towards satisfying all three caps (width, height, pixels),
      // with a small margin so integer rounding of tile sizes doesn't leave the
      // re-packed layout a pixel or two over the limit.
      const dimScale = Math.min(
        MAX_ATLAS_DIM / layout.atlasW,
        MAX_ATLAS_DIM / layout.atlasH,
        Math.sqrt(MAX_ATLAS_PIXELS / (layout.atlasW * layout.atlasH)),
      );
      factor *= Math.min(0.95, dimScale * 0.97);
      const scaled = new Map<string, RgbaImage>();
      for (const [id, tex] of textures) {
        const w = Math.max(1, Math.floor(tex.width * factor));
        const h = Math.max(1, Math.floor(tex.height * factor));
        scaled.set(id, w === tex.width && h === tex.height ? tex : scaleNearest(tex, w, h));
      }
      tiles = scaled;
      layout = shelfLayout(tiles);
    }
    if (!fitsCaps(layout)) {
      throw new Error(
        `atlas of ${textures.size} textures cannot fit in ${MAX_ATLAS_DIM}x${MAX_ATLAS_DIM} even after downscaling (${layout.atlasW}x${layout.atlasH})`,
      );
    }
    const image = createImage(layout.atlasW, layout.atlasH);
    for (const [id, p] of layout.placements) blit(image, tiles.get(id)!, p.x, p.y);
    return {
      image,
      placements: layout.placements,
      downscaled: { factor, originalWidth, originalHeight },
    };
  }

  const image = createImage(layout.atlasW, layout.atlasH);
  for (const [id, p] of layout.placements) blit(image, textures.get(id)!, p.x, p.y);
  return { image, placements: layout.placements };
}
