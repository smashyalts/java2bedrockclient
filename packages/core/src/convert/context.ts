import type { JavaPack } from "../java/javaPack.js";
import type { VirtualFs } from "../io/vfs.js";
import type { ConversionReport } from "../report/report.js";
import type { Timings } from "../report/timings.js";
import type { RgbaImage } from "../image/png.js";
import type { TextureCache } from "../image/textureCache.js";
import type { FurnitureTransform } from "../java/configShared.js";
import type { Limits } from "../policy.js";

export interface ConvertOptions {
  /** Bedrock pack name shown in-game; defaults to Java pack description or zip name. */
  packName: string;
  /**
   * Display names for the uploaded pack(s), in the same order, used to say
   * which pack won a path when several are merged. Purely for reporting —
   * merging works without it, the packs are just called "pack 1", "pack 2".
   */
  packNames: string[];
  /** Material used for generated attachables. */
  attachableMaterial: string;
  /**
   * Opt-in: give animated 2D sprite items a flat attachable so their animation
   * plays while HELD. Bedrock cannot animate a custom item's icon, so the
   * inventory and tooltip image stays on the first frame either way. The
   * trade-off is that an attachable replaces Bedrock's native held-sprite
   * rendering (the extruded 3D sprite) with a flat card, so this is off by
   * default and only worth enabling for packs where the animation matters.
   */
  animate2dHeldItems: boolean;
  /** Namespaces to convert; empty = all. */
  namespaces: string[];
  /**
   * Host item used for modern item-model assets whose base item cannot be
   * known statically (servers usually apply them via the item_model component).
   */
  modernBaseItem: string;
  /**
   * Item-model name → java item id overrides, e.g. from parsed Oraxen/Nexo
   * configs ("ruby_sword" → "minecraft:diamond_sword"). Keys are lowercase
   * names without namespace.
   */
  baseItemHints: Record<string, string>;
  /** Item-model name → display name from plugin configs (colour codes stripped). */
  displayNameHints: Record<string, string>;
  /** Item-model name → equippable armor link from plugin configs. */
  equippableHints: Record<string, { asset: string; slot: string }>;
  /** "minecraft:material|cmd" → config item key (cmd-dispatched packs). */
  cmdItemKeys: Record<string, string>;
  /**
   * Item-model name → fixed dye colour (0xRRGGBB) from plugin configs.
   * Baked into 2D icons of server-tinted base items (leather, potions).
   */
  colorHints: Record<string, number>;
  /** Item keys worn as back cosmetics (armor-stand head items) — get a head lift. */
  backpackItems: string[];
  /**
   * Item keys placed as world furniture (display entities). Matched definitions
   * are emitted into a GeyserDisplayEntity extension mappings YAML so Bedrock
   * players can see them (requires the GeyserDisplayEntity Geyser extension).
   */
  furnitureItems: string[];
  /**
   * Per-furniture-key placement hints from the plugin config ({@link
   * OraxenHints.furnitureTransforms}). `none` furniture (item_display transform
   * NONE) gets no runtime reposition, so the converter seats it by y-offset;
   * `scale` decides whether the extension applies the entity's vanilla scale.
   */
  furnitureTransforms: Record<string, FurnitureTransform>;
  /**
   * Max flipbook timeline frames per animated item; 0 = unlimited (full
   * animation, default). Lower values shrink the pack for slow connections.
   */
  maxAnimationFrames: number;
  /**
   * Draw each animated texture of a 3D item as its own part (default true), so
   * a frame ships that texture alone. False stitches the whole model into one
   * atlas per frame, which looks the same and can be ten times larger.
   */
  splitAnimatedTextures: boolean;
  /**
   * Untested in a Bedrock client (default false): keep all frames of an
   * animated 3D item's texture on one sheet and move the UVs over it, instead
   * of one file per frame. Uses vanilla's `player_animated` material, which is
   * alpha-tested like the default one but also draws back faces.
   */
  animationSheets: boolean;
  /**
   * Untested in a Bedrock client (default false): put generated textures in the
   * pack's root folder instead of `textures/`. Needs compactLayout.
   */
  rootTextures: boolean;
  /**
   * Untested in a Bedrock client (default false): leave out translations that
   * equal the English one, relying on the client falling back to en_US for a
   * key the player's language lacks. Needs optimizePack.
   */
  dropEnglishDuplicates: boolean;
  /**
   * Beta, untested in a Bedrock client (default false): draw menu-sized glyphs in
   * chest titles as real images behind the slots, through `ui/chest_screen.json`.
   */
  menuBackgrounds: boolean;
  /**
   * Lossless output optimization (default true): minify pack JSON and merge
   * byte-identical generated textures. Never changes what the client renders.
   */
  optimizePack: boolean;
  /**
   * Compact pack layout (default false; the web app and API turn it on): short
   * generated file names, and geometry / animation / render controller files
   * merged. Same content for the client, much less zip overhead. Off keeps one
   * readable file per item, for debugging. Needs optimizePack.
   */
  compactLayout: boolean;
  /**
   * Opt-in zopfli recompression of large PNGs (default false). Squeezes ~12%
   * more off big textures but is very slow (single-threaded wasm, ~0.7s per
   * file) — minutes on a large pack. The default lossless wins run regardless.
   */
  maxCompression: boolean;
  /**
   * Optional parallel PNG recompressor for the maxCompression pass — the web
   * build injects a Web Worker pool so zopfli runs across all cores. When
   * absent (node CLI/API) the pass falls back to in-process sequential zopfli.
   */
  recompressor?: PngRecompressor;
  /**
   * Optional parallel PNG encoder — the web build injects a Web Worker pool so
   * the geometry stage's atlas/icon encodes (the conversion hotspot) run across
   * all cores. When absent (node CLI/API) the stage encodes in-process.
   */
  pngEncoder?: PngEncoder;
  /**
   * Whether a plugin config zip was provided by the caller. Set by the web
   * worker / API when config zips are present; used to suppress the nudge.
   */
  configZipProvided?: boolean;
  /**
   * Raw plugin config zip bytes (Nexo/Oraxen/ModelEngine folders). Scanned for
   * `.bbmodel` blueprints so ModelEngine mob models convert even when the
   * blueprints live in a config upload rather than the main resource pack.
   * (Base-item/name hints are parsed separately via parseOraxenConfigZips.)
   */
  pluginConfigZips?: Uint8Array[];
  /**
   * Build time in Unix seconds. Sets the manifest version (which Bedrock uses
   * to decide whether to re-download the pack) and every zip entry's mtime.
   * Defaults to now, so each conversion gets a fresh version. Pin it — the CLI
   * reads SOURCE_DATE_EPOCH — and the same input converts to the same bytes.
   */
  buildTime?: number;
  /** Optional browser/WASM raw-deflate implementation (e.g. libdeflate-wasm). */
  zipDeflater?: (data: Uint8Array, level: number) => Uint8Array;
  /** Optional resource-policy overrides (see DEFAULT_LIMITS). */
  limits?: Partial<Limits>;
}

/** A batch RGBA→PNG encoder; implemented in the web app as a worker pool. */
export interface PngEncoder {
  /** Encode each image with the core encoder (indexed/grayscale/RGBA, smallest wins). */
  encode(images: RawImage[]): Promise<Uint8Array[]>;
}

/** Plain RGBA image payload (structured-clone friendly, no methods). */
export interface RawImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** A batch PNG recompressor; implemented in the web app as a worker pool. */
export interface PngRecompressor {
  /**
   * Recompress each PNG losslessly (pixels unchanged). Returns a smaller
   * encoding per input, or undefined where nothing shrank. May run in parallel.
   */
  run(
    pngs: Uint8Array[],
    onProgress?: (done: number, total: number) => void,
  ): Promise<(Uint8Array | undefined)[]>;
}

export const DEFAULT_OPTIONS: Omit<ConvertOptions, "packName"> = {
  packNames: [],
  attachableMaterial: "entity_alphatest_one_sided",
  animate2dHeldItems: false,
  namespaces: [],
  modernBaseItem: "minecraft:paper",
  baseItemHints: {},
  displayNameHints: {},
  equippableHints: {},
  cmdItemKeys: {},
  colorHints: {},
  backpackItems: [],
  furnitureItems: [],
  furnitureTransforms: {},
  maxAnimationFrames: 0,
  splitAnimatedTextures: true,
  animationSheets: false,
  rootTextures: false,
  dropEnglishDuplicates: false,
  menuBackgrounds: false,
  optimizePack: true,
  compactLayout: false,
  maxCompression: false,
};

export type ProgressCallback = (stage: string, done: number, total: number) => void;

/** Shared state threaded through all pipeline stages. */
export interface ConversionContext {
  java: JavaPack;
  /** Bedrock resource pack under construction. */
  bedrock: VirtualFs;
  /** Resolved resource-policy caps for this conversion (architecture R1). */
  limits: Limits;
  options: ConvertOptions;
  report: ConversionReport;
  timings: Timings;
  progress: ProgressCallback;
  /**
   * Accumulators filled by stages and flushed at packaging time:
   * item_texture.json entries, geyser mappings, flipbooks, sounds, …
   */
  itemTextures: Map<string, { textures: string }>;
  /** terrain_texture.json entries for custom block textures. */
  terrainTextures: Map<string, { textures: string }>;
  /** Java block texture id → terrain_texture.json key assigned by blocksStage. */
  blockTextureKeys: Map<string, string>;
  geyserMappings: GeyserMappingsV2;
  /** Geyser custom blocks mappings (format_version 1), keyed by java block id. */
  geyserBlocks: Record<string, GeyserBlockDefinition>;
  /** 3D item variants collected by the items stage for the geometry stage. */
  pendingGeometry: PendingGeometry[];
  /**
   * Java texture ids each definition's model referenced — lets the armor stage
   * link renamed items (e.g. "solar_boots") to their armor set ("akira") via
   * texture paths when name matching fails.
   */
  definitionTextures: Map<GeyserItemDefinition, string[]>;
  /** Bedrock identifiers already assigned (must be unique across definitions). */
  usedBedrockIdentifiers: Set<string>;
  /**
   * Shared decoded-texture cache keyed by Java VFS path. Avoids re-decoding
   * the same PNG across the items, blocks, geometry, and optimize stages.
   */
  textureCache: TextureCache;
  /**
   * Java texture paths loaded by the geometry stage — used by the flipbook
   * stage to suppress false "skipped" reports for animations that are already
   * handled by the geometry stage's render controller.
   */
  geometryHandledTextures: Set<string>;
  /**
   * Bow-pull groups detected from legacy overrides — consumed by the
   * bowPullStage to emit charge-progress render controllers.
   */
  bowPullGroups: import("../java/itemVariants.js").BowPullGroup[];
  /**
   * Count of modern item-model assets that fell back to `modernBaseItem`
   * because their host item wasn't declared in the pack. Used by the
   * config-nudge to warn the user.
   */
  fallbackBaseItemHits: number;
  /**
   * Whether a plugin config zip (Oraxen/Nexo/ItemsAdder/CraftEngine/HMCCosmetics) was
   * provided. When false and fallbackBaseItemHits > 0, the nudge fires.
   */
  configZipProvided: boolean;
  /**
   * Furniture definitions for the GeyserDisplayEntity extension mappings YAML:
   * config key, host java item, bedrock identifier name (no namespace), and
   * the legacy cmd value when the pack dispatches on custom_model_data.
   */
  displayEntityMappings: {
    key: string;
    type: string;
    identifier: string;
    modelData?: number;
    /**
     * Whether the GeyserDisplayEntity extension should apply the server
     * ItemDisplay entity's own scale (its `vanilla-scale` option). Set from the
     * plugin's furniture scale. Placement rotation is handled by the extension
     * reading the entity transform; the pack bakes nothing.
     */
    vanillaScale?: boolean;
    /**
     * `vanilla-scale-multiplier`: the extension sets the Bedrock entity scale to
     * the plugin's own scale times this. Set to the display-transform scale Java
     * applies client-side and Bedrock can't, so the product lands on the Java
     * size. Ignored unless `vanillaScale` is set.
     */
    scaleMultiplier?: number;
    /**
     * Per-item y-offset. 0 for furniture the extension repositions live (real
     * display transform); a negative value seats `display_transform: NONE`
     * furniture, which gets no runtime transform and would otherwise hang at the
     * stand-in's item anchor.
     */
    yOffset?: number;
  }[];
  /**
   * Cache for {@link inferHostItemFromModel} — maps a model resource location
   * to the vanilla host item inferred from its parent chain (or undefined when
   * no specific vanilla item ancestor was found). Shared across stages so the
   * parent chain is walked at most once per model id.
   */
  inferredHostItems: Map<string, string | undefined>;
  /**
   * Cache for {@link inferHostItemFromDefinition}. Deliberately separate from
   * {@link inferredHostItems}: that one is keyed by *model* id and this by
   * *item-model* id, and a pack is free to name both the same
   * ("demo:altar" as model and as item definition). Sharing one map let a
   * cached `undefined` from the parent-chain walk suppress the definition
   * lookup entirely for exactly those packs.
   */
  definitionHostItems: Map<string, string | undefined>;
  /**
   * Cache for {@link resolveModel} — a variant-heavy pack (dozens of cmd entries
   * on one item) re-resolves the same model's parent chain repeatedly; memoize
   * it per conversion.
   */
  resolvedModels: Map<string, import("../resolve/modelResolver.js").ResolvedModel | undefined>;
  /**
   * Unique path-name registry per generated-file namespace ("icon", "model",
   * "armor", …). Two pack names that sanitise to the same identifier get
   * distinct suffixes instead of overwriting each other (R-04).
   */
  generatedNames: Map<string, import("../util/generatedName.js").GeneratedNames>;
}

export interface PendingGeometry {
  variant: import("../java/itemVariants.js").ItemVariant;
  resolved: import("../resolve/modelResolver.js").ResolvedModel;
}

/** Geyser Custom Item API v2 mappings file model (built incrementally). */
export interface GeyserMappingsV2 {
  format_version: 2;
  items: Record<string, GeyserItemDefinition[]>;
}

export interface GeyserItemDefinition {
  type: "definition" | "legacy" | "group";
  model?: string;
  custom_model_data?: number;
  bedrock_identifier?: string;
  display_name?: string;
  priority?: number;
  predicate?: unknown;
  predicate_strategy?: "and" | "or";
  bedrock_options?: {
    icon?: string;
    display_handheld?: boolean;
    allow_offhand?: boolean;
    creative_category?: string;
    creative_group?: string;
    protection_value?: number;
    tags?: string[];
  };
  components?: Record<string, unknown>;
  definitions?: GeyserItemDefinition[];
}

export interface GeyserBlockDefinition {
  name: string;
  display_name?: string;
  /** Object form ({identifier}) — matches what current Geyser builds parse. */
  geometry?: { identifier: string };
  material_instances?: Record<string, GeyserMaterialInstance>;
  only_override_states?: boolean;
  state_overrides?: Record<string, Partial<GeyserBlockDefinition>>;
  destructible_by_mining?: number;
  light_emission?: number;
}

export interface GeyserMaterialInstance {
  texture: string;
  render_method?: string;
  face_dimming?: boolean;
  ambient_occlusion?: boolean;
}

export interface PipelineStage {
  name: string;
  run(ctx: ConversionContext): void | Promise<void>;
}
