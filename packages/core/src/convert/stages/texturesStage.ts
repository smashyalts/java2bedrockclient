import type { ConversionContext, PipelineStage } from "../context.js";
import { remapVanillaTexture } from "../../data/vanillaTextureMap.js";
import { sanitizePng } from "../../image/png.js";

/**
 * Real vanilla texture categories. Anything else directly under
 * assets/minecraft/textures/ is a pack dumping CUSTOM content into the minecraft
 * namespace (armour sets, glyph sheets, emotes) — those are owned by the item /
 * armour / font stages, not a "skipped vanilla" category.
 */
const VANILLA_TEXTURE_CATEGORIES = new Set([
  "block", "item", "entity", "environment", "colormap", "misc", "models", "map",
  "gui", "particle", "painting", "font", "mob_effect", "trims", "effect",
]);
/** Vanilla categories a dedicated stage converts from source — no skip report needed. */
const HANDLED_BY_STAGE = new Set(["painting", "font"]);

/**
 * Copies vanilla-namespace textures into their Bedrock locations using the
 * remap table. Custom-namespace textures are NOT copied here — the item,
 * geometry, armor, blocks, and font stages re-encode whatever they reference
 * into textures/geyser_custom/. The only exception is animated custom block
 * textures, which the flipbooks stage copies on demand for its flipbook entry.
 * This avoids copying ~1000+ textures that the optimizer would later sweep.
 */
export const texturesStage: PipelineStage = {
  name: "textures",
  run(ctx: ConversionContext): void {
    const paths = ctx.java.list({ prefix: "assets/", suffix: ".png" });
    let done = 0;
    for (const path of paths) {
      done++;
      if (done % 100 === 0) ctx.progress("textures", done, paths.length);

      if (path.startsWith("assets/minecraft/textures/")) {
        const remap = remapVanillaTexture(path);
        if (remap === undefined) {
          const category = path.slice("assets/minecraft/textures/".length).split("/")[0] ?? "";
          if (!VANILLA_TEXTURE_CATEGORIES.has(category)) {
            // Custom content dumped under the minecraft namespace (armour sets,
            // glyph sheets). The item/armour/font stages re-encode whatever they
            // reference into textures/geyser_custom/, so a verbatim copy here is
            // dead weight the optimizer would sweep anyway — skip it.
            continue;
          }
          // A real vanilla category we don't remap here: painting/font are
          // converted from source by their own stage (silent); the rest have no
          // Bedrock equivalent yet.
          if (!HANDLED_BY_STAGE.has(category)) {
            ctx.report.skipped("textures", path, `vanilla ${category} textures have no Bedrock equivalent yet`);
          }
          continue;
        }
        const data = readTexture(ctx, path);
        if (data === undefined) continue;
        ctx.bedrock.write(remap.outputPath, data);
        if (remap.exact) {
          ctx.report.converted("textures", path, [remap.outputPath]);
        } else {
          ctx.report.approximated(
            "textures",
            path,
            "no explicit rename rule — copied with same filename (correct for most modern textures)",
            [remap.outputPath],
          );
        }
        // mcmeta files are read directly from ctx.java by the flipbook stage,
        // so no need to copy them here.
        continue;
      }

      // Custom-namespace textures: NOT copied here. The consuming stages
      // (items, geometry, armor, blocks, fonts) decode from ctx.java and
      // re-encode into textures/geyser_custom/. The flipbooks stage copies
      // animated custom block textures on demand. Copying them all cost a
      // second resident copy of every texture in the pack (~1200 on a big
      // ItemsAdder pack) that the optimizer then swept back out.
    }
    ctx.progress("textures", paths.length, paths.length);

    // Unsupported shader / OptiFine / CTM assets used to be ignored silently
    // while the README claimed they were reported (R3 LG-04). Aggregate one
    // skipped entry per root so the report stays readable.
    const roots = new Map<string, number>();
    for (const path of ctx.java.list({ prefix: "assets/" })) {
      let root: string | undefined;
      if (/\/shaders\//.test(path)) root = "shaders";
      else if (/\/optifine\//.test(path)) root = "optifine";
      else if (/\/mcpatcher\//.test(path)) root = "mcpatcher";
      else if (path.toLowerCase().endsWith(".properties")) root = "optifine/ctm (.properties)";
      if (root !== undefined) roots.set(root, (roots.get(root) ?? 0) + 1);
    }
    for (const [root, count] of roots) {
      ctx.report.skipped(
        "textures",
        root,
        `${count} Java shader/OptiFine/CTM asset(s) have no Bedrock resource-pack equivalent`,
      );
    }
  },
};

/**
 * Read a source texture, repairing it first when the pack ships PNGs with an
 * invalid zlib checksum (ItemsAdder's exported packs do — Minecraft's loader
 * ignores the checksum, stricter decoders don't).
 */
function readTexture(ctx: ConversionContext, path: string): Uint8Array | undefined {
  const data = ctx.java.read(path);
  return data === undefined ? undefined : sanitizePng(data);
}
