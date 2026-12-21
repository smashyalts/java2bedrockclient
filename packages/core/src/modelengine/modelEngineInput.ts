import type { VirtualFs } from "../io/vfs.js";
import { parseLenientJson } from "../java/json.js";
import { type BbModel, extractTextures } from "./bbmodel.js";
import { bbmodelToGeometry } from "./bbmodelGeometry.js";
import { bbmodelToAnimations } from "./bbmodelAnimation.js";
import { avoidWindowsDeviceName } from "../util/own.js";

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
 * silently ignores keys it has no field for, so a wrong name doesn't fail — the
 * option just never takes effect.
 */
interface ModelConfig {
  per_texture_uv_size: Record<string, [number, number]>;
  /** `AnimTextureOptions`: playback rate and how many frames the strip holds. */
  anim_textures: Record<string, { fps: number; frames: number }>;
  binding_bones?: Record<string, string[]>;
}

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
  const uniqueModelId = makeUnique(usedIds);

  for (const vfs of Array.isArray(sources) ? sources : [sources]) {
    scanVfs(vfs, result, uniqueModelId, seenSourcePaths);
  }
  return result;
}

function scanVfs(
  vfs: VirtualFs,
  result: ModelEngineResult,
  uniqueModelId: (base: string) => string,
  seenSourcePaths: Set<string>,
): void {
  const encoder = new TextEncoder();
  for (const path of vfs.list({ suffix: ".bbmodel" })) {
    if (seenSourcePaths.has(path)) continue;
    seenSourcePaths.add(path);
    const text = vfs.readText(path);
    if (text === undefined) continue;
    const model = parseLenientJson<BbModel>(text);
    if (model === undefined || typeof model !== "object" || Array.isArray(model)) {
      result.failed.push({ source: path, reason: "unparseable .bbmodel JSON" });
      continue;
    }
    const modelId = uniqueModelId(sanitizeId(model.name ?? baseName(path)));
    // Per-model isolation: a malformed blueprint (wrong field types, absurd
    // shapes) used to throw out of buildModelEngineInput, which runs outside
    // the stage loop — the whole API request/browser conversion failed after
    // every stage had already run (R-34). Files are staged in `pending` so a
    // failure leaves no half-written model behind.
    const pending = new Map<string, Uint8Array>();
    try {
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
      // bone names already do.
      const usedTextureNames = new Set<string>();
      const uniqueTextureName = makeUnique(usedTextureNames);
      for (const tex of textures) tex.name = uniqueTextureName(tex.name);
      /** bbmodel texture index → extracted texture (the list is compacted). */
      const byIndex = new Map(textures.map((t) => [t.index, t]));
      // Null-prototype records: a texture named "constructor" must not resolve
      // to Object.prototype's constructor (and crash on .push).
      const perTextureUvSize = Object.create(null) as Record<string, [number, number]>;
      const animTextures = Object.create(null) as Record<string, { fps: number; frames: number }>;
      const resW = model.resolution?.width && model.resolution.width > 0 ? model.resolution.width : 16;
      const resH = model.resolution?.height && model.resolution.height > 0 ? model.resolution.height : 16;
      for (const tex of textures) {
        pending.set(`${dir}/${tex.name}.png`, tex.bytes);
        // UVs are authored in the model's resolution space; tell the extension so
        // it doesn't fall back to a 16×16 assumption on HD textures.
        perTextureUvSize[tex.name] = [resW, resH];
        if (tex.animated) {
          // Blockbench animated textures are a vertical strip of square frames,
          // with frame_time in ticks — the extension wants frames per second and
          // a frame count instead.
          const frames = tex.width > 0 ? Math.max(1, Math.floor(tex.height / tex.width)) : 1;
          animTextures[tex.name] = { fps: 20 / Math.max(1, tex.frameTime), frames };
        }
      }

      // binding_bones: which bones each texture is applied to. Only emit when the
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
 * Allocator for names that must stay unique inside one `used` set. Remembers
 * the next suffix per base so N identical names cost O(N) total rather than
 * re-scanning from "_2" for every one of them (quadratic on a hostile file
 * with tens of thousands of duplicate names).
 */
function makeUnique(used: Set<string>): (base: string) => string {
  const next = new Map<string, number>();
  return (base: string): string => {
    let candidate = base;
    if (used.has(candidate)) {
      let i = next.get(base) ?? 2;
      while (used.has(`${base}_${i}`)) i++;
      candidate = `${base}_${i}`;
      next.set(base, i + 1);
    }
    used.add(candidate);
    return candidate;
  };
}
