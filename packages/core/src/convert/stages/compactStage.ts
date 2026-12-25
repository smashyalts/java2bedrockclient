import type { ConversionContext, PipelineStage } from "../context.js";
import { compactLayout } from "../../bedrock/compactLayout.js";

/** Runs last: renames and merges files, so no later stage may look a path up. */
export const compactStage: PipelineStage = {
  name: "compact",
  run(ctx: ConversionContext): void {
    if (!ctx.options.optimizePack || !ctx.options.compactLayout) return;
    const stats = compactLayout(ctx.bedrock, {
      packName: ctx.options.packName,
      rootTextures: ctx.options.rootTextures,
      externalText: JSON.stringify([ctx.geyserMappings, ctx.geyserBlocks, ctx.displayEntityMappings]),
    });
    if (stats.filesAfter === stats.filesBefore && stats.texturesRenamed === 0) return;
    ctx.report.converted("compact", "compact pack layout", [
      `${stats.filesBefore} → ${stats.filesAfter} files, ${stats.texturesRenamed} texture(s) given short names, ` +
        `${stats.duplicatesMerged} duplicate geometry/animation definition(s) merged. ` +
        `Other report lines name files as they were before this step; turn compact layout off to keep those names`,
    ]);
  },
};
