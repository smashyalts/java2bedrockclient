import type { ConversionContext, PendingGeometry, PipelineStage } from "../context.js";
import { buildAtlas } from "../../image/atlas.js";
import { buildGeometry } from "../../bedrock/geometry.js";
import { buildDisplayAnimations } from "../../bedrock/animations.js";
import {
  buildFlipbookRenderController,
  buildItemAttachable,
  buildSheetRenderController,
  buildStaticRenderController,
  UV_ANIM_MATERIAL,
} from "../../bedrock/attachable.js";
import { parseLenientJson } from "../../java/json.js";
import { alphaBleed, blit, createImage, crop, settleModelTexture, decodeCached, decodePng, type RgbaImage } from "../../image/png.js";
import { createEncodeQueue, type EncodeJob } from "../../image/encodeQueue.js";
import { timeOp } from "../../report/timings.js";
import { renderModelIcon } from "../../image/modelRender.js";
import { defaultUv } from "../../bedrock/geometry.js";
import { buildDefinition } from "./itemsStage.js";
import { safeName } from "../../naming/packNaming.js";
import { parseResourceLocation } from "../../java/javaPack.js";
import { parseScaleMagnitude, type FurnitureTransform } from "../../java/configShared.js";
import { frameTicks } from "../../java/mcmeta.js";
import { fastHash } from "../../util/hash.js";
import { fitFilePath, fitPathName } from "../../util/packPath.js";
import { uniqueGeneratedName } from "../../util/generatedName.js";
import { own } from "../../util/own.js";
import type { JavaElement, JavaFaceName } from "../../java/model.js";
import type { ResolvedModel } from "../../resolve/modelResolver.js";
import { inferHostItemFromModel } from "../../resolve/modelResolver.js";
import { resolveTextureRef } from "../../resolve/modelResolver.js";
/** 2x2 magenta placeholder for missing textures (classic "missing texture" look). */
function missingTexture(): RgbaImage {
  const data = new Uint8Array(2 * 2 * 4);
  const px = [
    [255, 0, 255, 255],
    [0, 0, 0, 255],
    [0, 0, 0, 255],
    [255, 0, 255, 255],
  ];
  px.forEach((p, i) => data.set(p, i * 4));
  return { width: 2, height: 2, data };
}

interface LoadedTexture {
  /** Frame images (single entry for static textures). */
  frames: RgbaImage[];
  /** Java frametime in ticks (1 tick = 1/20 s). */
  frametime: number;
}

interface McmetaAnimation {
  animation?: {
    frametime?: number;
    interpolate?: boolean;
    frames?: (number | { index: number; time?: number })[];
  };
}

/** Linear blend of two same-size images (t=0 → a, t=1 → b), as Java's interpolate does. */
function blendImages(a: RgbaImage, b: RgbaImage, t: number): RgbaImage {
  if (a.width !== b.width || a.height !== b.height) {
    // Size mismatch — can't blend, return a copy of a (resting frame).
    return { width: a.width, height: a.height, data: a.data.slice() };
  }
  const out = new Uint8Array(a.data.length);
  for (let i = 0; i < a.data.length; i++) {
    out[i] = Math.round(a.data[i]! + (b.data[i]! - a.data[i]!) * t);
  }
  return { width: a.width, height: a.height, data: out };
}

/**
 * Ceiling on the baked flipbook cycle. The LCM of several coprime strip cycles
 * grows fast, and every tick slot costs a stitched atlas PNG in the pack; past
 * this the animation is subsampled instead (see maxAnimationFrames).
 */
const MAX_TIMELINE_TICKS = 600;

/**
 * Pixel budget for interpolated flipbook frames. `entries` (≤4096) and ticks
 * (≤1000 each) bound the COUNT; without a pixel bound one 1024×2048 strip with
 * two 1000-tick entries materialised ~2000 full RGBA frames (2.8 GB RSS from a
 * 1 KB upload, R2-02). 32 Mpx ≈ 128 MB of frame buffers.
 */
const MAX_INTERPOLATED_PIXELS = 32 * 1024 * 1024;

function gcd(a: number, b: number): number {
  while (b !== 0) [a, b] = [b, a % b];
  return a;
}

/**
 * Lowest common multiple, guarded against a zero/negative cycle length so a
 * malformed mcmeta cannot collapse the timeline or make it unbounded.
 */
function lcm(a: number, b: number): number {
  if (a <= 0 || b <= 0) return Math.max(1, a, b);
  const product = (a / gcd(a, b)) * b;
  // A pack with several coprime frametimes can push the true LCM into the
  // thousands of ticks; every slot is a stitched atlas, so cap the cycle rather
  // than emit a pack that is mostly animation frames.
  return Math.min(product, MAX_TIMELINE_TICKS);
}

/**
 * Load a texture, splitting mcmeta flipbook strips into ordered frames.
 * Per-frame `time` values are honoured by expanding frames on a gcd tick
 * grid, so a frame lasting 2× the base frametime appears twice.
 *
 * Results are memoized by texture id for the whole stage: a source texture
 * shared by many models (particle sheets, reused flipbooks) is decoded and
 * split once. Downstream never mutates the returned frames (atlas blit copies
 * pixels out), so sharing them is safe.
 */
interface StageTextureCache {
  map: Map<string, LoadedTexture | undefined>;
  /** Decoded pixels retained by this stage-local cache. */
  pixels: number;
}

/** Stage-local frame cache budget: 32 Mpx (~128 MB) across all cached strips. */
const STAGE_TEXTURE_CACHE_PIXELS = 32 * 1024 * 1024;

function loadTexture(
  ctx: ConversionContext,
  textureId: string,
  cache: StageTextureCache,
): LoadedTexture | undefined {
  const cached = cache.map.get(textureId);
  if (cached !== undefined || cache.map.has(textureId)) return cached;
  const result = loadTextureUncached(ctx, textureId);
  // Budgeted cache: without a cap every distinct animated strip stayed
  // resident for the whole stage, on top of the shared decode cache (R2-04).
  const pixels = result === undefined ? 0 : result.frames.reduce((n, f) => n + f.width * f.height, 0);
  if (pixels > 0 && cache.pixels + pixels > STAGE_TEXTURE_CACHE_PIXELS) {
    cache.map.clear();
    cache.pixels = 0;
  }
  if (pixels <= STAGE_TEXTURE_CACHE_PIXELS) {
    cache.map.set(textureId, result);
    cache.pixels += pixels;
  }
  return result;
}

function loadTextureUncached(ctx: ConversionContext, textureId: string): LoadedTexture | undefined {
  const path = ctx.java.assetPath("textures", textureId, ".png");
  // Record that this texture is handled by the geometry stage so the flipbook
  // stage doesn't report it as "skipped: animation on a non-block texture".
  ctx.geometryHandledTextures.add(path);
  const image = decodeCached(ctx.java.read.bind(ctx.java), path, ctx.textureCache);
  if (image === undefined) return undefined;

  const metaText = ctx.java.readText(path + ".mcmeta");
  const meta = metaText !== undefined ? parseLenientJson<McmetaAnimation>(metaText) : undefined;
  if (meta?.animation === undefined || image.height <= image.width) {
    return { frames: [image], frametime: 1 };
  }

  const frameH = image.width;
  const stripCount = Math.floor(image.height / frameH);
  const strip: RgbaImage[] = [];
  for (let i = 0; i < stripCount; i++) {
    strip.push({
      width: image.width,
      height: frameH,
      data: image.data.slice(i * image.width * frameH * 4, (i + 1) * image.width * frameH * 4),
    });
  }

  const baseTime = frameTicks(meta.animation.frametime);
  // Validate and cap the frame list before mapping: a crafted .png.mcmeta with
  // a huge or malformed `frames` array must not expand into unbounded images or
  // throw inside the resample loop (R3 stages F3-02).
  const rawFrames = meta.animation.frames;
  const rawEntries: unknown[] = Array.isArray(rawFrames) ? rawFrames : strip.map((_, i) => i);
  const entries: { index: number; ticks: number }[] = [];
  for (const f of rawEntries.slice(0, MAX_MCMA_FRAMES)) {
    if (typeof f === "number") {
      if (Number.isInteger(f) && f >= 0) entries.push({ index: Math.min(f, strip.length - 1), ticks: baseTime });
    } else if (f !== null && typeof f === "object") {
      const obj = f as { index?: unknown; time?: unknown };
      if (typeof obj.index === "number" && Number.isInteger(obj.index) && obj.index >= 0) {
        entries.push({ index: Math.min(obj.index, strip.length - 1), ticks: frameTicks(obj.time ?? baseTime) });
      }
    }
  }
  if (entries.length === 0) return { frames: strip, frametime: baseTime };

  // Interpolated animation: Java cross-fades between frames every tick, so
  // resample the whole cycle on a 1-tick grid with per-tick blends. Frame count
  // AND total frame pixels are budgeted: every non-key frame is a fresh RGBA
  // allocation, so the budget caps `frames × framePixels` at 32 Mpx (R2-02).
  if (meta.animation.interpolate === true) {
    const framePixels = Math.max(1, image.width * frameH);
    const maxFrames = Math.max(1, Math.min(MAX_MCMA_FRAMES, Math.floor(MAX_INTERPOLATED_PIXELS / framePixels)));
    const frames: RgbaImage[] = [];
    let truncated = false;
    outer: for (let i = 0; i < entries.length; i++) {
      const cur = strip[Math.min(entries[i]!.index, strip.length - 1)]!;
      const next = strip[Math.min(entries[(i + 1) % entries.length]!.index, strip.length - 1)]!;
      for (let s = 0; s < entries[i]!.ticks; s++) {
        if (frames.length >= maxFrames) {
          truncated = true;
          break outer;
        }
        const t = s / entries[i]!.ticks;
        frames.push(t === 0 ? cur : blendImages(cur, next, t));
      }
    }
    if (truncated) {
      ctx.report.approximated(
        "items-3d",
        textureId,
        `interpolated animation truncated to ${frames.length} frame(s) — ${framePixels}px per frame exceeds the animation pixel budget`,
      );
    }
    return { frames: frames.length > 0 ? frames : strip, frametime: 1 };
  }

  // Uniform tick grid: gcd of all durations; repeat frames to their length.
  const unit = entries.reduce((acc, e) => gcd(acc, e.ticks), entries[0]!.ticks);
  const frames: RgbaImage[] = [];
  for (const e of entries) {
    const img = strip[Math.min(e.index, strip.length - 1)]!;
    for (let r = 0; r < e.ticks / unit && frames.length < MAX_MCMA_FRAMES; r++) frames.push(img);
  }
  return { frames, frametime: unit };
}

/**
 * Converts 3D item models collected by the items stage into Bedrock
 * geometry + attachable + animation trios, and registers Geyser mappings.
 */
/** Hard cap on source/expanded flipbook frames read from one .png.mcmeta. */
const MAX_MCMA_FRAMES = 4096;

/**
 * Path budget for the model name (see {@link fitPathName}). Only the texture
 * paths pin it down — they're referenced by path from the attachable, so the
 * name in them can't be shortened independently. Every other file this stage
 * writes is found by the identifier inside it, so those get {@link fitFilePath}
 * at the write instead of dragging the name down to their longer templates.
 *
 * Every part of a split model has up to 2000 frames of its own, so the frame
 * number can run to five digits.
 */
const ATLAS_TEXTURE_RESERVED = "textures/geyser_custom/atlases/_f99999.png".length;

/** One separately drawn part of a model: a geometry, its texture frames and their clock. */
interface BakedPart {
  /** Textures drawn by this part. */
  ids: Set<string>;
  /** Atlas of the first frame; every frame has the same layout. */
  atlas: ReturnType<typeof buildAtlas>;
  /** Texture path per timeline slot (repeats when a frame is held, or when all slots are on one sheet). */
  framePaths: string[];
  /** Set when the slots are cells of one sheet instead of separate files. */
  sheet?: SheetGrid;
  /** Slots the full animation needs, before maxAnimationFrames. */
  fullSlots: number;
  fps: number;
}

interface SheetGrid {
  columns: number;
  rows: number;
}

/** Largest animation sheet per side; every device Bedrock runs on takes this. */
const MAX_SHEET_DIM = 2048;

/**
 * Grid for a sheet of `count` cells, or undefined when it would be too big.
 * As few columns as fit: a frame then sits right below the one before it, close
 * enough for deflate to find the repeat.
 */
function sheetGrid(count: number, width: number, height: number): SheetGrid | undefined {
  for (let columns = 1; columns * width <= MAX_SHEET_DIM; columns *= 2) {
    const rows = Math.ceil(count / columns);
    if (rows * height <= MAX_SHEET_DIM) return { columns, rows };
  }
  return undefined;
}

/**
 * Bake the texture frames for one part of a model: stitch its textures into an
 * atlas per timeline slot, writing each distinct atlas once.
 *
 * Tick-accurate timeline: textures may have different frametimes and frame
 * counts (multi-strip items). The timeline runs on the gcd of all frametimes,
 * and each texture picks its frame by real time, so every strip plays at its
 * own correct speed.
 */
async function bakePart(
  ctx: ConversionContext,
  textures: Map<string, LoadedTexture>,
  nextPath: () => string,
  atlasCache: Map<string, string>,
  enqueue: (job: EncodeJob) => Promise<void>,
): Promise<BakedPart> {
  const animated = [...textures.values()].filter((t) => t.frames.length > 1);
  const unit = animated.length > 0 ? animated.map((t) => t.frametime).reduce(gcd) : 1;
  // LCM, not max: with a 6-tick and an 8-tick strip, a max of 8 makes the
  // 6-tick one restart mid-cycle every time the timeline wraps, so it visibly
  // rewinds. The LCM is the first tick where every strip is simultaneously back
  // at frame 0, which is the only seamless loop point.
  const durationTicks = Math.max(
    1,
    animated.map((t) => t.frames.length * t.frametime).reduce(lcm, 1),
  );
  const fullSlots = Math.ceil(durationTicks / unit);
  // 0 = unlimited (keep the full animation, default) — but never more than a
  // hard safety ceiling: the loop below bakes one RGBA atlas per timeline slot,
  // so a crafted mcmeta (huge frame counts / frame times) could otherwise ask
  // for an unbounded number of images. 2000 slots is far beyond real packs.
  const HARD_TIMELINE_CAP = 2000;
  const frameCap =
    ctx.options.maxAnimationFrames > 0
      ? Math.min(Math.max(1, Math.floor(ctx.options.maxAnimationFrames)), HARD_TIMELINE_CAP)
      : Math.min(fullSlots, HARD_TIMELINE_CAP);
  const timelineFrames = Math.max(1, Math.min(fullSlots, frameCap));
  // fps for the render controller; compensates when the timeline is subsampled.
  const fps = (timelineFrames * 20) / durationTicks;

  const store = async (image: RgbaImage): Promise<string> => {
    // Key on the dimensions too: two atlases can hold identical bytes at
    // different shapes (a 2x8 and a 4x4 of the same flat colour), and the
    // geometry is emitted with its own texture_width/height — reusing the other
    // shape's PNG would make every UV sample the wrong region.
    const hash = timeOp("atlas.hash", () => `${image.width}x${image.height}:${fastHash(image.data)}`);
    let path = atlasCache.get(hash);
    if (path === undefined) {
      path = nextPath();
      await enqueue({ path: path + ".png", image });
      atlasCache.set(hash, path);
    }
    return path;
  };

  const framePaths: string[] = [];
  let atlas!: ReturnType<typeof buildAtlas>;
  // Two-level dedup, cheapest first:
  //  1. selection key (which source frame each texture sits on) — a perfect
  //     within-part key, so timeline slots that resolve to the same selection
  //     skip the stitch + alpha-bleed + encode entirely;
  //  2. content hash of the stitched pixels — catches distinct selections that
  //     still render identical atlases (repeated/interpolated source frames)
  //     and duplicates across models, skipping the encode.
  const selectionCache = new Map<string, string>();
  // With animationSheets the slots become cells of one image, repeats included.
  const wantsSheet =
    ctx.options.animationSheets && timelineFrames > 1 && ctx.options.attachableMaterial.includes("alphatest");
  let grid: SheetGrid | undefined;
  let sheet: RgbaImage | undefined;
  const cellOf = new Map<string, number>();
  const cellAt = (slot: number): [number, number] => [
    (slot % grid!.columns) * atlas.image.width,
    Math.floor(slot / grid!.columns) * atlas.image.height,
  ];
  for (let f = 0; f < timelineFrames; f++) {
    // Real time (ticks) this timeline slot represents.
    const ticks = (f * durationTicks) / timelineFrames;
    // Same insertion order every frame → identical atlas placements.
    const frameImages = new Map<string, RgbaImage>();
    const selection: string[] = [];
    for (const [id, tex] of textures) {
      const idx = Math.floor(ticks / tex.frametime) % tex.frames.length;
      frameImages.set(id, tex.frames[idx]!);
      selection.push(`${id}:${idx}`);
    }
    const selKey = selection.join("|");
    const drawn = cellOf.get(selKey);
    if (sheet !== undefined && drawn !== undefined) {
      blit(sheet, crop(sheet, ...cellAt(drawn), atlas.image.width, atlas.image.height), ...cellAt(f));
      continue;
    }
    const bySelection = f === 0 ? undefined : selectionCache.get(selKey);
    if (bySelection !== undefined) {
      framePaths.push(bySelection);
      continue;
    }

    const frameAtlas = buildAtlas(frameImages);
    settleModelTexture(frameAtlas.image, ctx.options.attachableMaterial);
    if (f === 0) {
      atlas = frameAtlas;
      if (wantsSheet) grid = sheetGrid(timelineFrames, atlas.image.width, atlas.image.height);
      if (grid !== undefined) sheet = createImage(grid.columns * atlas.image.width, grid.rows * atlas.image.height);
    }
    if (sheet !== undefined) {
      blit(sheet, frameAtlas.image, ...cellAt(f));
      cellOf.set(selKey, f);
      continue;
    }

    const path = await store(frameAtlas.image);
    selectionCache.set(selKey, path);
    framePaths.push(path);
  }
  if (sheet !== undefined) framePaths.push(...new Array<string>(timelineFrames).fill(await store(sheet)));
  return { ids: new Set(textures.keys()), atlas, framePaths, sheet: grid, fullSlots, fps };
}

/**
 * Split a model's textures into separately drawn parts: everything that never
 * changes in one (or a few, see below), and each animated texture in its own.
 * Stitching them together instead means shipping the whole atlas again for every
 * frame, and with two strips of different lengths for every combination of their
 * frames. The parts are drawn in the order returned.
 *
 * Materials that blend are drawn in face order, so those models stay whole.
 * So does everything when the animation is cut to one frame: nothing moves, and
 * an item without render controllers only draws its first part.
 */
function splitParts(
  ctx: ConversionContext,
  loaded: Map<string, LoadedTexture>,
  resolved: PendingGeometry["resolved"],
): Map<string, LoadedTexture>[] {
  const isAnimated = (t: LoadedTexture): boolean => t.frames.length > 1;
  const { splitAnimatedTextures, maxAnimationFrames, attachableMaterial } = ctx.options;
  const oneFrame = maxAnimationFrames > 0 && maxAnimationFrames < 2;
  if (!splitAnimatedTextures || oneFrame || /blend/i.test(attachableMaterial)) return [loaded];
  const still = new Set([...loaded].filter(([, t]) => !isAnimated(t)).map(([id]) => id));
  const moving = new Set([...loaded.keys()].filter((id) => !still.has(id)));
  if (moving.size === 0) return [loaded];

  // Where two faces overlap in one plane the one drawn last shows, and that has
  // to stay the one that comes last in the model. So a texture waits until all
  // that lie below it are in an earlier part, or in the same one.
  const below = new Map<string, Set<string>>([...loaded.keys()].map((id) => [id, new Set()]));
  for (const [under, over] of overlappingTextures(resolved, /one_sided/i.test(attachableMaterial))) {
    if (loaded.has(under)) below.get(over)?.add(under);
  }
  const waits = (id: string, together?: Set<string>): boolean =>
    [...below.get(id)!].some((under) => (still.has(under) || moving.has(under)) && !together?.has(under));
  const parts: string[][] = [];
  while (still.size + moving.size > 0) {
    const before = parts.length;
    // As many still textures as possible share a part.
    const batch = new Set(still);
    for (let size = -1; size !== batch.size; ) {
      size = batch.size;
      for (const id of batch) if (waits(id, batch)) batch.delete(id);
    }
    if (batch.size > 0) parts.push([...batch]);
    for (const id of batch) still.delete(id);
    // Then every animated one that can go, so that the next batch is large too.
    for (let id; (id = [...moving].find((m) => !waits(m, new Set([m])))) !== undefined; ) {
      parts.push([id]);
      moving.delete(id);
    }
    if (parts.length === before) return [loaded]; // each lies on the other somewhere
  }
  return parts.map((ids) => new Map(ids.map((id) => [id, loaded.get(id)!])));
}

/**
 * Pairs of textures [below, above] with faces that overlap in one plane, by the
 * order the whole model draws them. The client picks the order within a single
 * element, so there a pair is listed both ways round.
 */
function overlappingTextures(resolved: PendingGeometry["resolved"], oneSided: boolean): [string, string][] {
  interface Face {
    texture: string;
    element: number;
    /** Directions of the two edges, and the corners. */
    edges: [Vec3, Vec3];
    corners: Vec3[];
    plane: number;
  }
  const EPSILON = 1e-4;
  // Rectangles in one plane overlap unless an edge direction of either separates them.
  const overlap = (x: Face, y: Face): boolean =>
    Math.abs(x.plane - y.plane) < EPSILON &&
    [...x.edges, ...y.edges].every((edge) => {
      const [p, q] = [x, y].map((face) => face.corners.map((corner) => dot(corner, edge))) as [number[], number[]];
      return Math.min(Math.max(...p), Math.max(...q)) - Math.max(Math.min(...p), Math.min(...q)) > EPSILON;
    });
  const pairs: [string, string][] = [];
  // Faces turned the same way, in drawing order.
  const groups = new Map<string, Face[]>();
  for (const [index, element] of (resolved.elements ?? []).entries()) {
    const place = elementTransform(element);
    const zero = place([0, 0, 0]);
    const directions = AXES.map((axis) => {
      const [x, y, z] = place(axis).map((v, i) => v - zero[i]!) as Vec3;
      const length = Math.hypot(x, y, z);
      return [x / length, y / length, z / length] as Vec3;
    });
    for (const [side, face] of Object.entries(element.faces ?? {})) {
      const texture = resolveTextureRef(resolved.textures, face.texture);
      if (texture === undefined) continue;
      const axis = side === "east" || side === "west" ? 0 : side === "up" || side === "down" ? 1 : 2;
      const [a, b] = [0, 1, 2].filter((n) => n !== axis) as [number, number];
      const far = side === "east" || side === "up" || side === "south";
      const corners = [0, 1, 2, 3].map((n) => {
        const corner: Vec3 = [0, 0, 0];
        corner[axis] = (far ? element.to : element.from)[axis]!;
        corner[a] = (n & 1 ? element.to : element.from)[a]!;
        corner[b] = (n & 2 ? element.to : element.from)[b]!;
        return place(corner);
      });
      let normal = directions[axis]!.map((v) => (far ? v : -v)) as Vec3;
      // A one-sided material does not draw a face seen from behind; any other
      // draws both, so there the two directions of a plane count as one.
      if (!oneSided && normal.find((v) => Math.abs(v) > EPSILON)! < 0) normal = normal.map((v) => -v) as Vec3;
      const later: Face = { texture, element: index, edges: [directions[a]!, directions[b]!], corners, plane: dot(normal, corners[0]!) };
      const key = normal.map((v) => Math.round(v * 1000) + 0).join();
      const group = groups.get(key) ?? [];
      groups.set(key, group);
      for (const earlier of group) {
        if (earlier.texture === texture || !overlap(earlier, later)) continue;
        pairs.push([earlier.texture, texture]);
        if (earlier.element === index) pairs.push([texture, earlier.texture]);
      }
      group.push(later);
    }
  }
  return pairs;
}

type Vec3 = [number, number, number];
const AXES: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Where a point of an element ends up: its rotation, and the stretch of `rescale`. */
function elementTransform({ rotation }: JavaElement): (point: Vec3) => Vec3 {
  if (!rotation?.angle || !Number.isFinite(rotation.angle)) return (point) => point;
  const { origin, axis, angle, rescale } = rotation;
  const turned = { x: 0, y: 1, z: 2 }[axis];
  const [a, b] = [(turned + 1) % 3, (turned + 2) % 3] as [number, number];
  const radians = (angle * Math.PI) / 180;
  const scale = rescale === true ? 1 / Math.cos(radians) : 1;
  const [sin, cos] = [Math.sin(radians) * scale, Math.cos(radians) * scale];
  return (point) => {
    const out: Vec3 = [...point];
    const [u, v] = [point[a]! - origin[a]!, point[b]! - origin[b]!];
    out[a] = origin[a]! + u * cos - v * sin;
    out[b] = origin[b]! + u * sin + v * cos;
    return out;
  };
}

/** Attachable file for a bedrock identifier; Bedrock reads the id inside, so the name only has to be unique. */
function attachablePath(identifier: string): string {
  return fitFilePath("attachables/geyser_custom/", safeName(identifier.split(":")[1] ?? identifier), ".json");
}

export const geometryStage: PipelineStage = {
  name: "items-3d",
  async run(ctx: ConversionContext): Promise<void> {
    // Group variants by model so shared models produce one geometry/attachable.
    const byModel = new Map<string, PendingGeometry[]>();
    for (const pending of ctx.pendingGeometry) {
      const list = byModel.get(pending.variant.model) ?? [];
      list.push(pending);
      byModel.set(pending.variant.model, list);
    }
    ctx.pendingGeometry.length = 0;

    // Global content cache (fast FNV of atlas pixels): dedups identical atlas
    // frames across the whole pack — repeated animation frames and shared
    // texture sets (bow_0/1/2 charge variants) reuse one PNG.
    const atlasCache = new Map<string, string>();
    // Decode each source texture once, even when many models share it.
    const textureCache: StageTextureCache = { map: new Map(), pixels: 0 };
    // Read sprites.json once instead of re-parsing it per model.
    const spritesJson = ctx.java.readJson<Record<string, string>>("sprites.json") ?? {};
    // PNG encoding is the stage hotspot. The shared encode queue bounds queued
    // RGBA, batches pool jobs, and falls back safely on encoder failure (R2-03/R3).
    const encodeQueue = createEncodeQueue({
      encoder: ctx.options.pngEncoder,
      poolThreshold: ctx.limits.encodePoolThreshold,
      flushPixels: ctx.limits.encodeFlushPixels,
      write: (path, bytes) => ctx.bedrock.write(path, bytes, { origin: "generated", stage: "items-3d" }),
      onError: (source, message) => ctx.report.error("items-3d", source, message),
    });
    const enqueue = (job: EncodeJob): Promise<void> => encodeQueue.enqueue(job);

    let done = 0;
    for (const [modelId, group] of byModel) {
      done++;
      ctx.progress("items-3d", done, byModel.size);
      try {
        await convertModel(ctx, modelId, group, atlasCache, enqueue, textureCache, spritesJson);
      } catch (err) {
        ctx.report.error("items-3d", modelId, err instanceof Error ? err.message : String(err));
      }
    }
    await encodeQueue.flush();
  },
};

async function convertModel(
  ctx: ConversionContext,
  modelId: string,
  group: PendingGeometry[],
  atlasCache: Map<string, string>,
  enqueue: (job: EncodeJob) => Promise<void>,
  textureCache: StageTextureCache,
  spritesJson: Record<string, string>,
): Promise<void> {
  const resolved = group[0]!.resolved;
  const elements = resolved.elements ?? [];
  if (
    elements.some((el) =>
      Object.values(el.faces ?? {}).some((f) => typeof f.tintindex === "number" && f.tintindex >= 0),
    )
  ) {
    ctx.report.approximated(
      "items-3d",
      modelId,
      "model faces use tintindex — Bedrock geometry cannot apply Java biome/team tints (R3 LG-10)",
    );
  }

  // 1. Collect the distinct textures used by element faces.
  const textureIds = new Set<string>();
  for (const element of elements) {
    for (const face of Object.values(element.faces ?? {})) {
      const id = resolveTextureRef(resolved.textures, face.texture);
      if (id !== undefined) textureIds.add(id);
    }
  }
  if (textureIds.size === 0) {
    ctx.report.skipped("items-3d", modelId, "3D model has no textured faces");
    return;
  }

  // 2. Load textures (magenta placeholder for missing ones), splitting
  // mcmeta flipbook strips into frames.
  const loaded = new Map<string, LoadedTexture>();
  for (const id of textureIds) {
    const tex = loadTexture(ctx, id, textureCache);
    if (tex === undefined) {
      ctx.report.approximated("items-3d", modelId, `texture ${id} missing — magenta placeholder used`);
      loaded.set(id, { frames: [missingTexture()], frametime: 1 });
    } else {
      loaded.set(id, tex);
    }
  }

  // 3. Texture frames: Bedrock attachables have no native texture animation, so
  // we write one texture per frame and cycle them with a render controller
  // (time-indexed texture array).

  // Name every generated file after the model, short enough that its atlas
  // texture path stays under the Bedrock limit. The registry makes the name
  // unique across models that sanitise identically (`ruby-sword` vs
  // `ruby_sword`): otherwise the second model overwrites the first's geometry,
  // atlas, animation and icon while both mappings point at the survivor (R-04).
  const name = uniqueGeneratedName(ctx.generatedNames, "model", modelId, ATLAS_TEXTURE_RESERVED);

  let written = 0;
  const nextPath = (): string => {
    const n = written++;
    return `textures/geyser_custom/atlases/${name}${n === 0 ? "" : `_f${n}`}`;
  };
  const parts: BakedPart[] = [];
  for (const textures of splitParts(ctx, loaded, resolved)) {
    parts.push(await bakePart(ctx, textures, nextPath, atlasCache, enqueue));
  }
  const atlasDownscale = parts.find((p) => p.atlas.downscaled !== undefined)?.atlas;
  const atlasPath = parts[0]!.framePaths[0]!;
  const images = new Map<string, RgbaImage>([...loaded].map(([id, t]) => [id, t.frames[0]!]));

  // 4. Geometry.
  const geometryId = `geometry.geyser_custom.${name}`;
  const facePlacement = (part: BakedPart) => (element: JavaElement, faceName: JavaFaceName) => {
    const face = element.faces?.[faceName];
    if (face === undefined) return undefined;
    const id = resolveTextureRef(resolved.textures, face.texture);
    return id !== undefined && part.ids.has(id) ? part.atlas.placements.get(id) : undefined;
  };
  // Crossbows render backward on Bedrock (its native crossbow hold aims the
  // item bone opposite to the Java model), so re-aim their geometry 180°.
  const flipFacing = groupBaseItem(ctx, group) === "minecraft:crossbow";
  // Part 0 is the attachable's default geometry; the rest are `a1`, `a2`, ...
  const partGeometryIds = parts.map((_, i) => (i === 0 ? geometryId : `${geometryId}.a${i}`));
  const geos = timeOp("geometry.build", () =>
    parts.map((part, i) =>
      buildGeometry(
        partGeometryIds[i]!,
        elements,
        facePlacement(part),
        { width: part.atlas.image.width, height: part.atlas.image.height },
        { flipFacing, dropEmptyCubes: parts.length > 1 },
      ),
    ),
  );
  const usedUvRotation = geos.some((g) => g.usedUvRotation);
  const geometryFile = {
    format_version: (geos.find((g) => g.usedUvRotation) ?? geos[0]!).geometry.format_version,
    "minecraft:geometry": geos.flatMap((g) => g.geometry["minecraft:geometry"]),
  };
  timeOp("json.write", () =>
    ctx.bedrock.writeJson(fitFilePath("models/entity/geyser_custom/", name, ".geo.json"), geometryFile),
  );

  // 5. Display-transform animations. Back cosmetics (HMCCosmetics backpacks —
  // armor-stand head items) get a head lift: Bedrock renders those lower than Java.
  const backpacks = ctx.options.backpackItems;
  const isBackpack =
    backpacks.length > 0 &&
    group.some(({ variant }) => {
      const keys = [
        ...(variant.source.kind === "modern"
          ? [parseResourceLocation(variant.source.itemModelId).path.toLowerCase()]
          : []),
        parseResourceLocation(variant.model).path.split("/").pop()!.toLowerCase(),
        ...(variant.baseItem !== undefined && cmdOf(variant) !== undefined
          ? [ctx.options.cmdItemKeys[`${variant.baseItem}|${cmdOf(variant)}`] ?? ""]
          : []),
      ];
      return keys.some((k) => k !== "" && backpacks.includes(k));
    });
  const anims = buildDisplayAnimations(name, resolved.display, isBackpack ? { headLift: 12 } : undefined);
  ctx.bedrock.writeJson(fitFilePath("animations/geyser_custom/", name, ".animation.json"), anims.file);
  if (isBackpack) {
    ctx.report.approximated(
      "items-3d",
      modelId,
      "back cosmetic (HMCCosmetics backpack): head position lifted +12 units to compensate Bedrock armor-stand rendering — report over/under-shoot for tuning",
    );
  }

  // 6. Render controllers when animated (shared by all attachables): one per
  // part, each drawing its own geometry with its own texture frames.
  const isAnimated = parts.some((p) => p.framePaths.length > 1);
  let renderControllers: string[] | undefined;
  let extraTextures: Record<string, string> | undefined;
  let extraGeometry: Record<string, string> | undefined;
  const extraMaterials = parts.some((p) => p.sheet !== undefined) ? { anim: UV_ANIM_MATERIAL } : undefined;
  if (isAnimated) {
    renderControllers = [];
    extraTextures = {};
    extraGeometry = {};
    const shortnameOf = new Map<string, string>([[atlasPath, "default"]]);
    const controllers: Record<string, unknown> = {};
    for (const [i, part] of parts.entries()) {
      const shortnames = part.framePaths.map((path) => {
        let shortname = shortnameOf.get(path);
        if (shortname === undefined) {
          shortname = `frame${shortnameOf.size}`;
          shortnameOf.set(path, shortname);
          extraTextures![shortname] = path;
        }
        return shortname;
      });
      const id = `controller.render.gc_${name}${i === 0 ? "" : `.a${i}`}`;
      if (i > 0) extraGeometry[`a${i}`] = partGeometryIds[i]!;
      renderControllers.push(id);
      const file =
        part.sheet !== undefined
          ? buildSheetRenderController({
              id,
              geometryShortname: i === 0 ? "default" : `a${i}`,
              materialShortname: "anim",
              textureShortname: shortnames[0]!,
              frames: shortnames.length,
              fps: part.fps,
              ...part.sheet,
            })
        : shortnames.length > 1
          ? buildFlipbookRenderController({
              id,
              frameShortnames: shortnames,
              fps: part.fps,
              geometryShortname: i === 0 ? "default" : `a${i}`,
            })
          : buildStaticRenderController(id, i === 0 ? "default" : `a${i}`, shortnames[0]!);
      Object.assign(controllers, file.render_controllers);
    }
    ctx.bedrock.writeJson(
      fitFilePath("render_controllers/geyser_custom/", name, ".render_controllers.json"),
      { format_version: "1.10.0", render_controllers: controllers },
    );
  }

  // 7. Icon: sprites.json override → isometric software render of the model.
  const iconKey = await pickIcon(ctx, modelId, name, resolved, images, enqueue, spritesJson);

  // 8. Register a mapping entry per variant, and an attachable per unique
  // bedrock identifier (definitions may get item-model based identifiers, so
  // one shared model can back several bedrock items).
  // Furniture (GeyserDisplayEntity) placement. The extension reads the server
  // item_display entity's transform and applies it at runtime, so pieces whose
  // plugin uses a real display transform (FIXED etc.) are repositioned live and
  // need no baked offset. But furniture placed with `display_transform: NONE`
  // (common for Nexo furniture) carries NO runtime transform — it's authored
  // upright in block space and the extension just hangs it at the stand-in's
  // item anchor, ~1.3 blocks up, so it floats. For those we seat it by its
  // vertical centre. vanilla-scale comes from the plugin's own furniture scale
  // (authoritative — Nexo sets the transform in its config, not the model's
  // display.fixed), falling back to the model when no plugin hint exists.
  const furnitureTransform = furnitureTransformForGroup(ctx, group);
  // Scale: Java's client applies the model's own display transform for whatever
  // context the plugin places with — a FIXED piece picks up `display.fixed`,
  // routinely a 1.7–3x enlargement that the model is authored to rely on.
  // Bedrock has no client-side display transform, so the piece renders at
  // 1/that of its Java size.
  //
  // The extension's fix is `vanilla-scale`, which sets the Bedrock entity scale
  // to the plugin's own scale times `vanilla-scale-multiplier`. That entity
  // scale is the ONLY scale the attached model gets — the rig animates its own
  // bone scale from the live entity transform, but a bone's scale does not
  // reach an attachable bound to it (measured in game: multiplying it in came
  // out exactly 2x too big for a 0.5-scale piece). So the multiplier is the
  // display scale on its own, and the extension's product is the Java size.
  //
  // A furniture item whose plugin config named no transform still gets the
  // correction when its model carries a non-identity `display.fixed`: authoring
  // one is only worth doing for a piece placed FIXED.
  const furnitureContext =
    furnitureTransform?.context ??
    (furnitureTransform?.none !== true &&
    (resolved.display?.fixed?.scale?.some((v) => Math.abs(v - 1) > 0.01) ?? false)
      ? ("fixed" as const)
      : undefined);
  const furnitureDisplayScale =
    furnitureContext !== undefined
      ? parseScaleMagnitude(resolved.display?.[furnitureContext]?.scale)
      : 1;
  const furnitureVanillaScale = Math.abs(furnitureDisplayScale - 1) > 0.001;
  const furnitureScaleMultiplier = furnitureVanillaScale ? furnitureDisplayScale : 0;
  const furnitureYOffset =
    furnitureTransform?.none === true && elements.length > 0
      ? furnitureSeatOffset(elements)
      : 0;

  const attachableMaterial = ctx.options.attachableMaterial;

  // Head cosmetic heuristic: a 3D model that defines a `head` display transform
  // but no hand transforms (thirdperson/firstperson) is a hat / head cosmetic
  // (HMCCosmetics-style), not a held item. Emit an equippable head component so
  // Geyser renders it on the player's head instead of in the hand.
  const headCosmetic =
    elements.length > 0 &&
    resolved.display?.head !== undefined &&
    resolved.display.thirdperson_righthand === undefined &&
    resolved.display.firstperson_righthand === undefined;

  const attachableIds = new Set<string>();
  for (const { variant } of group) {
    const definition = buildDefinition(ctx, variant, {
      icon: iconKey,
      displayHandheld: false,
      furnitureVanillaScale,
      furnitureScaleMultiplier,
      furnitureYOffset,
    });
    if (headCosmetic) {
      definition.components = {
        ...definition.components,
        "minecraft:equippable": { slot: "head" },
      };
    }
    ctx.definitionTextures.set(definition, [...textureIds]);
    const identifier = definition.bedrock_identifier!;
    if (attachableIds.has(identifier)) continue;
    attachableIds.add(identifier);
    ctx.bedrock.writeJson(
      attachablePath(identifier),
      buildItemAttachable({
        identifier,
        material: attachableMaterial,
        texture: atlasPath,
        geometry: geometryId,
        animations: anims.refs,
        extraTextures,
        extraGeometry,
        extraMaterials,
        renderControllers,
      }),
    );
  }

  const outputs = [
    atlasPath + ".png",
    fitFilePath("models/entity/geyser_custom/", name, ".geo.json"),
    fitFilePath("animations/geyser_custom/", name, ".animation.json"),
    ...[...attachableIds].map(attachablePath),
  ];
  if (atlasDownscale !== undefined) {
    const { factor, originalWidth, originalHeight } = atlasDownscale.downscaled!;
    outputs.push(
      `atlas downscaled ×${factor.toFixed(3)} (${originalWidth}x${originalHeight} → ${atlasDownscale.image.width}x${atlasDownscale.image.height}) to fit Bedrock's 4096px limit`,
    );
  }
  if (isAnimated) {
    const animated = parts.filter((p) => p.framePaths.length > 1);
    const notes = animated.map((p) => {
      const cut = p.framePaths.length < p.fullSlots ? ` (subsampled from ${p.fullSlots} source frames)` : "";
      return `animated: ${p.framePaths.length} frames @ ${p.fps.toFixed(1)} fps via render controller${cut}`;
    });
    const worst = animated.find((p) => p.framePaths.length < p.fullSlots);
    if (worst !== undefined) {
      ctx.report.approximated(
        "items-3d",
        modelId,
        `animation subsampled to ${worst.framePaths.length} of ${worst.fullSlots} source frames`,
        [...outputs, ...notes],
      );
    } else {
      ctx.report.converted("items-3d", modelId, [...outputs, ...notes]);
    }
  } else if (usedUvRotation || atlasDownscale !== undefined) {
    const reason =
      atlasDownscale !== undefined
        ? "atlas textures downscaled to fit Bedrock's 4096px limit — model renders at reduced texture resolution"
        : "face UV rotation used — requires Bedrock 1.21+ client";
    ctx.report.approximated("items-3d", modelId, reason, outputs);
  } else {
    ctx.report.converted("items-3d", modelId, outputs);
  }
}

/**
 * Look up the plugin furniture transform for a group by matching its config
 * key / item-model id / model name against `furnitureTransforms` — mirrors the
 * furniture-key matching in itemsStage's buildDefinition. Undefined when the
 * group isn't furniture or the plugin config carried no transform hint.
 */
function furnitureTransformForGroup(
  ctx: ConversionContext,
  group: PendingGeometry[],
): FurnitureTransform | undefined {
  const transforms = ctx.options.furnitureTransforms;
  for (const { variant } of group) {
    const keys: string[] = [];
    const baseItem = variant.baseItem ?? groupBaseItem(ctx, group);
    const cmd = cmdOf(variant);
    if (baseItem !== undefined && cmd !== undefined) {
      const k = ctx.options.cmdItemKeys[`${baseItem}|${cmd}`];
      if (k !== undefined) keys.push(k);
    }
    if (variant.source.kind === "modern") {
      keys.push(parseResourceLocation(variant.source.itemModelId).path.toLowerCase());
    }
    keys.push(parseResourceLocation(variant.model).path.split("/").pop()!.toLowerCase());
    for (const k of keys) {
      if (transforms[k] !== undefined) return transforms[k];
    }
  }
  return undefined;
}

/**
 * GeyserDisplayEntity y-offset (blocks) that seats a NONE-transform furniture
 * piece: negate the model's vertical centre. Java units are 1/16 block; a model
 * centred at y=8 gives 0, taller pieces get pulled down proportionally so they
 * don't hang at the stand-in's item anchor.
 */
function furnitureSeatOffset(elements: JavaElement[]): number {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const el of elements) {
    minY = Math.min(minY, el.from[1], el.to[1]);
    maxY = Math.max(maxY, el.from[1], el.to[1]);
  }
  if (!Number.isFinite(minY) || !Number.isFinite(maxY)) return 0;
  return -((minY + maxY) / 2 / 16);
}

/**
 * Resolve the vanilla host item for a geometry group (pack-declared, then
 * config base-item hints, then model parent chain) — mirrors resolveBaseItem's
 * lookup without its reporting side effects. Used to detect crossbows for the
 * facing flip.
 */
function groupBaseItem(ctx: ConversionContext, group: PendingGeometry[]): string | undefined {
  for (const { variant } of group) {
    if (variant.baseItem !== undefined) return variant.baseItem;
    const keys: string[] = [];
    if (variant.source.kind === "modern") {
      keys.push(parseResourceLocation(variant.source.itemModelId).path.toLowerCase());
    }
    keys.push(parseResourceLocation(variant.model).path.split("/").pop()!.toLowerCase());
    for (const k of keys) {
      const hinted = ctx.options.baseItemHints[k];
      if (hinted !== undefined) return hinted;
    }
    const inferred = inferHostItemFromModel(ctx.java, variant.model, ctx.inferredHostItems);
    if (inferred !== undefined) return inferred;
  }
  return undefined;
}

/** custom_model_data value of a variant (legacy field or modern range_dispatch predicate). */
function cmdOf(variant: PendingGeometry["variant"]): number | undefined {
  if (variant.source.kind === "legacy") return variant.source.customModelData;
  const p = variant.predicates.find(
    (p) => p.type === "range_dispatch" && p.property === "custom_model_data",
  );
  return p !== undefined && "threshold" in p ? p.threshold : undefined;
}

async function pickIcon(
  ctx: ConversionContext,
  modelId: string,
  name: string,
  resolved: ResolvedModel,
  images: Map<string, RgbaImage>,
  enqueue: (job: EncodeJob) => Promise<void>,
  spritesJson: Record<string, string>,
): Promise<string> {
  // Allocate the item_texture key from the same "icon" registry the 2D item
  // stage uses: the old `${name}_icon` key could equal a 2D icon's key (a model
  // id like "foo_icon") and the 3D model then silently reused the 2D icon
  // (R2-17). The seed keeps the historical `<name>_icon` spelling so existing
  // packs keep their texture names; the shared registry disambiguates clashes.
  const iconKey = uniqueGeneratedName(ctx.generatedNames, "icon", `${name}_icon`, 0);
  if (ctx.itemTextures.has(iconKey)) return iconKey;
  const path = `textures/geyser_custom/icons/${name}`;

  // Optional pack-provided icon overrides: sprites.json at pack root mapping
  // model id → texture resource location (same convention as java2bedrock).
  // Own-property lookup: a model id like "constructor" must not resolve to
  // Object.prototype's constructor and be read as a texture path (R-09).
  const override = own(spritesJson, modelId);
  let image: RgbaImage | undefined;
  if (override !== undefined) {
    const texPath = ctx.java.assetPath("textures", override, ".png");
    image = decodeCached(ctx.java.read.bind(ctx.java), texPath, ctx.textureCache);
  }

  if (image === undefined) {
    // Render the model itself to an isometric icon.
    image = renderModelIcon(
      resolved.elements ?? [],
      (element, faceName) => {
        const face = element.faces?.[faceName];
        if (face === undefined) return undefined;
        const id = resolveTextureRef(resolved.textures, face.texture);
        const tex = id !== undefined ? images.get(id) : undefined;
        if (tex === undefined) return undefined;
        return { image: tex, uv: face.uv ?? defaultUv(faceName, element.from, element.to) };
      },
      resolved.display["gui"],
      64,
    );
  }

  alphaBleed(image);
  await enqueue({ path: path + ".png", image });
  ctx.itemTextures.set(iconKey, { textures: path });
  return iconKey;
}
