import type {
  ConversionContext,
  GeyserBlockDefinition,
  GeyserMaterialInstance,
  PipelineStage,
} from "../context.js";
import { resolveModel, resolveTextureRef, type ResolvedModel } from "../../resolve/modelResolver.js";
import { buildGeometry } from "../../bedrock/geometry.js";
import { alphaBleed, decodeCached, decodeCachedForEdit, encodePng, firstFrame, type RgbaImage } from "../../image/png.js";
import { buildAtlas } from "../../image/atlas.js";
import { safeName, terrainTextureKey } from "../../naming/packNaming.js";
import { fitFilePath, fitPathName } from "../../util/packPath.js";
import { uniqueGeneratedName } from "../../util/generatedName.js";
import { parseResourceLocation } from "../../java/javaPack.js";
import type { JavaElement, JavaFaceName } from "../../java/model.js";

/**
 * Path budget for block names (see {@link fitPathName}): terrain_texture.json
 * points at the texture by path, so that template sets the limit. The geometry
 * file is found by the identifier inside it and gets {@link fitFilePath}.
 */
const BLOCK_TEXTURE_PATH_RESERVED = "textures/geyser_custom/blocks/.png".length;

/**
 * Custom blocks. Oraxen / ItemsAdder / Nexo implement custom blocks by
 * overriding the blockstates of "mechanic" vanilla blocks (note_block,
 * tripwire, mushroom blocks) — each state combination renders a custom model.
 * We convert those blockstate variants into Geyser custom block mappings
 * (format_version 1) with per-state overrides, plus the Bedrock-side
 * geometry + terrain_texture entries.
 */

/**
 * Vanilla blocks plugins repurpose for custom blocks, with the full property
 * set of each.
 *
 * Geyser resolves a `state_overrides` key by rebuilding `<block>[<key>]` and
 * looking it up in its Java block-state registry, whose keys come from
 * `BlockState.toString()` — every property of the block, in the order Geyser's
 * `Blocks` table declares them (alphabetical for all of these), values
 * lowercased. A key that is reordered, partial, or differently cased is simply
 * not in the registry, and Geyser throws away the whole block entry.
 *
 * Resource-pack blockstate files are under no such constraint: Nexo writes
 * `instrument=harp,powered=false,note=0` for note_block, which has to be
 * reordered before it means anything to Geyser.
 */
const MECHANIC_BLOCKS: Record<string, string[]> = {
  note_block: ["instrument", "note", "powered"],
  tripwire: ["attached", "disarmed", "east", "north", "powered", "south", "west"],
  mushroom_stem: ["down", "east", "north", "south", "up", "west"],
  brown_mushroom_block: ["down", "east", "north", "south", "up", "west"],
  red_mushroom_block: ["down", "east", "north", "south", "up", "west"],
  cave_vines: ["age", "berries"],
  cave_vines_plant: ["berries"],
  chorus_plant: ["down", "east", "north", "south", "up", "west"],
  sugar_cane: ["age"],
};

interface BlockstateVariant {
  model: string;
  /** Clockwise rotations in degrees (multiples of 90). */
  x?: number;
  y?: number;
  uvlock?: boolean;
  weight?: number;
}

interface BlockstateFile {
  variants?: Record<string, BlockstateVariant | BlockstateVariant[]>;
  multipart?: unknown[];
}

/**
 * Every legal value of every property of the mechanic blocks above, used to
 * expand Java `multipart` blockstates (which describe states by conditions,
 * not by full state keys) into the full state keys Geyser's registry expects.
 */
const MECHANIC_PROPERTY_VALUES: Record<string, Record<string, string[]>> = {
  note_block: {
    instrument: [
      "harp", "basedrum", "snare", "hat", "bass", "flute", "bell", "guitar", "chime",
      "xylophone", "iron_xylophone", "cow_bell", "didgeridoo", "bit", "banjo", "pling",
      "zombie", "skeleton", "creeper", "dragon", "wither_skeleton", "piglin", "custom_head",
    ],
    note: Array.from({ length: 25 }, (_, i) => String(i)),
    powered: ["true", "false"],
  },
  tripwire: {
    attached: ["true", "false"], disarmed: ["true", "false"], east: ["true", "false"],
    north: ["true", "false"], powered: ["true", "false"], south: ["true", "false"],
    west: ["true", "false"],
  },
  mushroom_stem: boolSides(),
  brown_mushroom_block: boolSides(),
  red_mushroom_block: boolSides(),
  cave_vines: { age: Array.from({ length: 26 }, (_, i) => String(i)), berries: ["true", "false"] },
  cave_vines_plant: { berries: ["true", "false"] },
  chorus_plant: boolSides(),
  sugar_cane: { age: Array.from({ length: 16 }, (_, i) => String(i)) },
};

function boolSides(): Record<string, string[]> {
  return {
    down: ["true", "false"], east: ["true", "false"], north: ["true", "false"],
    south: ["true", "false"], up: ["true", "false"], west: ["true", "false"],
  };
}

interface MultipartPart {
  when?: unknown;
  variant: BlockstateVariant | undefined;
}

export const blocksStage: PipelineStage = {
  name: "blocks",
  run(ctx: ConversionContext): void {
    for (const [block, properties] of Object.entries(MECHANIC_BLOCKS)) {
      const path = `assets/minecraft/blockstates/${block}.json`;
      const state = ctx.java.readJson<BlockstateFile>(path);
      if (state === undefined) continue;
      if (state.variants === undefined) {
        if (state.multipart !== undefined) {
          try {
            convertMultipart(ctx, block, path, state.multipart, properties);
          } catch (err) {
            ctx.report.error("blocks", path, err instanceof Error ? err.message : String(err));
          }
        }
        continue;
      }
      try {
        convertBlockstates(ctx, block, path, state.variants, properties);
      } catch (err) {
        ctx.report.error("blocks", path, err instanceof Error ? err.message : String(err));
      }
    }

    // Non-mechanic blockstates are not convertible hosts, but when their
    // variants point at a model that ships in the pack they are custom blocks
    // the user expects to see. Report one skipped entry per host instead of
    // silently ignoring them (R3 LG-03).
    for (const path of ctx.java.list({ prefix: "assets/", suffix: ".json" })) {
      const m = path.match(/^assets\/([^/]+)\/blockstates\/(.+)\.json$/);
      if (m === null) continue;
      const block = m[2]!;
      if (MECHANIC_BLOCKS[block] !== undefined) continue;
      const statePath = path;
      const state = ctx.java.readJson<BlockstateFile>(statePath);
      if (state === undefined) continue;
      const refs: string[] = [];
      const collectVariant = (v: unknown): void => {
        if (Array.isArray(v)) for (const x of v) collectVariant(x);
        else if (v !== null && typeof v === "object") {
          const model = (v as { model?: unknown }).model;
          if (typeof model === "string") refs.push(model);
        }
      };
      if (state.variants !== undefined && state.variants !== null && typeof state.variants === "object") {
        for (const v of Object.values(state.variants)) collectVariant(v);
      }
      if (Array.isArray(state.multipart)) {
        for (const part of state.multipart) {
          if (part !== null && typeof part === "object") collectVariant((part as { variant?: unknown }).variant);
        }
      }
      const custom = refs.some((model) => {
        const loc = parseResourceLocation(model);
        return ctx.java.has(`assets/${loc.namespace}/models/${loc.path}.json`);
      });
      if (custom) {
        ctx.report.skipped(
          "blocks",
          path,
          `blockstate targets non-mechanic host "${block}" — Geyser custom-block mapping only supports ${Object.keys(MECHANIC_BLOCKS).join(", ")}`,
        );
      }
    }
  },
};

/** What {@link buildBlockDefinition} produces: a definition before its state key and rotation are attached. */
type BuiltBlockDefinition = Partial<GeyserBlockDefinition> & { name?: string };

function convertBlockstates(
  ctx: ConversionContext,
  block: string,
  path: string,
  variants: NonNullable<BlockstateFile["variants"]>,
  properties: string[],
): void {
  const overrides: Record<string, Partial<GeyserBlockDefinition>> = {};
  let base: GeyserBlockDefinition | undefined;
  let converted = 0;
  let variantArrays = 0;
  let uvlockCount = 0;
  /** model id -> its built definition (undefined = tried and unusable). */
  const builtByModel = new Map<string, BuiltBlockDefinition | undefined>();

  for (const [stateKey, variantRaw] of Object.entries(variants)) {
    if (Array.isArray(variantRaw) && variantRaw.length > 1) variantArrays++;
    const variant = Array.isArray(variantRaw) ? variantRaw[0] : variantRaw;
    if (variant?.model === undefined) continue;
    if (variant.uvlock === true) uvlockCount++;

    // Only variants whose model actually ships in the pack are custom.
    const loc = parseResourceLocation(variant.model);
    if (!ctx.java.has(`assets/${loc.namespace}/models/${loc.path}.json`)) continue;

    const resolved = resolveModel(ctx.java, variant.model, ctx.resolvedModels);
    if (resolved === undefined) continue;

    // One model commonly backs many states (a note_block maps a dozen
    // instrument/note combinations to the same model). Building it per state
    // re-stitched the atlas, re-alpha-bled it and re-encoded the PNG at zlib 9
    // every time, all writing to the same output path. Build once per model.
    if (!builtByModel.has(variant.model)) {
      builtByModel.set(variant.model, buildBlockDefinition(ctx, variant.model, resolved));
    }
    const built = builtByModel.get(variant.model);
    if (built === undefined) {
      ctx.report.skipped("blocks", `${path} [${stateKey}]`, `model ${variant.model} has no usable elements/textures`);
      continue;
    }
    // Copy per state: `transformation` below is written onto the definition, and
    // states sharing a model must not inherit each other's rotation.
    const def: BuiltBlockDefinition = { ...built };
    delete (def as Record<string, unknown>)["name"];
    // Blockstate x/y rotations (directional blocks/furniture). Java rotates
    // clockwise; Bedrock transformations rotate counter-clockwise.
    const rx = normalizeAngle(-(variant.x ?? 0));
    const ry = normalizeAngle(-(variant.y ?? 0));
    if (rx !== 0 || ry !== 0) {
      (def as unknown as Record<string, unknown>)["transformation"] = { rotation: [rx, ry, 0] };
    }
    const geyserStateKey = normalizeStateKey(stateKey, properties);
    if (geyserStateKey === undefined) {
      ctx.report.skipped(
        "blocks",
        `${path} [${stateKey}]`,
        `blockstate key doesn't name every ${block} property (${properties.join(", ")}) — Geyser looks the full state up in its registry and rejects the block if it's missing`,
      );
      continue;
    }
    overrides[geyserStateKey] = def;
    if (base === undefined) {
      // Geyser registers each custom block as geyser_custom:<name>; two
      // mechanic blocks (note_block + tripwire) reusing one model would emit
      // the same name and Geyser throws, discarding the second block entry.
      base = { ...def, name: uniqueBlockName(ctx, def.name ?? safeName(variant.model)) };
      // A rotated variant's transformation must not become the block default.
      delete (base as unknown as Record<string, unknown>)["transformation"];
    }
    converted++;
  }

  if (base === undefined || converted === 0) return;

  ctx.geyserBlocks[`minecraft:${block}`] = {
    ...base,
    only_override_states: true,
    state_overrides: overrides,
  };
  ctx.report.converted("blocks", path, [`${converted} custom block state(s) mapped`]);
  if (variantArrays > 0) {
    ctx.report.approximated(
      "blocks",
      path,
      `${variantArrays} state(s) define a weighted/random variant array — Bedrock shows only the first variant (R3 LG-07)`,
    );
  }
  if (uvlockCount > 0) {
    ctx.report.approximated("blocks", path, `uvlock rotation requested on ${uvlockCount} variant(s) — Bedrock block transformation has no UV lock (R3 LG-07)`);
  }
}

/** True when a Java multipart `when` condition matches a full block state. */
function whenMatches(when: unknown, state: Record<string, string>): boolean {
  if (when === undefined || when === null) return true;
  if (Array.isArray(when)) {
    for (let i = 0; i < when.length; i++) if (whenMatches(when[i], state)) return true;
    return false;
  }
  if (typeof when !== "object") return false;
  const obj = when as Record<string, unknown>;
  // Java's StatePredicate allows "OR"/"AND" keys alongside ordinary property
  // conditions in the same object; every key must hold (they are ANDed).
  // Allocation-free on purpose: this runs parts × 1,150 states times (R2-09).
  for (const key of Object.keys(obj)) {
    if (key === "OR") {
      const v = obj.OR;
      const list = Array.isArray(v) ? v : [v];
      let ok = false;
      for (let i = 0; i < list.length; i++) {
        if (whenMatches(list[i], state)) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
      continue;
    }
    if (key === "AND") {
      const v = obj.AND;
      const list = Array.isArray(v) ? v : [v];
      for (let i = 0; i < list.length; i++) if (!whenMatches(list[i], state)) return false;
      continue;
    }
    const actual = Object.hasOwn(state, key) ? state[key] : undefined;
    if (actual === undefined) return false;
    const raw = obj[key];
    if (Array.isArray(raw)) {
      let ok = false;
      for (let i = 0; i < raw.length; i++) {
        if (String(raw[i]).toLowerCase() === actual) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
    } else if (String(raw).toLowerCase() !== actual) {
      return false;
    }
  }
  return true;
}

/**
 * Convert a `multipart` blockstate file. Java describes those as a list of
 * `{ when, apply }` parts that combine per state; Bedrock's block mapping
 * takes one definition per full state key. Every state of the mechanic block's
 * property domain is enumerated, matched against the parts in order, and the
 * first part whose model exists in the pack supplies that state's definition.
 *
 * A state with several matching parts renders all of them in Java and only
 * the first here — reported as approximated so the difference is visible.
 * States with no matching part are left uncovered (Bedrock falls back to the
 * base definition, which is the first converted state).
 */
function convertMultipart(
  ctx: ConversionContext,
  block: string,
  path: string,
  multipart: unknown[],
  properties: string[],
): void {
  const domain = MECHANIC_PROPERTY_VALUES[block];
  if (domain === undefined) {
    ctx.report.skipped("blocks", path, "multipart blockstate — no property domain known for this mechanic block");
    return;
  }
  for (const property of properties) {
    if (domain[property] === undefined) {
      ctx.report.skipped("blocks", path, `multipart blockstate — no value domain known for ${block}.${property}`);
      return;
    }
  }

  // Cap the part list: each part is checked against up to 1,150 states, so a
  // multi-MB blockstate with 100k+ parts burned tens of seconds of CPU (R2-09).
  // No legitimate multipart blockstate comes near 4096 parts.
  const MAX_MULTIPART_PARTS = 4096;
  if (multipart.length > MAX_MULTIPART_PARTS) {
    ctx.report.approximated(
      "blocks",
      path,
      `multipart has ${multipart.length} parts — only the first ${MAX_MULTIPART_PARTS} are considered`,
    );
  }
  const parts: MultipartPart[] = [];
  const seenParts = new Set<string>();
  for (const raw of multipart.slice(0, MAX_MULTIPART_PARTS)) {
    if (raw === null || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const applyRaw = obj["apply"];
    const variant = Array.isArray(applyRaw) ? (applyRaw[0] as BlockstateVariant | undefined) : (applyRaw as BlockstateVariant | undefined);
    let part: MultipartPart;
    if (variant !== undefined && variant !== null && typeof variant === "object" && typeof variant.model === "string") {
      part = { when: obj["when"], variant };
    } else {
      part = { when: obj["when"], variant: undefined };
    }
    // Collapse duplicates (common in exported packs) before the state loop.
    let key: string;
    try {
      key = JSON.stringify([part.when ?? null, part.variant?.model ?? null, part.variant?.x ?? 0, part.variant?.y ?? 0]);
    } catch {
      key = "";
    }
    if (key !== "" && seenParts.has(key)) continue;
    if (key !== "") seenParts.add(key);
    parts.push(part);
  }
  if (parts.length === 0) return;

  const overrides: Record<string, Partial<GeyserBlockDefinition>> = {};
  let base: GeyserBlockDefinition | undefined;
  let converted = 0;
  let ambiguous = 0;
  let fallbackParts = 0;
  const builtByModel = new Map<string, BuiltBlockDefinition | undefined>();

  // Cartesian product of every property's values, in the properties order.
  const stateKeys: string[] = [""];
  for (const property of properties) {
    const values = domain[property]!;
    const next: string[] = [];
    for (const prefix of stateKeys) {
      for (const value of values) next.push(prefix === "" ? `${property}=${value}` : `${prefix},${property}=${value}`);
    }
    stateKeys.length = 0;
    stateKeys.push(...next);
  }

  let uncovered = 0;
  for (const stateKey of stateKeys) {
    const state: Record<string, string> = {};
    for (const pair of stateKey.split(",")) {
      const eq = pair.indexOf("=");
      state[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const matching = parts.filter((part) => whenMatches(part.when, state) && part.variant !== undefined);
    if (matching.length === 0) {
      uncovered++;
      continue;
    }
    if (matching.length > 1) ambiguous++;
    // Prefer a matching part whose model actually ships in the pack; the old
    // code stopped at the first match even when it was a vanilla model and a
    // later custom part existed (R3 LG-08).
    const chosenIndex = matching.findIndex((part) => {
      const m = part.variant!.model;
      if (typeof m !== "string") return false;
      const l = parseResourceLocation(m);
      return ctx.java.has(`assets/${l.namespace}/models/${l.path}.json`);
    });
    if (chosenIndex === -1) continue;
    if (chosenIndex > 0) fallbackParts++;
    const variant = matching[chosenIndex]!.variant!;
    const loc = parseResourceLocation(variant.model);
    const resolved = resolveModel(ctx.java, variant.model, ctx.resolvedModels);
    if (resolved === undefined) continue;
    if (!builtByModel.has(variant.model)) {
      builtByModel.set(variant.model, buildBlockDefinition(ctx, variant.model, resolved));
    }
    const built = builtByModel.get(variant.model);
    if (built === undefined) continue;
    const def: BuiltBlockDefinition = { ...built };
    delete (def as Record<string, unknown>)["name"];
    const rx = normalizeAngle(-(variant.x ?? 0));
    const ry = normalizeAngle(-(variant.y ?? 0));
    if (rx !== 0 || ry !== 0) {
      (def as unknown as Record<string, unknown>)["transformation"] = { rotation: [rx, ry, 0] };
    }
    overrides[stateKey] = def;
    if (base === undefined) {
      base = { ...def, name: uniqueBlockName(ctx, def.name ?? safeName(variant.model)) };
      delete (base as unknown as Record<string, unknown>)["transformation"];
    }
    converted++;
  }

  if (base === undefined || converted === 0) {
    ctx.report.skipped("blocks", path, "multipart blockstate matched no pack models");
    return;
  }
  ctx.geyserBlocks[`minecraft:${block}`] = {
    ...base,
    only_override_states: true,
    state_overrides: overrides,
  };
  ctx.report.converted("blocks", path, [`${converted} custom block state(s) mapped from multipart`]);
  if (ambiguous > 0) {
    ctx.report.approximated(
      "blocks",
      path,
      `${ambiguous} state(s) match more than one multipart part — Bedrock shows only the first matching part's model`,
    );
  }
  if (fallbackParts > 0 || uncovered > 0) {
    const bits: string[] = [];
    if (fallbackParts > 0) bits.push(`${fallbackParts} state(s) used a later matching part because the first was not a pack model`);
    if (uncovered > 0) bits.push(`${uncovered} state(s) matched no multipart part (Java renders the base block there)`);
    ctx.report.approximated("blocks", path, `${bits.join("; ")} (R3 LG-08)`);
  }
}

/**
 * Rewrite a resource-pack blockstate variant key into the exact string Geyser's
 * block-state registry is keyed by: every property of the block, sorted by
 * property name, values lowercased. Returns undefined when the key can't be
 * made to match — a partial key (the pack matched on a subset of properties) or
 * one naming a property the block doesn't have. Emitting those anyway makes
 * Geyser reject the whole block, so they're reported and dropped instead.
 */
function normalizeStateKey(key: string, properties: string[]): string | undefined {
  const trimmed = key.trim();
  if (trimmed === "") return undefined;
  const values = new Map<string, string>();
  for (const pair of trimmed.split(",")) {
    const eq = pair.indexOf("=");
    if (eq === -1) return undefined;
    values.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim().toLowerCase());
  }
  if (values.size !== properties.length) return undefined;
  const parts: string[] = [];
  for (const property of properties) {
    const value = values.get(property);
    if (value === undefined) return undefined;
    parts.push(`${property}=${value}`);
  }
  return parts.join(",");
}

/** Wrap an angle into (-180, 180] in 90° steps. */
function normalizeAngle(deg: number): number {
  let a = deg % 360;
  if (a > 180) a -= 360;
  if (a <= -180) a += 360;
  return a;
}

/**
 * Unique custom-block name across every block this conversion emits. Geyser
 * keys custom blocks by `geyser_custom:<name>` and throws when a second entry
 * claims the same identifier, dropping that whole block mapping.
 */
function uniqueBlockName(ctx: ConversionContext, preferred: string): string {
  const used = new Set<string>();
  for (const existing of Object.values(ctx.geyserBlocks)) {
    const name = (existing as { name?: unknown }).name;
    if (typeof name === "string") used.add(name);
  }
  if (!used.has(preferred)) return preferred;
  for (let i = 2; ; i++) {
    const candidate = `${preferred}_${i}`;
    if (!used.has(candidate)) return candidate;
  }
}

const FULL_CUBE_FACES: JavaFaceName[] = ["up", "down", "north", "south", "east", "west"];

function buildBlockDefinition(
  ctx: ConversionContext,
  modelId: string,
  resolved: ResolvedModel,
): BuiltBlockDefinition | undefined {
  // Registry name: block models whose ids sanitise identically get distinct
  // atlas/geometry file names instead of overwriting each other (R-04). The
  // "model:"/"texture:" seed prefix shares ONE "block" namespace with
  // registerTerrainTexture while the readable name still comes from the raw
  // id — a block model and a face texture with the same id used to write the
  // same file and terrain key (R2-17).
  const name = uniqueGeneratedName(ctx.generatedNames, "block", `model:${modelId}`, BLOCK_TEXTURE_PATH_RESERVED, modelId);
  const elements = resolved.elements ?? [];
  if (elements.length === 0) return undefined;
  if (
    elements.some((el) =>
      Object.values(el.faces ?? {}).some((f) => typeof f.tintindex === "number" && f.tintindex >= 0),
    )
  ) {
    ctx.report.approximated(
      "blocks",
      modelId,
      "model faces use tintindex — Bedrock block geometry cannot apply Java biome/team tints (R3 LG-10)",
    );
  }

  // Full 16³ cube → use the builtin full-block geometry with per-face materials.
  const el0 = elements[0]!;
  const rotated =
    el0.rotation !== undefined &&
    Number.isFinite(el0.rotation.angle) &&
    Math.abs(el0.rotation.angle % 360) > 0.001;
  const fullCube =
    elements.length === 1 &&
    !rotated &&
    el0.from.every((v) => v === 0) &&
    el0.to.every((v) => v === 16);

  if (fullCube) {
    const materials: Record<string, GeyserMaterialInstance> = {};
    const faceTextures = new Map<JavaFaceName, string>();
    for (const face of FULL_CUBE_FACES) {
      const ref = el0.faces?.[face]?.texture;
      if (ref === undefined) continue;
      const id = resolveTextureRef(resolved.textures, ref);
      if (id !== undefined) faceTextures.set(face, id);
    }
    if (faceTextures.size === 0) return undefined;

    const uniqueTextures = new Set(faceTextures.values());
    if (uniqueTextures.size === 1) {
      const id = [...uniqueTextures][0]!;
      const key = registerTerrainTexture(ctx, id);
      if (key === undefined) return undefined;
      materials["*"] = { texture: key, render_method: renderMethodForTexture(ctx, id) };
    } else {
      for (const [face, id] of faceTextures) {
        const key = registerTerrainTexture(ctx, id);
        if (key === undefined) continue;
        materials[face] = { texture: key, render_method: renderMethodForTexture(ctx, id) };
      }
      // Bedrock needs a wildcard fallback.
      const firstKey = Object.values(materials)[0];
      if (firstKey !== undefined) materials["*"] = firstKey;
    }
    // All face textures failed to decode: emitting `{}` produced an invisible
    // block instead of a clean skip (R3 stages F3-05).
    if (Object.keys(materials).length === 0) return undefined;
    return {
      name,
      geometry: { identifier: "minecraft:geometry.full_block" },
      material_instances: materials,
    };
  }

  // Non-cube model → convert to a custom block geometry with a stitched atlas.
  const textureIds = new Set<string>();
  for (const element of elements) {
    for (const face of Object.values(element.faces ?? {})) {
      const id = resolveTextureRef(resolved.textures, face.texture);
      if (id !== undefined) textureIds.add(id);
    }
  }
  if (textureIds.size === 0) return undefined;

  const images = new Map<string, RgbaImage>();
  for (const id of textureIds) {
    const texPath = ctx.java.assetPath("textures", id, ".png");
    const image = decodeCached(ctx.java.read.bind(ctx.java), texPath, ctx.textureCache);
    if (image === undefined) continue;
    let img = image;
    if (img.height > img.width && ctx.java.has(texPath + ".mcmeta")) {
      img = firstFrame(img);
      ctx.report.approximated(
        "blocks",
        modelId,
        `animated block texture ${id} cropped to its first frame (3D block models use a stitched static atlas)`,
      );
    }
    images.set(id, img);
  }
  if (images.size === 0) return undefined;

  const atlas = buildAtlas(images);
  alphaBleed(atlas.image);
  const atlasPath = `textures/geyser_custom/blocks/${name}`;
  ctx.bedrock.write(atlasPath + ".png", encodePng(atlas.image));
  const textureKey = registerTerrainTextureRaw(ctx, `gcb_${name}`, atlasPath);

  const geometryId = `geometry.geyser_custom.block_${name}`;
  const faceTexture = (element: JavaElement, faceName: JavaFaceName) => {
    const face = element.faces?.[faceName];
    if (face === undefined) return undefined;
    const id = resolveTextureRef(resolved.textures, face.texture);
    return id !== undefined ? atlas.placements.get(id) : undefined;
  };
  const geo = buildGeometry(geometryId, elements, faceTexture, {
    width: atlas.image.width,
    height: atlas.image.height,
  });
  // Blocks don't need the attachable bone chain, but the extra bones are harmless.
  ctx.bedrock.writeJson(fitFilePath("models/blocks/geyser_custom/", name, ".geo.json"), geo.geometry);
  ctx.report.approximated(
    "blocks",
    modelId,
    "non-cube block model converted with item-style geometry math — verify orientation in-game",
  );

  return {
    name,
    geometry: { identifier: geometryId },
    material_instances: {
      "*": {
        texture: textureKey,
        render_method: images.size > 0 ? renderMethodForImage([...images.values()][0]!) : "alpha_test",
      },
    },
  };
}

/** Pick a Bedrock render method from the texture's alpha channel (R3 LG-22). */
function renderMethodForImage(image: RgbaImage): "opaque" | "alpha_test" | "blend" {
  let hasCutout = false;
  let hasPartial = false;
  const d = image.data;
  for (let i = 3; i < d.length; i += 4) {
    const a = d[i]!;
    if (a === 0) hasCutout = true;
    else if (a !== 255) hasPartial = true;
    if (hasCutout && hasPartial) break;
  }
  if (hasPartial) return "blend";
  if (hasCutout) return "alpha_test";
  return "opaque";
}

function renderMethodForTexture(ctx: ConversionContext, textureId: string): "opaque" | "alpha_test" | "blend" {
  const texPath = ctx.java.assetPath("textures", textureId, ".png");
  const image = decodeCached(ctx.java.read.bind(ctx.java), texPath, ctx.textureCache);
  return image === undefined ? "alpha_test" : renderMethodForImage(image);
}

/** Copy a java texture into the pack and register it in terrain_texture.json. */
function registerTerrainTexture(ctx: ConversionContext, textureId: string): string | undefined {
  // Names are allocated through the registry so two texture ids that sanitise
  // to the same identifier (`ruby-sword` / `ruby_sword`) do not share one
  // terrain key and file (R-04). Same texture id → same key.
  const textureName = uniqueGeneratedName(
    ctx.generatedNames,
    "block",
    `texture:${textureId}`,
    BLOCK_TEXTURE_PATH_RESERVED,
    textureId,
  );
  const key = `gcb_${textureName}`;
  if (ctx.terrainTextures.has(key)) return key;
  const texPath = ctx.java.assetPath("textures", textureId, ".png");
  // For edit: alphaBleed below writes into the image, and the cached instance is
  // shared with every other stage that reads this texture.
  const image = decodeCachedForEdit(ctx.java.read.bind(ctx.java), texPath, ctx.textureCache);
  if (image === undefined) return undefined;
  let img = image;
  // Keep the full vertical strip: Bedrock flipbooks animate terrain_atlas
  // tiles, so cropping here silently turned every animated block texture into
  // a still while flipbooksStage reported success (R3 LG-01).
  alphaBleed(img);
  const out = `textures/geyser_custom/blocks/${textureName}`;
  ctx.bedrock.write(out + ".png", encodePng(img), { origin: "generated", stage: "blocks" });
  ctx.terrainTextures.set(key, { textures: out });
  // Record the key only after the texture actually exists, so flipbooksStage
  // never looks up a key for a failed decode (R3 residual).
  ctx.blockTextureKeys.set(textureId, key);
  return key;
}

/**
 * Register a stitched atlas under a terrain key.
 *
 * Unlike {@link registerTerrainTexture} this always writes a fresh entry, so it
 * must not reuse a key: a non-cube model and a face texture can safeName to the
 * same string ("oraxen:block/ruby_block" both ways), and silently repointing the
 * existing key would make the earlier block render this one's atlas.
 */
function registerTerrainTextureRaw(ctx: ConversionContext, key: string, path: string): string {
  let unique = key;
  for (let i = 2; ctx.terrainTextures.has(unique); i++) unique = `${key}_${i}`;
  ctx.terrainTextures.set(unique, { textures: path });
  return unique;
}
