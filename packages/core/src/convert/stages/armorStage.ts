import type { ConversionContext, GeyserItemDefinition, PipelineStage } from "../context.js";
import { ARMOR_SLOTS, buildArmorAttachable, buildElytraAttachable, type ArmorPiece } from "../../bedrock/armor.js";
import { parseResourceLocation } from "../../java/javaPack.js";
import { safeName } from "../../naming/packNaming.js";
import { alphaBleed, cloneImage, decodeCached, encodePng, firstFrame } from "../../image/png.js";
import { fitFilePath } from "../../util/packPath.js";
import { uniqueGeneratedName } from "../../util/generatedName.js";

/**
 * Path budget for an armor set name (see {@link fitPathName}): the layer
 * textures are referenced by path from the attachable, so they set the limit.
 * The attachable files themselves are found by the identifier inside them and
 * get {@link fitFilePath}.
 */
const ARMOR_TEXTURE_RESERVED = "textures/geyser_custom/armor/_layer1.png".length;

interface EquipmentAsset {
  dyeable?: unknown;
  layers?: {
    humanoid?: { texture: string }[];
    humanoid_leggings?: { texture: string }[];
    wings?: { texture: string }[];
    [kind: string]: unknown;
  };
}

/** One custom armor material discovered in the pack. */
interface ArmorSet {
  /** e.g. "custom:ruby". */
  id: string;
  name: string;
  /** Pack paths of the layer textures. */
  layer1?: string;
  layer2?: string;
  wings?: string;
  origin: string;
}

/**
 * Custom armor conversion. Detects armor materials from:
 *  - modern equipment assets (assets/&lt;ns&gt;/equipment/*.json, 1.21.2+)
 *  - legacy custom layer textures (assets/&lt;ns&gt;/textures/models/armor/&lt;name&gt;_layer_N.png)
 * and generates Bedrock armor attachables bound to the item mappings created by
 * the earlier stages (matched by name), adding equippable components.
 *
 * Runs after items/geometry stages so the Geyser mappings are populated.
 */
export const armorStage: PipelineStage = {
  name: "armor",
  run(ctx: ConversionContext): void {
    const sets = new Map<string, ArmorSet>();

    // Modern equipment assets.
    for (const ns of ctx.java.namespaces()) {
      const prefix = `assets/${ns}/equipment/`;
      for (const path of ctx.java.list({ prefix, suffix: ".json" })) {
        const name = path.slice(prefix.length, -".json".length);
        // Vanilla materials in the minecraft namespace are plain retextures —
        // the textures stage already remapped their layer textures.
        if (ns === "minecraft" && VANILLA_MATERIALS.has(name)) continue;
        const asset = ctx.java.readJson<EquipmentAsset>(path);
        if (asset?.layers === undefined) continue;
        // Multi-layer / extra equipment kinds were silently dropped (R3 LG-09).
        const droppedLayers = [
          ["humanoid", asset.layers.humanoid],
          ["humanoid_leggings", asset.layers.humanoid_leggings],
          ["wings", asset.layers.wings],
        ].reduce((n, [, list]) => n + (Array.isArray(list) ? Math.max(0, list.length - 1) : 0), 0);
        const otherKinds = Object.keys(asset.layers).filter(
          (k) => k !== "humanoid" && k !== "humanoid_leggings" && k !== "wings",
        );
        if (droppedLayers > 0 || otherKinds.length > 0 || asset.dyeable !== undefined) {
          const parts: string[] = [];
          if (droppedLayers > 0) parts.push(`${droppedLayers} extra layer texture(s) beyond the first per slot`);
          if (otherKinds.length > 0) parts.push(`unsupported equipment kind(s): ${otherKinds.join(", ")}`);
          if (asset.dyeable !== undefined) parts.push("dyeable color mask");
          ctx.report.approximated(
            "armor",
            path,
            `${parts.join("; ")} not converted (Bedrock armor layers are static single-texture per slot)`,
          );
        }
        const set: ArmorSet = {
          id: `${ns}:${name}`,
          name: uniqueGeneratedName(ctx.generatedNames, "armor", `${ns}_${name}`, ARMOR_TEXTURE_RESERVED),
          origin: path,
        };
        const tex = (id: string | undefined, kind: string): string | undefined => {
          if (id === undefined) return undefined;
          const loc = parseResourceLocation(id);
          return `assets/${loc.namespace}/textures/entity/equipment/${kind}/${loc.path}.png`;
        };
        set.layer1 = tex(asset.layers.humanoid?.[0]?.texture, "humanoid");
        set.layer2 = tex(asset.layers.humanoid_leggings?.[0]?.texture, "humanoid_leggings");
        set.wings = tex(asset.layers.wings?.[0]?.texture, "wings");
        sets.set(set.id, set);
      }
    }

    // Legacy custom layer textures (non-vanilla material names, any namespace).
    for (const ns of ctx.java.namespaces()) {
      const prefix = `assets/${ns}/textures/models/armor/`;
      for (const path of ctx.java.list({ prefix, suffix: ".png" })) {
        const match = path.slice(prefix.length).match(/^(.+?)_layer_(\d)\.png$/);
        if (!match) continue;
        const [, material, layer] = match;
        if (ns === "minecraft" && VANILLA_MATERIALS.has(material!)) continue;
        const id = `${ns}:${material}`;
        const set =
          sets.get(id) ??
          {
            id,
            name: uniqueGeneratedName(ctx.generatedNames, "armor", `${ns}_${material}`, ARMOR_TEXTURE_RESERVED),
            origin: path,
          };
        if (layer === "1") set.layer1 ??= path;
        else set.layer2 ??= path;
        sets.set(id, set);
      }
    }

    // Most specific material wins when one definition matches several sets
    // (a `ruby_gem_helmet` matching both `ruby` and `ruby_gem`): process sets
    // by descending material length and let the first set claim each
    // definition (R2-32).
    const specificity = (set: ArmorSet): number => {
      const loc = parseResourceLocation(set.id);
      return loc.path.length * 2 + (loc.namespace !== "minecraft" ? 1 : 0);
    };
    const orderedSets = [...sets.values()].sort((a, b) => specificity(b) - specificity(a));
    const claimedPieces = new Set<GeyserItemDefinition>();
    const claimedWings = new Set<GeyserItemDefinition>();
    let done = 0;
    for (const set of orderedSets) {
      done++;
      ctx.progress("armor", done, orderedSets.length);
      try {
        convertArmorSet(ctx, set, claimedPieces, claimedWings);
      } catch (err) {
        ctx.report.error("armor", set.origin, err instanceof Error ? err.message : String(err));
      }
    }
  },
};

const VANILLA_MATERIALS = new Set([
  "leather", "chainmail", "iron", "gold", "golden", "diamond", "netherite", "turtle", "elytra",
  "turtle_scute", "armadillo_scute", "wolf",
]);

const PIECES: ArmorPiece[] = ["helmet", "chestplate", "leggings", "boots"];

function convertArmorSet(
  ctx: ConversionContext,
  set: ArmorSet,
  claimedPieces: Set<GeyserItemDefinition>,
  claimedWings: Set<GeyserItemDefinition>,
): void {
  // Copy layer textures.
  const outputs: string[] = [];
  const texturePaths: Partial<Record<"layer1" | "layer2" | "wings", string>> = {};
  for (const key of ["layer1", "layer2", "wings"] as const) {
    const src = set[key];
    if (src === undefined) continue;
    const image = decodeCached(ctx.java.read.bind(ctx.java), src, ctx.textureCache);
    if (image === undefined) {
      ctx.report.approximated("armor", set.origin, `${key} texture ${src} missing from pack`);
      continue;
    }
    let img = image;
    if (img.height > img.width && ctx.java.has(src + ".mcmeta")) {
      img = firstFrame(img);
      ctx.report.approximated("armor", set.origin, `${key} texture is animated — cropped to its first frame (Bedrock armor layers are static)`);
    } else {
      img = cloneImage(img);
    }
    alphaBleed(img);
    const out = `textures/geyser_custom/armor/${set.name}_${key}`;
    ctx.bedrock.write(out + ".png", encodePng(img));
    texturePaths[key] = out;
    outputs.push(out + ".png");
  }

  // Find item mapping definitions that look like pieces of this set.
  const material = parseResourceLocation(set.id).path.toLowerCase();
  const namespace = parseResourceLocation(set.id).namespace.toLowerCase();

  for (const piece of PIECES) {
    const layerKey = piece === "leggings" ? "layer2" : "layer1";
    const texture = texturePaths[layerKey];
    if (texture === undefined) continue;
    const slot = ARMOR_SLOTS[piece];

    // 1. Deterministic: plugin-config equippable hints (asset_id + slot) —
    //    survives obfuscated/renamed packs.
    let matches = findDefinitions(ctx, claimedPieces, (name) => {
      const hint = ctx.options.equippableHints[name];
      return hint !== undefined && hint.asset === material && hint.slot === slot;
    });
    // 2. Heuristic: identifier name / model textures / set namespace tokens.
    if (matches.length === 0) {
      matches = findDefinitions(ctx, claimedPieces, (name, textures) => {
        const materialHit =
          name.includes(material) ||
          textures.some((t) => t.includes(material)) ||
          (namespace !== "minecraft" && (name.includes(namespace) || textures.some((t) => t.includes(namespace))));
        const pieceHit = name.includes(piece) || textures.some((t) => t.includes(piece));
        return materialHit && pieceHit;
      });
    }
    if (matches.length === 0) {
      // Emit a standalone attachable so server-side item APIs can still use it.
      // Reserve its identifier so a later item/bow/armor pass cannot claim it (R3 stages F3-09).
      const baseIdentifier = `geyser_custom:${set.name}_${piece}`;
      let identifier = baseIdentifier;
      for (let i = 2; ctx.usedBedrockIdentifiers.has(identifier); i++) identifier = `${baseIdentifier}_${i}`;
      ctx.usedBedrockIdentifiers.add(identifier);
      ctx.bedrock.writeJson(
        fitFilePath("attachables/geyser_custom/armor/", `${set.name}_${piece}`, ".json"),
        buildArmorAttachable({ identifier, piece, texture }),
      );
      ctx.report.approximated(
        "armor",
        set.origin,
        `no item mapping matched ${material} ${piece} — standalone attachable ${identifier} emitted`,
      );
      continue;
    }
    for (const def of matches) {
      if (claimedPieces.has(def)) continue;
      claimedPieces.add(def);
      ctx.bedrock.writeJson(
        fitFilePath("attachables/geyser_custom/armor/", safeName(def.bedrock_identifier!), ".json"),
        buildArmorAttachable({ identifier: def.bedrock_identifier!, piece, texture }),
      );
      def.components = {
        ...def.components,
        "minecraft:equippable": { slot: ARMOR_SLOTS[piece] },
      };
    }
  }

  if (texturePaths.wings !== undefined) {
    let matches = findDefinitions(ctx, claimedWings, (name) => {
      const hint = ctx.options.equippableHints[name];
      return hint !== undefined && hint.asset === material && hint.slot === "chest";
    });
    if (matches.length === 0) {
      matches = findDefinitions(ctx, claimedWings, (name, textures) => {
        const materialHit =
          name.includes(material) ||
          textures.some((t) => t.includes(material)) ||
          (namespace !== "minecraft" && name.includes(namespace));
        const kindHit = ["elytra", "wings", "cape"].some(
          (k) => name.includes(k) || textures.some((t) => t.includes(k)),
        );
        return materialHit && kindHit;
      });
    }
    if (matches.length === 0) {
      const identifier = `geyser_custom:${set.name}_elytra`;
      ctx.bedrock.writeJson(
        fitFilePath("attachables/geyser_custom/armor/", `${set.name}_elytra`, ".json"),
        buildElytraAttachable({ identifier, texture: texturePaths.wings }),
      );
      ctx.report.approximated("armor", set.origin, `no item mapping matched ${material} elytra — standalone attachable emitted`);
    }
    for (const def of matches) {
      if (claimedWings.has(def)) continue;
      claimedWings.add(def);
      ctx.bedrock.writeJson(
        fitFilePath("attachables/geyser_custom/armor/", safeName(def.bedrock_identifier!), ".json"),
        buildElytraAttachable({ identifier: def.bedrock_identifier!, texture: texturePaths.wings }),
      );
      def.components = {
        ...def.components,
        "minecraft:equippable": { slot: "chest" },
      };
    }
  }

  // Report whatever was emitted, not only sets that matched an item mapping. A
  // set with no match still writes its layer textures and standalone
  // attachables, and gating the report on matchedAny left those files entirely
  // absent from the conversion report.
  if (outputs.length > 0) {
    ctx.report.converted("armor", set.origin, outputs);
  }
}

function findDefinitions(
  ctx: ConversionContext,
  claimed: Set<GeyserItemDefinition>,
  match: (identifierName: string, textureIds: string[]) => boolean,
): GeyserItemDefinition[] {
  const out: GeyserItemDefinition[] = [];
  for (const defs of Object.values(ctx.geyserMappings.items)) {
    for (const def of defs) {
      if (claimed.has(def)) continue;
      const id = def.bedrock_identifier;
      if (id === undefined) continue;
      const name = id.toLowerCase().replace(/^geyser_custom:/, "");
      const textures = (ctx.definitionTextures.get(def) ?? []).map((t) => t.toLowerCase());
      if (match(name, textures)) out.push(def);
    }
  }
  return out;
}
