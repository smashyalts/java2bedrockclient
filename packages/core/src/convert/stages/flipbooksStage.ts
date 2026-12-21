import type { ConversionContext, PipelineStage } from "../context.js";
import { remapVanillaTexture } from "../../data/vanillaTextureMap.js";
import { parseLenientJson } from "../../java/json.js";
import { terrainTextureKey } from "../../naming/packNaming.js";
import { frameTicks } from "../../java/mcmeta.js";

interface McmetaAnimation {
  animation?: {
    frametime?: number;
    frames?: (number | { index: number; time?: number })[];
    interpolate?: boolean;
  };
}

/** Upper bound on the expanded `frames` list after per-frame timing expansion. */
const MAX_EXPANDED_FRAMES = 4096;

interface FlipbookTiming {
  ticksPerFrame: number;
  frames?: number[];
  /** Set when per-frame times were expanded into repeated frame slots, or capped. */
  note?: string;
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) [x, y] = [y, x % y];
  return x || 1;
}

/**
 * Turn a Java animation spec into Bedrock flipbook fields.
 *
 * Bedrock has one uniform `ticks_per_frame` plus an optional `frames` index
 * list. Java allows each frame its own `time` (in ticks). Rather than dropping
 * those timings, the list is expanded onto a common tick grid: every frame is
 * repeated `time / gcd` times and `ticks_per_frame` becomes the gcd. Playback
 * then matches Java tick for tick. When the expansion would be unreasonably
 * long (or the input is malformed) it falls back to the uniform frametime and
 * says so.
 */
function buildFlipbookTiming(anim: NonNullable<McmetaAnimation["animation"]>): FlipbookTiming {
  const uniform = frameTicks(anim.frametime);
  if (anim.frames === undefined) return { ticksPerFrame: uniform };
  if (!Array.isArray(anim.frames)) {
    return { ticksPerFrame: uniform, note: `malformed frames list (not an array) — uniform frametime used` };
  }
  // Cap the source frame list before parsing: a crafted mcmeta with millions of
  // entries would otherwise be walked (and echoed) in full.
  const sourceFrames = anim.frames.slice(0, MAX_EXPANDED_FRAMES);
  const truncatedSource = sourceFrames.length < anim.frames.length;

  const parsed: { index: number; time: number }[] = [];
  for (const f of sourceFrames) {
    if (typeof f === "number") {
      if (Number.isFinite(f) && f >= 0) parsed.push({ index: Math.trunc(f), time: uniform });
    } else if (f !== null && typeof f === "object" && typeof f.index === "number" && Number.isFinite(f.index) && f.index >= 0) {
      const t = typeof f.time === "number" && Number.isFinite(f.time) ? Math.max(1, Math.round(f.time)) : uniform;
      parsed.push({ index: Math.trunc(f.index), time: t });
    }
  }
  if (parsed.length === 0) return { ticksPerFrame: uniform };
  if (parsed.length !== sourceFrames.length) {
    return {
      ticksPerFrame: uniform,
      frames: parsed.map((f) => f.index),
      note: "some frame entries were malformed and were ignored",
    };
  }
  if (truncatedSource) {
    return {
      ticksPerFrame: uniform,
      frames: parsed.map((f) => f.index),
      note: `frame list truncated to the first ${MAX_EXPANDED_FRAMES} entries — uniform frametime used`,
    };
  }

  const times = parsed.map((f) => f.time);
  const first = times[0]!;
  if (times.every((t) => t === first)) {
    return {
      ticksPerFrame: first,
      frames: parsed.map((f) => f.index),
      ...(first !== uniform ? { note: "per-frame times applied via ticks_per_frame" } : {}),
    };
  }

  const base = times.reduce((acc, t) => gcd(acc, t), 0) || 1;
  let total = 0;
  for (const t of times) total += Math.ceil(t / base);
  if (total > MAX_EXPANDED_FRAMES) {
    return {
      ticksPerFrame: uniform,
      frames: parsed.map((f) => f.index),
      note: `per-frame times need ${total} expanded slots (over ${MAX_EXPANDED_FRAMES}) — uniform frametime used`,
    };
  }
  const expanded: number[] = [];
  for (const f of parsed) {
    const repeats = Math.max(1, Math.ceil(f.time / base));
    for (let i = 0; i < repeats; i++) expanded.push(f.index);
  }
  return {
    ticksPerFrame: base,
    frames: expanded,
    note: `per-frame times expanded to ${expanded.length} slots at ${base} tick(s)/frame`,
  };
}

function buildEntry(
  anim: NonNullable<McmetaAnimation["animation"]>,
  flipbookTexture: string,
  atlasTile: string,
): { entry: Record<string, unknown>; note?: string } {
  const timing = buildFlipbookTiming(anim);
  const entry: Record<string, unknown> = {
    flipbook_texture: flipbookTexture,
    atlas_tile: atlasTile,
    ticks_per_frame: timing.ticksPerFrame,
  };
  if (timing.frames !== undefined) entry["frames"] = timing.frames;
  if (anim.interpolate === true) entry["blend_frames"] = true;
  return { entry, ...(timing.note !== undefined ? { note: timing.note } : {}) };
}

/**
 * Converts .png.mcmeta flipbook animations on block textures into Bedrock's
 * flipbook_textures.json. Item icon animations are handled (cropped) by the
 * items stage; entity/attachable texture animations have no Bedrock analogue.
 */
export const flipbooksStage: PipelineStage = {
  name: "flipbooks",
  run(ctx: ConversionContext): void {
    const flipbooks: object[] = [];
    for (const path of ctx.java.list({ prefix: "assets/", suffix: ".png.mcmeta" })) {
      // Per-record isolation: one malformed mcmeta must not abort the whole
      // flipbook stage and discard entries already collected (R-27).
      try {
      const meta = parseLenientJson<McmetaAnimation>(ctx.java.readText(path) ?? "");
      if (meta?.animation === undefined || typeof meta.animation !== "object" || Array.isArray(meta.animation)) continue;
      const texturePath = path.slice(0, -".mcmeta".length);

      if (!texturePath.startsWith("assets/minecraft/textures/block/")) {
        // Custom namespace block textures converted by blocksStage can also
        // be animated — emit flipbook entries for them.
        const customBlockMatch = texturePath.match(/^assets\/([^/]+)\/textures\/block\/(.+)$/);
        if (customBlockMatch) {
          // Reuse the exact terrain key and texture blocksStage registered.
          // Inventing a tile name from the filename produced a key Bedrock
          // could not resolve (so the block never animated) *and* shipped a
          // second copy of the texture that the optimizer could not sweep.
          const textureId = `${customBlockMatch[1]}:block/${customBlockMatch[2]!.slice(0, -".png".length)}`;
          const atlasTile = ctx.blockTextureKeys.get(textureId) ?? terrainTextureKey(textureId);
          const registered = ctx.terrainTextures.get(atlasTile);
          if (registered === undefined) {
            // The block texture never made it into terrain_texture.json (the
            // custom block was not registered), so there is nothing for a
            // flipbook to animate. Say so instead of dropping it silently.
            if (!ctx.geometryHandledTextures.has(texturePath)) {
              ctx.report.skipped(
                "flipbooks",
                path,
                "animated custom block texture was not registered by the blocks stage — animation dropped",
              );
            }
            continue;
          }
          const { entry, note } = buildEntry(meta.animation, registered.textures, atlasTile);
          flipbooks.push(entry);
          const degraded = note !== undefined && /uniform frametime used|malformed|truncated/.test(note);
          if (degraded) ctx.report.approximated("flipbooks", path, note!, ["textures/flipbook_textures.json"]);
          else ctx.report.converted("flipbooks", path, ["textures/flipbook_textures.json", ...(note ? [note] : [])]);
        } else if (!texturePath.includes("/textures/item/")) {
          // Suppress the skip report if the geometry stage already handles this
          // texture via its render controller (3D item animations).
          if (!ctx.geometryHandledTextures.has(texturePath)) {
            ctx.report.skipped(
              "flipbooks",
              path,
              "animation on a non-block texture — Bedrock only animates atlas textures via flipbook_textures.json",
            );
          }
        } else if (!ctx.geometryHandledTextures.has(texturePath)) {
          ctx.report.approximated(
            "flipbooks",
            path,
            "animated item texture — Bedrock item icons are static; the item stage uses the first frame",
          );
        }
        continue;
      }

      const remap = remapVanillaTexture(texturePath);
      if (remap === undefined) continue;
      const atlasTile = remap.outputPath.slice("textures/blocks/".length, -".png".length);
      const { entry, note } = buildEntry(meta.animation, remap.outputPath.slice(0, -".png".length), atlasTile);
      flipbooks.push(entry);
      const degraded = note !== undefined && /uniform frametime used|malformed|truncated/.test(note);
      if (degraded) ctx.report.approximated("flipbooks", path, note!, ["textures/flipbook_textures.json"]);
      else ctx.report.converted("flipbooks", path, ["textures/flipbook_textures.json", ...(note ? [note] : [])]);
      } catch (err) {
        ctx.report.error("flipbooks", path, err instanceof Error ? err.message : String(err));
      }
    }

    if (flipbooks.length > 0) {
      ctx.bedrock.writeJson("textures/flipbook_textures.json", flipbooks);
    }
  },
};
