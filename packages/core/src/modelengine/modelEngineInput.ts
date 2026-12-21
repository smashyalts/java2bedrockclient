import type { VirtualFs } from "../io/vfs.js";
import { parseLenientJson } from "../java/json.js";
import { type BbModel, extractTextures } from "./bbmodel.js";
import { bbmodelToGeometry } from "./bbmodelGeometry.js";
import { bbmodelToAnimations } from "./bbmodelAnimation.js";
import { avoidWindowsDeviceName } from "../util/own.js";
import { fitPathName } from "../util/packPath.js";
import { fastHashString } from "../util/hash.js";

/**
 * Scan an uploaded bundle for Blockbench `.bbmodel` files (ModelEngine /
 * MythicMobs mob models) and produce the `input/` folder the GeyserModelEngine
 * extension consumes. Each model becomes `input/<model>/` containing a Bedrock
 * geometry, an optional animation file, the extracted textures, and a
 * `config.json` (per-texture UV sizes). The extension turns that folder into a
 * full Bedrock entity pack at runtime, so we don't generate entity/render
 * controllers ourselves.
 */
export interface ModelEngineResult {
  /** Files keyed by path under `input/` (e.g. "input/drone/drone.geo.json"). */
  files: Map<string, Uint8Array>;
  /** One entry per model converted, for the report. */
  models: { id: string; source: string; textures: number; animations: number }[];
  /** bbmodels that could not be parsed, with a reason. */
  failed: { source: string; reason: string }[];
  /** bbmodels converted with fidelity losses, one note per lost feature. */
  approximations: { source: string; notes: string[] }[];
}

/**
 * Mirrors the extension's `ModelConfig` (its `@SerializedName` values). GSON
 * silently ignores keys it has no field for, so a wrong name doesn't fail —
 * the option just never takes effect.
 */
interface ModelConfig {
  per_texture_uv_size: Record<string, [number, number]>;
  /** `AnimTextureOptions`: playback rate and how many frames the strip holds. */
  anim_textures: Record<string, { fps: number; frames: number }>;
  binding_bones?: Record<string, string[]>;
}

/** Sanitised model ids are capped so `input/<id>/<id>.animation.json` ≤ 79 chars. */
const MAX_MODEL_ID_CHARS = 28;
/** Total files one conversion's `modelengine_input.zip` may contain. */
const MAX_MODELENGINE_FILES = 16_384;

/**
 * Scan one or more uploaded bundles (the main pack VFS plus any plugin config
 * zips) for `.bbmodel` blueprints. The blueprints and the resource pack often
 * live in different uploads — the RP in the main slot, the ModelEngine folder
 * in a config zip — so all sources are scanned and de-duplicated by model id.
 */
export function buildModelEngineInput(sources: VirtualFs | VirtualFs[]): ModelEngineResult {
  const result: ModelEngineResult = { files: new Map(), models: [], failed: [], approximations: [] };
  const usedIds = new Set<string>();
  const seenSourcePaths = new Set<string>();

  const list = Array.isArray(sources) ? sources : [sources];
  for (let si = 0; si < list.length; si++) {
    scanVfs(list[si]!, si, result, usedIds, seenSourcePaths);
  }
  return result;
}

function scanVfs(
  vfs: VirtualFs,
  sourceIndex: number,
  result: ModelEngineResult,
  usedIds: Set<string>,
  seenSourcePaths: Set<string>,
): void {
  const encoder = new TextEncoder();
  for (const path of vfs.list({ suffix: ".bbmodel" })) {
    // Key by source too: a blueprint with the same relative path in a config
    // zip and the main pack is a different model, not a duplicate.
    const seenKey = `${sourceIndex}:${path}`;
    if (seenSourcePaths.has(seenKey)) continue;
    seenSourcePaths.add(seenKey);
    // Per-model isolation covers EVERYTHING below, including the JSON parse
    // and the sanitised id: a non-string `name`, deeply nested JSON or an
    // absurdly long name used to throw out of buildModelEngineInput (which
    // runs outside the stage loop) and fail the whole conversion (R2-14).
    const pending = new Map<string, Uint8Array>();
    try {
      const text = vfs.readText(path);
      if (text === undefined) continue;
      const model = parseLenientJson<BbModel>(text);
      if (model === undefined || typeof model !== "object" || Array.isArray(model)) {
        result.failed.push({ source: path, reason: "unparseable .bbmodel JSON" });
        continue;
      }
      const rawName = typeof model.name === "string" && model.name.length > 0 ? model.name : baseName(path);
      const baseId = fitModelId(sanitizeId(rawName));
      let modelId = baseId;
      let suffix = 2;
      while (usedIds.has(modelId)) modelId = fitModelId(`${baseId}_${suffix++}`);
      usedIds.add(modelId);
      const identifier = `geometry.${modelId}`;
      const notes: string[] = [];
      const { geometry, boneNames, boneTextures } = bbmodelToGeometry(model, identifier, notes);
      const bones = geometry["minecraft:geometry"]?.[0]?.bones;
      if (!Array.isArray(bones) || bones.length === 0) {
        result.failed.push({ source: path, reason: "no convertible cubes/bones" });
        continue;
      }

      const dir = `input/${modelId}`;
      pending.set(`${dir}/${modelId}.geo.json`, encoder.encode(JSON.stringify(geometry)));

      const textures = extractTextures(model);
      // Names come from the blueprint and are only sanitized, so "Body.png" and
      // "body" both land on "body" — one file silently overwriting the other and
      // both collapsing into a single config entry. Uniquify like model ids and
      // bone names already do, then fit the path budget (R2-14).
      const usedTextureNames = new Set<string>();
      const textureBudget = `input/${modelId}/.png`.length;
      const fitTextureName = (raw: string): string =>
        fitPathName(raw.length > 0 ? raw : "texture", textureBudget) || "texture";
      // Fit BEFORE uniquifying: fitting can truncate two distinct long names to
      // the same budgeted name, which silently overwrote the first texture
      // (R3-F04). Allocate over the fitted strings instead.
      const allocateTextureName = (raw: string): string => {
        const fitted = fitTextureName(raw);
        let name = fitted;
        let n = 2;
        while (usedTextureNames.has(name)) name = fitTextureName(`${fitted}_${n++}`);
        usedTextureNames.add(name);
        return name;
      };
      /** bbmodel texture index → extracted texture (the list is compacted). */
      const byIndex = new Map(textures.map((t) => [t.index, t]));
      // Null-prototype records: a texture named "constructor" must not resolve
      // to Object.prototype's constructor (and crash on .push).
      const perTextureUvSize = Object.create(null) as Record<string, [number, number]>;
      const animTextures = Object.create(null) as Record<string, { fps: number; frames: number }>;
      const resW = finitePositive(model.resolution?.width, 16);
      const resH = finitePositive(model.resolution?.height, 16);
      for (const tex of textures) {
        tex.name = allocateTextureName(tex.name);
        pending.set(`${dir}/${tex.name}.png`, tex.bytes);
        // UVs are authored in the model's own resolution, or per-texture when
        // the texture declares width/height (HD textures differ from the model
        // resolution; the old code used model resolution for every texture —
        // LG-11).
        perTextureUvSize[tex.name] = [finitePositive(tex.width, resW), finitePositive(tex.height, resH)];
        if (tex.animated) {
          // Blockbench animated textures are a vertical strip of square frames,
          // with frame_time in ticks — the extension wants frames per second and
          // a frame count instead. Clamp both so hostile blueprint numbers
          // cannot ask the extension for a billion frames.
          const frames = Math.min(1024, Math.max(1, Math.floor(tex.height / Math.max(1, tex.width))));
          const frameTime = Number.isFinite(tex.frameTime) && tex.frameTime > 0 ? tex.frameTime : 1;
          const fps = 20 / frameTime;
          // Clamp: a subnormal frame_time yields Infinity (JSON null) or 0.
          const fpsSafe = Number.isFinite(fps) && fps > 0 ? Math.min(1000, Math.max(0.001, fps)) : 20;
          animTextures[tex.name] = { fps: fpsSafe, frames };
        }
      }

      // binding_bones: which bones each texture is applied to.
      // model has >1 texture (multi-texture); single-texture defaults to all bones
      // in the extension. Map texture index → name via the textures list order.
      const config: ModelConfig = { per_texture_uv_size: perTextureUvSize, anim_textures: animTextures };
      if (textures.length > 1) {
        const binding = Object.create(null) as Record<string, string[]>;
        for (const [boneName, indices] of boneTextures) {
          for (const idx of indices) {
            // Faces store the bbmodel's own index; `textures` is compacted, so
            // indexing it directly shifts every binding once one texture is
            // skipped and the mob renders with swapped skins.
            const tname = byIndex.get(idx)?.name;
            if (tname === undefined) continue;
            (binding[tname] ??= []).push(boneName);
          }
        }
        if (Object.keys(binding).length > 0) config.binding_bones = binding;
      }
      pending.set(`${dir}/config.json`, encoder.encode(JSON.stringify(config, null, 2)));

      const animations = bbmodelToAnimations(model, modelId, boneNames, notes);
      if (animations !== undefined) {
        pending.set(`${dir}/${modelId}.animation.json`, encoder.encode(JSON.stringify(animations)));
      }
      if (result.files.size + pending.size > MAX_MODELENGINE_FILES) {
        result.failed.push({
          source: path,
          reason: `ModelEngine output limit (${MAX_MODELENGINE_FILES} files) reached — model skipped`,
        });
        continue;
      }
      for (const [file, bytes] of pending) result.files.set(file, bytes);
      if (notes.length > 0) result.approximations.push({ source: path, notes });

      result.models.push({
        id: modelId,
        source: path,
        textures: textures.length,
        animations: animations !== undefined ? Object.keys(animations.animations).length : 0,
      });
    } catch (err) {
      result.failed.push({ source: path, reason: err instanceof Error ? err.message : String(err) });
    }
  }
}

function finitePositive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function baseName(path: string): string {
  const file = path.split("/").pop() ?? path;
  return file.replace(/\.bbmodel$/i, "");
}

function sanitizeId(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  // Windows refuses to create files/folders named CON, NUL, COM1, … — prefix
  // them so the emitted `input/<model>/` folder extracts everywhere (R-36).
  return avoidWindowsDeviceName(s.length > 0 ? s : "model");
}

/**
 * Cap a sanitised id so `input/<id>/<id>.animation.json` stays inside the
 * 79-character Bedrock path budget (id is used twice, so ≤40 chars) and never
 * trips the 4096-byte member-name limit in VirtualFs (R2-14). Long ids keep a
 * readable head plus a 16-hex hash of the full id.
 */
function fitModelId(id: string): string {
  if (id.length <= MAX_MODEL_ID_CHARS) return id;
  const hash = fastHashString(id).slice(0, 16);
  const head = id.slice(0, MAX_MODEL_ID_CHARS - hash.length - 1).replace(/_+$/, "");
  return `${head}_${hash}`;
}
