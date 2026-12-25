import { DOS_TIME_MIN, writeZip } from "../io/zip.js";
import { VirtualFs } from "../io/vfs.js";
import { parseOraxenConfigZips } from "../java/oraxen.js";
import { resolveLimits } from "../policy.js";
import { TextureCache } from "../image/textureCache.js";
import { safeReportText } from "../io/pathSafe.js";
import { JavaPack } from "../java/javaPack.js";
import { mergeJavaPacks } from "../java/mergePacks.js";
import { ConversionReport } from "../report/report.js";
import { Timings, beginTimings, finishTimings } from "../report/timings.js";
import {
  DEFAULT_OPTIONS,
  type ConversionContext,
  type ConvertOptions,
  type PipelineStage,
  type ProgressCallback,
} from "./context.js";
import { texturesStage } from "./stages/texturesStage.js";
import { entityCompositesStage } from "./stages/entityCompositesStage.js";
import { itemsStage } from "./stages/itemsStage.js";
import { bowPullStage } from "./stages/bowPullStage.js";
import { geometryStage } from "./stages/geometryStage.js";
import { armorStage } from "./stages/armorStage.js";
import { flipbooksStage } from "./stages/flipbooksStage.js";
import { soundsStage } from "./stages/soundsStage.js";
import { langStage } from "./stages/langStage.js";
import { fontsStage } from "./stages/fontsStage.js";
import { menusStage } from "./stages/menusStage.js";
import { paintingsStage } from "./stages/paintingsStage.js";
import { blocksStage } from "./stages/blocksStage.js";
import { packagingStage } from "./stages/packagingStage.js";
import { optimizeStage } from "./stages/optimizeStage.js";
import { compactStage } from "./stages/compactStage.js";
import { buildModelEngineInput } from "../modelengine/modelEngineInput.js";
import { equippableRecord, nullProtoRecord, numberRecord, stringRecord } from "../util/own.js";
import { buildDisplayEntityYaml, buildDisplayEntityConfig } from "../bedrock/displayEntity.js";

export interface ConvertResult {
  /** Bedrock resource pack (.mcpack = zip). */
  mcpack: Uint8Array;
  /** geyser_mappings.json contents (undefined when no custom items were found). */
  geyserMappings: string | undefined;
  /** geyser_blocks.json contents, format_version 1 (undefined when no custom blocks). */
  geyserBlockMappings: string | undefined;
  /**
   * GeyserDisplayEntity extension mappings YAML (undefined when no furniture
   * items were found). Goes in extensions/geyserdisplayentity/Mappings/.
   */
  displayEntityMappings: string | undefined;
  /**
   * Recommended GeyserDisplayEntity `config.yml`, emitted only when furniture
   * maps onto a base item the extension hides by default (e.g.
   * leather_horse_armor). Goes in extensions/geyserdisplayentity/config.yml —
   * without it, furniture on those items shows for a frame then vanishes.
   */
  displayEntityConfig: string | undefined;
  /**
   * GeyserModelEngine `input/` bundle (zip) — the per-model folders (Bedrock
   * geometry + animations + textures + config.json) built from any `.bbmodel`
   * ModelEngine/MythicMobs blueprints in the upload. Undefined when none found.
   * Unzip into `extensions/geysermodelengineextension/input/` and reload Geyser.
   */
  modelEngineInput: Uint8Array | undefined;
  /** Number of items discovered in attached plugin config zips (for the UI). */
  hintCount?: number;
  report: ReturnType<ConversionReport["toJSON"]>;
  /** Per-stage and hot-op timing breakdown for performance analysis. */
  timings: ReturnType<Timings["toJSON"]>;
}

/**
 * Cap on individually-listed merge conflicts. A pack pair overriding the same
 * base can collide on thousands of paths; the tail is summarised as a count so
 * the report stays readable.
 */
const MAX_REPORTED_CONFLICTS = 40;

/** Same idea for keys two packs both defined inside one merged file. */
const MAX_REPORTED_SHADOWED_KEYS = 12;

/** Stages run in order; later milestones insert stages between textures and packaging. */
const STAGES: PipelineStage[] = [
  texturesStage,
  entityCompositesStage,
  itemsStage,
  bowPullStage,
  geometryStage,
  armorStage,
  blocksStage,
  flipbooksStage,
  soundsStage,
  langStage,
  fontsStage,
  menusStage,
  paintingsStage,
  packagingStage,
  optimizeStage,
  compactStage,
];

/**
 * Build time in Unix seconds, clamped so the manifest version and the zip
 * mtimes describe the same moment: DOS dates start in 1980, and the manifest
 * version holds 32 bits of seconds, which run out on 2106-02-07.
 */
function clampBuildTime(buildTime: number | undefined): number {
  const seconds = Math.floor(buildTime ?? Date.now() / 1000);
  if (Number.isNaN(seconds)) throw new RangeError(`buildTime must be a number of seconds, got ${buildTime}`);
  return Math.min(Math.max(seconds, DOS_TIME_MIN), 0xffffffff);
}

/**
 * Convert one Java pack, or merge several into one Bedrock pack.
 *
 * Servers commonly run a stack of resource packs, but a Bedrock client can only
 * be sent a single one — so passing an array merges them first (see
 * {@link mergeJavaPacks}) and converts the combined tree. Priority is list
 * order, first wins.
 */
export async function convertPack(
  zipBytes: Uint8Array | Uint8Array[],
  options?: Partial<ConvertOptions>,
  progress?: ProgressCallback,
): Promise<ConvertResult> {
  const packs = Array.isArray(zipBytes) ? zipBytes : [zipBytes];
  const packNames = options?.packNames ?? [];
  const merge = mergeJavaPacks(
    packs.map((bytes, i) => ({ name: packNames[i] ?? `pack ${i + 1}`, bytes })),
  );
  const inputVfs = merge.vfs;
  const unreadable = merge.unreadable.map((u) => ({ name: u.name, reason: u.reason }));
  // Every upload failed to open, or they opened empty. Merging turned what used
  // to be a thrown error into a silently "successful" empty pack, so fail loudly
  // here instead of handing the user a downloadable pack with nothing in it.
  if (inputVfs.size === 0) {
    const why =
      merge.failedPacks.length > 0
        ? `could not read ${merge.failedPacks.join(", ")} — not a zip/mcpack archive, or corrupt`
        : "the upload contained no files";
    throw new Error(`Nothing to convert: ${why}`);
  }
  const java = JavaPack.open(inputVfs);
  // An upload with neither an assets tree nor a pack.mcmeta is not a resource
  // pack — a config zip, or a parent directory picked by mistake. It converts
  // to nothing, and returning an empty pack for it looks like success and sends
  // the user off to install it, so name the likely mistake instead. A pack that
  // declares itself and happens to be empty is still a pack, and passes.
  if (java.namespaces().length === 0 && inputVfs.list({ suffix: "pack.mcmeta" }).length === 0) {
    const names = packNames.filter((n) => n !== "").join(", ");
    throw new Error(
      `Nothing to convert: ${names !== "" ? `${names} has` : "the upload has"} no assets folder and no pack.mcmeta. ` +
        `Upload the resource pack itself — the zip or folder that contains assets/ — not a plugin config or a parent directory.`,
    );
  }

  // Plugin config zips are parsed ONCE here, not by each caller: the pipeline
  // needs the hints AND the parsed VFSs (ModelEngine blueprints live in the
  // same zips). Callers may still pass pre-parsed hint tables; those win.
  const configZips = options?.pluginConfigZips ?? [];
  let parsedConfig: ReturnType<typeof parseOraxenConfigZips> | undefined;
  if (configZips.length > 0) {
    try {
      parsedConfig = parseOraxenConfigZips(configZips);
    } catch (err) {
      throw new Error(
        `A plugin config / datapack zip could not be read (${err instanceof Error ? err.message : String(err)}). ` +
          `Remove it and convert again — the resource pack itself is unaffected.`,
      );
    }
  }
  const opts: ConvertOptions = {
    packName: options?.packName ?? "Converted Pack",
    packNames: options?.packNames ?? DEFAULT_OPTIONS.packNames,
    attachableMaterial: options?.attachableMaterial ?? DEFAULT_OPTIONS.attachableMaterial,
    animate2dHeldItems: options?.animate2dHeldItems ?? DEFAULT_OPTIONS.animate2dHeldItems,
    namespaces: options?.namespaces ?? DEFAULT_OPTIONS.namespaces,
    modernBaseItem: options?.modernBaseItem ?? DEFAULT_OPTIONS.modernBaseItem,
    // Hint tables are keyed by pack/plugin names. Rebuild them as
    // null-prototype records with type-checked values: a model or config key
    // such as "constructor" or "__proto__" must read back undefined, not an
    // Object.prototype function (R-09).
    baseItemHints: stringRecord(options?.baseItemHints ?? parsedConfig?.baseItems ?? DEFAULT_OPTIONS.baseItemHints),
    displayNameHints: stringRecord(options?.displayNameHints ?? parsedConfig?.displayNames ?? DEFAULT_OPTIONS.displayNameHints),
    equippableHints: equippableRecord(options?.equippableHints ?? parsedConfig?.equippables ?? DEFAULT_OPTIONS.equippableHints),
    cmdItemKeys: stringRecord(options?.cmdItemKeys ?? parsedConfig?.cmdKeys ?? DEFAULT_OPTIONS.cmdItemKeys),
    colorHints: numberRecord(options?.colorHints ?? parsedConfig?.colors ?? DEFAULT_OPTIONS.colorHints),
    backpackItems: options?.backpackItems ?? parsedConfig?.backpacks ?? DEFAULT_OPTIONS.backpackItems,
    furnitureItems: options?.furnitureItems ?? parsedConfig?.furniture ?? DEFAULT_OPTIONS.furnitureItems,
    furnitureTransforms: nullProtoRecord(
      options?.furnitureTransforms ?? parsedConfig?.furnitureTransforms ?? DEFAULT_OPTIONS.furnitureTransforms,
    ),
    configZipProvided: options?.configZipProvided ?? parsedConfig !== undefined,
    maxAnimationFrames: options?.maxAnimationFrames ?? DEFAULT_OPTIONS.maxAnimationFrames,
    splitAnimatedTextures: options?.splitAnimatedTextures ?? DEFAULT_OPTIONS.splitAnimatedTextures,
    animationSheets: options?.animationSheets ?? DEFAULT_OPTIONS.animationSheets,
    rootTextures: options?.rootTextures ?? DEFAULT_OPTIONS.rootTextures,
    dropEnglishDuplicates: options?.dropEnglishDuplicates ?? DEFAULT_OPTIONS.dropEnglishDuplicates,
    menuBackgrounds: options?.menuBackgrounds ?? DEFAULT_OPTIONS.menuBackgrounds,
    optimizePack: options?.optimizePack ?? DEFAULT_OPTIONS.optimizePack,
    compactLayout: options?.compactLayout ?? DEFAULT_OPTIONS.compactLayout,
    maxCompression: options?.maxCompression ?? DEFAULT_OPTIONS.maxCompression,
    recompressor: options?.recompressor,
    pngEncoder: options?.pngEncoder,
    buildTime: clampBuildTime(options?.buildTime),
    zipDeflater: options?.zipDeflater,
    limits: options?.limits,
  };
  const limits = resolveLimits(options?.limits);

  const timings = new Timings();
  const ctx: ConversionContext = {
    java,
    bedrock: new VirtualFs(opts.optimizePack),
    limits,
    options: opts,
    report: new ConversionReport(),
    timings,
    progress: progress ?? (() => {}),
    itemTextures: new Map(),
    terrainTextures: new Map(),
    blockTextureKeys: new Map(),
    geyserMappings: {
      format_version: 2,
      items: Object.create(null) as ConversionContext["geyserMappings"]["items"],
    },
    geyserBlocks: {},
    pendingGeometry: [],
    bowPullGroups: [],
    fallbackBaseItemHits: 0,
    configZipProvided: false,
    definitionTextures: new Map(),
    usedBedrockIdentifiers: new Set(),
    textureCache: new TextureCache(limits.textureCachePixels),
    geometryHandledTextures: new Set(),
    displayEntityMappings: [],
    inferredHostItems: new Map(),
    definitionHostItems: new Map(),
    resolvedModels: new Map(),
    generatedNames: new Map(),
  };
  ctx.configZipProvided = opts.configZipProvided === true;

  for (const entry of unreadable) {
    ctx.report.error("ingest", entry.name, `could not extract from zip: ${entry.reason}`);
  }
  if (configZips.length > 16) {
    ctx.report.approximated(
      "ingest",
      `${configZips.length} plugin config zips`,
      `only the first 16 config zips are parsed — ${configZips.length - 16} archive(s) ignored`,
    );
  }

  // Merge accounting. Only reported when several packs were combined — a single
  // pack has nothing to collide with and nothing to say.
  if (merge.packs.length > 1) {
    ctx.report.converted(
      "merge",
      `${merge.packs.length} resource packs merged`,
      merge.packs.map((p, i) => `${i + 1}. ${p.name} — ${p.files} file(s)`),
    );
    for (const file of merge.mergedFiles) {
      if (file.shadowedKeys.length === 0) {
        ctx.report.converted("merge", file.path, [
          `combined from ${file.sources} packs — entries from every pack kept`,
        ]);
        continue;
      }
      // The union kept every key, but a key two packs both defined can only
      // hold one value. Name them: this is how a wrong item name or a silent
      // sound in game gets explained.
      const names = file.shadowedKeys.slice(0, MAX_REPORTED_SHADOWED_KEYS);
      ctx.report.approximated(
        "merge",
        file.path,
        `combined from ${file.sources} packs, but ${file.shadowedKeys.length} key(s) were ` +
          `defined by more than one pack and kept the first pack's value: ` +
          `${names.join(", ")}${file.shadowedKeys.length > names.length ? ", …" : ""}. ` +
          `Reorder the uploads to change which one wins.`,
      );
    }
    // Same path in more than one pack: only one copy can ship. Say so, because
    // in game this looks like a texture that simply failed to apply.
    const shown = merge.conflicts.slice(0, MAX_REPORTED_CONFLICTS);
    for (const conflict of shown) {
      ctx.report.approximated(
        "merge",
        conflict.path,
        `defined by ${conflict.overridden.length + 1} packs — kept "${conflict.kept}", ` +
          `overrode ${conflict.overridden.map((n) => `"${n}"`).join(", ")}. ` +
          `Reorder the uploads to change which one wins.`,
      );
    }
    if (merge.conflicts.length > shown.length) {
      ctx.report.approximated(
        "merge",
        `${merge.conflicts.length - shown.length} more conflicting path(s)`,
        `listed the first ${MAX_REPORTED_CONFLICTS}; all resolved the same way (first pack wins)`,
      );
    }
  }

  // Overlays: say which version's content was used, so a texture that differs
  // from what an older Java client shows is explained, not a mystery.
  for (const o of merge.overlays) {
    const where = merge.packs.length > 1 ? `${o.pack}: ` : "";
    for (const applied of o.applied) {
      ctx.report.converted("overlays", `${where}${applied.directory}`, [
        `${applied.files} asset file(s) applied over the base pack (Java pack format ${o.target})`,
      ]);
      for (const note of applied.notes ?? []) {
        ctx.report.approximated("overlays", `${where}${applied.directory}`, note);
      }
    }
    if (o.skipped.length > 0) {
      ctx.report.converted("overlays", `${where}${o.skipped.length} overlay(s) for other versions`, [
        `not applied — the pack's newest target is format ${o.target ?? "unknown"}: ${o.skipped.join(", ")}`,
      ]);
    }
  }

  const now = (): number =>
    typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now();
  beginTimings(timings);
  try {
    for (const stage of STAGES) {
      ctx.progress(stage.name, 0, 1);
      const start = now();
      try {
        await stage.run(ctx);
      } catch (err) {
        ctx.report.error(stage.name, "(stage)", err instanceof Error ? err.message : String(err));
      }
      timings.stage(stage.name, now() - start);
      ctx.progress(stage.name, 1, 1);
    }
  } finally {
    finishTimings(timings);
  }

  // Anything still pending after all stages ran was not consumed by the
  // geometry stage — this should never happen (the stage drains the queue),
  // so flag it as an internal error rather than a missing feature.
  for (const pending of ctx.pendingGeometry) {
    ctx.report.skipped(
      "items-3d",
      `${pending.variant.origin} → ${pending.variant.model}`,
      "internal error: 3D variant not consumed by the geometry stage",
    );
  }

  if (ctx.displayEntityMappings.length > 0) {
    ctx.report.converted(
      "furniture",
      `${ctx.displayEntityMappings.length} furniture item(s) from plugin configs`,
      ["geyser_displayentity_mappings.yml — install the GeyserDisplayEntity extension to show furniture on Bedrock"],
    );
  }

  // Config-zip nudge: warn when many modern items fell back to a generic base
  // item and no plugin config zip was provided to resolve real host items.
  if (ctx.fallbackBaseItemHits >= 2 && !ctx.configZipProvided) {
    ctx.report.approximated(
      "config-nudge",
      `${ctx.fallbackBaseItemHits} modern item-model assets`,
      `${ctx.fallbackBaseItemHits} modern item-model assets were mapped under ${ctx.options.modernBaseItem} because their host item isn't declared in the pack. Upload your Oraxen/Nexo/ItemsAdder/CraftEngine config zip (under Plugin config zips above) to get real base items and display names.`,
    );
  }

  // ModelEngine / MythicMobs: convert any .bbmodel blueprints in the upload to
  // the GeyserModelEngine input bundle. Scan the main pack AND any plugin config
  // zips (blueprints often ship in the ModelEngine plugin folder, not the RP).
  const meSources = [inputVfs];
  // Reuse the config-zip VFSs parsed once at the top of convertPack instead of
  // inflating every zip a second time (R2-26). A pre-parsed caller that also
  // supplied raw pluginConfigZips without hints still gets its blueprints read
  // only if the parse above ran; with hints-only callers there is nothing extra
  // to scan.
  if (parsedConfig?.sources !== undefined) {
    for (const vfs of parsedConfig.sources) meSources.push(vfs);
  }
  let meResult;
  try {
    meResult = buildModelEngineInput(meSources);
  } catch (err) {
    // buildModelEngineInput isolates per-model failures; a throw here is an
    // internal/limit condition and must not discard the finished conversion.
    meResult = { files: new Map(), models: [], failed: [{ source: ".bbmodel scan", reason: err instanceof Error ? err.message : String(err) }], approximations: [] };
  }
  let modelEngineInput: Uint8Array | undefined;
  if (meResult.models.length > 0) {
    try {
      const meVfs = new VirtualFs();
      for (const [path, bytes] of meResult.files) meVfs.write(path, bytes);
      modelEngineInput = writeZip(meVfs, {
        mtime: opts.buildTime,
        maxCompression: opts.maxCompression,
        deflateRaw: opts.zipDeflater,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      meResult.failed.push({ source: "modelengine_input.zip", reason: safeReportText(reason, 300) });
      ctx.report.skipped("modelengine", "modelengine_input.zip", safeReportText(`not emitted: ${reason}`, 300));
    }
  }
  if (modelEngineInput !== undefined) {
    ctx.report.converted(
      "modelengine",
      `${meResult.models.length} ModelEngine model(s) from .bbmodel blueprints`,
      [
        "modelengine_input.zip — unzip into extensions/geysermodelengineextension/input/ (needs the GeyserModelEngine extension + plugin)",
        ...meResult.models.map((m) => `${m.id}: ${m.textures} texture(s), ${m.animations} animation(s)`),
      ],
    );
  }
  for (const f of meResult.failed) ctx.report.skipped("modelengine", safeReportText(f.source, 200), safeReportText(f.reason, 300));
  for (const a of meResult.approximations) {
    for (const note of a.notes) ctx.report.approximated("modelengine", safeReportText(a.source, 200), safeReportText(note, 300));
  }

  const hasMappings = Object.keys(ctx.geyserMappings.items).length > 0;
  const hasBlocks = Object.keys(ctx.geyserBlocks).length > 0;
  const zipStart = now();
  const mcpack = writeZip(ctx.bedrock, {
    mtime: opts.buildTime,
    maxCompression: opts.maxCompression,
    deflateRaw: opts.zipDeflater,
  });
  timings.stage("zip.write", now() - zipStart);
  return {
    mcpack,
    geyserMappings: hasMappings ? JSON.stringify(ctx.geyserMappings, null, 2) : undefined,
    geyserBlockMappings: hasBlocks
      ? JSON.stringify({ format_version: 1, blocks: ctx.geyserBlocks }, null, 2)
      : undefined,
    displayEntityMappings:
      ctx.displayEntityMappings.length > 0
        ? buildDisplayEntityYaml(ctx.displayEntityMappings)
        : undefined,
    displayEntityConfig:
      ctx.displayEntityMappings.length > 0
        ? buildDisplayEntityConfig(new Set(ctx.displayEntityMappings.map((e) => e.type)))
        : undefined,
    modelEngineInput,
    ...(parsedConfig !== undefined ? { hintCount: parsedConfig.items } : {}),
    report: ctx.report.toJSON(),
    timings: timings.toJSON(),
  };
}
