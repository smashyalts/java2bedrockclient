import type { ConversionContext, PipelineStage } from "../context.js";
import { buildManifest } from "../../bedrock/manifest.js";

/** Flatten a Java JSON text component into plain text (best effort). */
function flattenDescription(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value.map(flattenDescription).filter((s): s is string => s !== undefined);
    return parts.length > 0 ? parts.join("") : undefined;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    let text = typeof obj["text"] === "string" ? obj["text"] : "";
    if (Array.isArray(obj["extra"])) {
      const extra = flattenDescription(obj["extra"]);
      if (extra !== undefined) text += extra;
    }
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

/** Emits manifest.json, pack_icon.png, and flushes accumulated registries. */
export const packagingStage: PipelineStage = {
  name: "packaging",
  run(ctx: ConversionContext): void {
    const rawDescription = ctx.java.mcmeta?.pack?.description;
    const flattened = flattenDescription(rawDescription);
    if (rawDescription !== undefined && typeof rawDescription !== "string") {
      ctx.report.approximated(
        "packaging",
        "pack.mcmeta description",
        flattened !== undefined
          ? "JSON text-component description flattened to plain text"
          : "description is not representable as Bedrock manifest text — default used",
      );
    }
    const description = flattened ?? `Converted from Java Edition by GeyserConverter`;

    ctx.bedrock.writeJson(
      "manifest.json",
      buildManifest({ name: ctx.options.packName, description, buildTime: ctx.options.buildTime }),
      !ctx.options.optimizePack,
    );

    const packPng = ctx.java.read("pack.png");
    if (packPng !== undefined) {
      ctx.bedrock.write("pack_icon.png", packPng);
      ctx.report.converted("packaging", "pack.png", ["pack_icon.png"]);
    }

    if (ctx.itemTextures.size > 0) {
      ctx.bedrock.writeJson("textures/item_texture.json", {
        resource_pack_name: ctx.options.packName,
        texture_name: "atlas.items",
        texture_data: Object.fromEntries(ctx.itemTextures),
      }, !ctx.options.optimizePack);
    }

    if (ctx.terrainTextures.size > 0) {
      ctx.bedrock.writeJson("textures/terrain_texture.json", {
        resource_pack_name: ctx.options.packName,
        texture_name: "atlas.terrain",
        padding: 8,
        num_mip_levels: 4,
        texture_data: Object.fromEntries(ctx.terrainTextures),
      }, !ctx.options.optimizePack);
    }
  },
};
