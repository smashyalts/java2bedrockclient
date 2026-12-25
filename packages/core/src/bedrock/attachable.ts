/**
 * Which display animation plays, by where the item is worn. Written out in full
 * instead of through pre_animation variables: every attachable is a small file
 * compressed on its own, and this repeats inside it.
 */
const ANIMATE_BY_SLOT = [
  { thirdperson_main_hand: "c.item_slot=='main_hand'&&!c.is_first_person" },
  { thirdperson_off_hand: "c.item_slot=='off_hand'&&!c.is_first_person" },
  { firstperson_main_hand: "c.item_slot=='main_hand'&&c.is_first_person" },
  { firstperson_off_hand: "c.item_slot=='off_hand'&&c.is_first_person" },
  { head: "c.item_slot=='head'" },
];

/** Builds a Bedrock attachable definition for a held/worn custom item. */
export function buildItemAttachable(options: {
  /** e.g. "geyser_custom:ruby_sword" — must match the mapping's bedrock_identifier. */
  identifier: string;
  material: string;
  /** Texture path without extension, e.g. "textures/geyser_custom/atlases/ruby_sword". */
  texture: string;
  /** e.g. "geometry.geyser_custom.ruby_sword". */
  geometry: string;
  /** animation key → animation identifier. */
  animations: Record<string, string>;
  /** Extra texture shortname → path entries (flipbook frames). */
  extraTextures?: Record<string, string>;
  /** Extra geometry shortname → identifier entries (animated parts). */
  extraGeometry?: Record<string, string>;
  /** Extra material shortname → material entries (animated parts). */
  extraMaterials?: Record<string, string>;
  /** Custom render controller ids (flipbook); defaults to the vanilla item controller. */
  renderControllers?: string[];
}): object {
  // Only the vanilla controller reads the enchanted entries.
  const vanillaController = options.renderControllers === undefined;
  return {
    format_version: "1.10.0",
    "minecraft:attachable": {
      description: {
        identifier: options.identifier,
        materials: {
          default: options.material,
          ...(vanillaController ? { enchanted: options.material } : {}),
          ...(options.extraMaterials ?? {}),
        },
        textures: {
          default: options.texture,
          ...(vanillaController ? { enchanted: "textures/misc/enchanted_item_glint" } : {}),
          ...(options.extraTextures ?? {}),
        },
        geometry: {
          default: options.geometry,
          ...(options.extraGeometry ?? {}),
        },
        scripts: {
          animate: ANIMATE_BY_SLOT,
        },
        animations: options.animations,
        render_controllers: options.renderControllers ?? ["controller.render.item_default"],
      },
    },
  };
}

export interface RenderControllerFile {
  format_version: string;
  render_controllers: Record<string, object>;
}

/** Render controller drawing one geometry with one fixed texture. */
export function buildStaticRenderController(id: string, geometryShortname: string, textureShortname: string): RenderControllerFile {
  return {
    format_version: "1.10.0",
    render_controllers: {
      [id]: {
        geometry: `Geometry.${geometryShortname}`,
        materials: [{ "*": "Material.default" }],
        textures: [`Texture.${textureShortname}`],
      },
    },
  };
}

/**
 * Render controller cycling through frame textures on a time index —
 * the standard Bedrock technique for animated held items (flipbooks have no
 * native support on attachables).
 */
export function buildFlipbookRenderController(options: {
  /** e.g. "controller.render.gc_ruby_sword". */
  id: string;
  /** Texture shortnames in frame order, e.g. ["default", "frame1", "frame2"]. */
  frameShortnames: string[];
  /** Frames per second (Java frametime is in ticks: fps = 20 / frametime). */
  fps: number;
  /** Geometry shortname this controller draws. */
  geometryShortname?: string;
}): RenderControllerFile {
  const count = options.frameShortnames.length;
  return {
    format_version: "1.10.0",
    render_controllers: {
      [options.id]: {
        arrays: {
          textures: {
            "Array.frames": options.frameShortnames.map((n) => `Texture.${n}`),
          },
        },
        geometry: `Geometry.${options.geometryShortname ?? "default"}`,
        materials: [{ "*": "Material.default" }],
        textures: [
          `Array.frames[math.mod(math.floor(q.life_time * ${options.fps}), ${count})]`,
        ],
      },
    },
  };
}

/** Vanilla's alpha-tested material that also applies a render controller's uv_anim. */
export const UV_ANIM_MATERIAL = "player_animated";

/**
 * Render controller showing one cell at a time of a sheet that holds every
 * frame, left to right and top to bottom. The geometry's UVs span one cell;
 * the client multiplies them by `scale` and then adds `offset`.
 */
export function buildSheetRenderController(options: {
  id: string;
  geometryShortname: string;
  materialShortname: string;
  textureShortname: string;
  frames: number;
  fps: number;
  columns: number;
  rows: number;
}): RenderControllerFile {
  const { frames, fps, columns, rows } = options;
  const frame = `math.mod(math.floor(q.life_time * ${fps}), ${frames})`;
  return {
    format_version: "1.10.0",
    render_controllers: {
      [options.id]: {
        geometry: `Geometry.${options.geometryShortname}`,
        materials: [{ "*": `Material.${options.materialShortname}` }],
        textures: [`Texture.${options.textureShortname}`],
        uv_anim: {
          offset: [
            columns === 1 ? "0.0" : `math.mod(${frame}, ${columns}) / ${columns}`,
            columns === 1 ? `${frame} / ${rows}` : `math.floor(${frame} / ${columns}) / ${rows}`,
          ],
          scale: [`1.0 / ${columns}`, `1.0 / ${rows}`],
        },
      },
    },
  };
}

/**
 * Render controller that selects a texture frame from bow draw progress.
 *
 * Frame 0 is the resting look (not drawing). Frames 1..N are the pull stages
 * in ascending threshold order. `v.charge_amount` (set in the attachable's
 * pre_animation, = Bedrock use-duration mapped into Java's post-scale [0,1]
 * domain) is compared against each stage threshold, highest first, exactly as
 * Java's range_dispatch picks "the highest threshold ≤ value".
 */
export function buildBowPullRenderController(options: {
  /** e.g. "controller.render.gc_bow". */
  id: string;
  /** Texture shortnames: [standby, stage0, stage1, …] (standby first). */
  frameShortnames: string[];
  /** Thresholds for stages 1..N (same length as frameShortnames minus the standby). */
  stageThresholds: number[];
  /**
   * Geometry shortnames parallel to frameShortnames, when each pull stage has
   * its own 3D mesh (custom-model bows). Omit for flat sprite bows that share
   * one geometry.
   */
  geometryShortnames?: string[];
}): object {
  // Build a ternary ladder so the HIGHEST matching threshold wins (Java's
  // range_dispatch picks the highest threshold ≤ value). Wrapping lowest→highest
  // leaves the highest threshold as the outermost (first-evaluated) test.
  // Not drawing (charge <= 0) → frame 0 (standby).
  const n = options.stageThresholds.length;
  let expr = "0";
  for (let i = 0; i < n; i++) {
    const frameIndex = i + 1; // frame 0 is standby
    expr = `(v.charge_amount >= ${options.stageThresholds[i]!.toFixed(4)} ? ${frameIndex} : ${expr})`;
  }
  expr = `(v.charge_amount <= 0.0 ? 0 : ${expr})`;
  const controller: Record<string, unknown> = {
    arrays: {
      textures: {
        "Array.frames": options.frameShortnames.map((name) => `Texture.${name}`),
      },
    },
    geometry: "Geometry.default",
    materials: [{ "*": "Material.default" }],
    textures: [`Array.frames[${expr}]`],
  };
  if (options.geometryShortnames !== undefined) {
    (controller.arrays as Record<string, unknown>).geometries = {
      "Array.geos": options.geometryShortnames.map((name) => `Geometry.${name}`),
    };
    controller.geometry = `Array.geos[${expr}]`;
  }
  return {
    format_version: "1.10.0",
    render_controllers: { [options.id]: controller },
  };
}

/**
 * Builds a Bedrock attachable for a bow-pull item. Same structure as
 * `buildItemAttachable` but computes `v.charge_amount` each frame from the
 * held item's use duration and references the bow-pull render controller.
 */
export function buildBowPullAttachable(options: {
  /** e.g. "geyser_custom:bow" — must match the mapping's bedrock_identifier. */
  identifier: string;
  material: string;
  /**
   * Texture shortname → path (without extension). Must include "default"
   * (the standby texture); pull stages are the remaining entries.
   */
  textures: Record<string, string>;
  /**
   * Geometry shortname → geometry id. Must include "default". A single entry
   * is a flat sprite bow (one shared mesh); multiple entries give each pull
   * stage its own 3D mesh, selected by the render controller.
   */
  geometries: Record<string, string>;
  /** animation key → animation identifier. */
  animations: Record<string, string>;
  /** Custom render controller id (bow-pull). */
  renderController: string;
  /**
   * Java range_dispatch scale on the pull property (bow use_duration = 0.05).
   * Bedrock `query.main_hand_item_use_duration` is in seconds; a 20-tick draw
   * is 1s, so charge = use_duration_seconds * (20 * scale) reproduces Java's
   * post-scale value (= use_duration_seconds for the usual 0.05 scale).
   */
  scale: number;
}): object {
  const chargeMultiplier = 20 * options.scale;
  return {
    format_version: "1.10.0",
    "minecraft:attachable": {
      description: {
        identifier: options.identifier,
        materials: {
          default: options.material,
          enchanted: options.material,
        },
        textures: {
          ...options.textures,
          enchanted: "textures/misc/enchanted_item_glint",
        },
        geometry: {
          ...options.geometries,
        },
        scripts: {
          pre_animation: [
            // Draw progress in Java's post-scale [0,1] domain. The query is 0
            // when the item isn't being used, and grows while it's drawn.
            `v.charge_amount = q.main_hand_item_use_duration * ${chargeMultiplier.toFixed(4)};`,
          ],
          animate: ANIMATE_BY_SLOT,
        },
        animations: options.animations,
        render_controllers: [options.renderController],
      },
    },
  };
}
