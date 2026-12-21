import { describe, expect, it } from "vitest";
import { zipSync, gzipSync } from "fflate";
import { encode } from "fast-png";
import { convertPack, readZip } from "../src/index.js";
import { parseTar } from "../src/io/tar.js";
import { remapVanillaTexture } from "../src/data/vanillaTextureMap.js";
import { mergeJavaPacks } from "../src/java/mergePacks.js";
import { buildModelEngineInput } from "../src/modelengine/modelEngineInput.js";
import { VirtualFs } from "../src/io/vfs.js";

function png(width = 16, height = 16, rgba: [number, number, number, number] = [120, 60, 30, 255]): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(rgba, i * 4);
  return new Uint8Array(encode({ width, height, data, channels: 4 }));
}

function fixtureZip(files: Record<string, Uint8Array | string>): Uint8Array {
  const tree: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(files)) {
    tree[path] = typeof content === "string" ? new TextEncoder().encode(content) : content;
  }
  return zipSync(tree);
}

function tarHeader(name: string, sizeField: string): Uint8Array {
  const header = new Uint8Array(512);
  header.set(new TextEncoder().encode(name), 0);
  header.set(new TextEncoder().encode(sizeField), 124);
  header[156] = 0x30; // regular file
  return header;
}

describe("tar negative size guard", () => {
  it("stops instead of looping forever on a negative octal size", () => {
    // "-0000001000" octal = -512: used to make dataEnd wrap and leave pos
    // unchanged, so the parser pushed the same entry forever.
    const tar = new Uint8Array(1024);
    tar.set(tarHeader("assets/x.png", "-0000001000\0"), 0);
    const files = parseTar(tar);
    expect(files).toEqual([]);
  });
});

describe("multipart blockstates", () => {
  it("gives blocks sharing one model distinct Geyser custom block names", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/blockstates/note_block.json": JSON.stringify({
        variants: { "instrument=hat,note=0,powered=false": { model: "oraxen:block/ruby_block" } },
      }),
      "assets/minecraft/blockstates/tripwire.json": JSON.stringify({
        multipart: [{ when: { north: "true" }, apply: { model: "oraxen:block/ruby_block" } }],
      }),
      "assets/oraxen/models/block/ruby_block.json": JSON.stringify({
        parent: "minecraft:block/cube_all",
        textures: { all: "oraxen:block/ruby" },
      }),
      "assets/oraxen/textures/block/ruby.png": png(),
    });
    const result = await convertPack(zip, { packName: "Shared" });
    const blocks = JSON.parse(result.geyserBlockMappings!).blocks;
    const names = [blocks["minecraft:note_block"].name, blocks["minecraft:tripwire"].name];
    expect(new Set(names).size).toBe(2);
  });

  it("expands when-conditions into full Geyser state keys", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/blockstates/note_block.json": JSON.stringify({
        multipart: [
          { when: { instrument: "harp", note: "0", powered: "false" }, apply: { model: "oraxen:block/ruby_block" } },
          { when: { OR: [{ instrument: "harp", note: 1 }, { instrument: "harp", note: 2 }], powered: "false" }, apply: { model: "oraxen:block/ruby_block" } },
        ],
      }),
      "assets/oraxen/models/block/ruby_block.json": JSON.stringify({
        parent: "minecraft:block/cube_all",
        textures: { all: "oraxen:block/ruby" },
      }),
      "assets/oraxen/textures/block/ruby.png": png(),
    });
    const result = await convertPack(zip, { packName: "Multipart" });
    expect(result.geyserBlockMappings).toBeDefined();
    const blocks = JSON.parse(result.geyserBlockMappings!);
    const overrides = blocks.blocks["minecraft:note_block"].state_overrides;
    expect(overrides["instrument=harp,note=0,powered=false"]).toBeDefined();
    expect(overrides["instrument=harp,note=1,powered=false"]).toBeDefined();
    expect(overrides["instrument=harp,note=2,powered=false"]).toBeDefined();
    expect(overrides["instrument=harp,note=3,powered=false"]).toBeUndefined();
    // Only the three states named by the parts (harp, notes 0/1/2, unpowered).
    expect(Object.keys(overrides)).toHaveLength(3);
    expect(result.report.entries.some((e) => e.stage === "blocks" && e.status === "converted")).toBe(true);
  });

  it("reports states where several multipart parts match", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/blockstates/sugar_cane.json": JSON.stringify({
        multipart: [
          { when: { age: ["0", "1"] }, apply: { model: "cane:block/a" } },
          { when: { age: "1" }, apply: { model: "cane:block/b" } },
        ],
      }),
      "assets/cane/models/block/a.json": JSON.stringify({ parent: "minecraft:block/cube_all", textures: { all: "cane:block/a" } }),
      "assets/cane/models/block/b.json": JSON.stringify({ parent: "minecraft:block/cube_all", textures: { all: "cane:block/b" } }),
      "assets/cane/textures/block/a.png": png(),
      "assets/cane/textures/block/b.png": png(),
    });
    const result = await convertPack(zip, { packName: "Ambiguous" });
    expect(
      result.report.entries.some((e) => e.detail?.includes("more than one multipart part")),
    ).toBe(true);
    const overrides = JSON.parse(result.geyserBlockMappings!).blocks["minecraft:sugar_cane"].state_overrides;
    expect(Object.keys(overrides)).toEqual(["age=0", "age=1"]);
  });
});

describe("flipbook per-frame timing", () => {
  it("expands variable frame times onto a common tick grid", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/textures/block/magma.png": png(16, 32),
      "assets/minecraft/textures/block/magma.png.mcmeta": JSON.stringify({
        animation: { frames: [{ index: 0, time: 3 }, { index: 1, time: 1 }] },
      }),
    });
    const result = await convertPack(zip, { packName: "Timed", optimizePack: false });
    const out = readZip(result.mcpack);
    const flipbooks = JSON.parse(out.readText("textures/flipbook_textures.json")!) as {
      flipbook_texture: string;
      ticks_per_frame: number;
      frames?: number[];
    }[];
    const magma = flipbooks.find((f) => f.flipbook_texture === "textures/blocks/magma")!;
    expect(magma.ticks_per_frame).toBe(1);
    expect(magma.frames).toEqual([0, 0, 0, 1]);
  });
});

describe("vanilla lang key renames", () => {
  it("also writes Java vanilla keys under their verified Bedrock key", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/lang/en_us.json": JSON.stringify({
        "item.minecraft.diamond_sword": "Excalibur",
        "block.minecraft.oak_log": "Big Log",
        "item.custom.ruby": "Ruby",
      }),
    });
    const result = await convertPack(zip, { packName: "Lang", optimizePack: false });
    const lang = readZip(result.mcpack).readText("texts/en_US.lang")!;
    expect(lang).toContain("item.diamond_sword.name=Excalibur");
    expect(lang).toContain("tile.log.oak.name=Big Log");
    expect(lang).toContain("item.custom.ruby=Ruby");
    expect(lang).toContain("item.minecraft.diamond_sword=Excalibur");
  });
});

describe("sounds.json merge semantics", () => {
  const text = (s: string) => new TextEncoder().encode(s);
  it("concatenates sound lists for a shared event and honours replace: true", () => {
    const a = zipSync({
      "pack.mcmeta": text(JSON.stringify({ pack: { pack_format: 15 } })),
      "assets/x/sounds.json": text(JSON.stringify({ hit: { category: "player", sounds: ["a/hit"] } })),
    });
    const b = zipSync({
      "pack.mcmeta": text(JSON.stringify({ pack: { pack_format: 15 } })),
      "assets/x/sounds.json": text(JSON.stringify({
        hit: { sounds: ["b/hit"] },
        boom: { sounds: ["b/boom"] },
        zap: { replace: true, sounds: ["b/zap"] },
      })),
    });
    const c = zipSync({
      "pack.mcmeta": text(JSON.stringify({ pack: { pack_format: 15 } })),
      "assets/x/sounds.json": text(JSON.stringify({
        zap: { sounds: ["c/zap"] },
        hit: { replace: true, sounds: ["c/hit"] },
      })),
    });
    const merged = mergeJavaPacks([
      { name: "a", bytes: a },
      { name: "b", bytes: b },
      { name: "c", bytes: c },
    ]);
    const doc = JSON.parse(merged.vfs.readText("assets/x/sounds.json")!) as Record<string, { sounds: string[] }>;
    // a + b both define hit → both sound lists survive, a first. c's
    // replace:true only discards packs BELOW c (none), so c's sounds append.
    expect(doc.hit!.sounds).toEqual(["a/hit", "b/hit", "c/hit"]);
    expect(doc.boom!.sounds).toEqual(["b/boom"]);
    // b's replace:true is higher priority than c → c's zap sound is discarded.
    expect(doc.zap!.sounds).toEqual(["b/zap"]);
  });

  it("keeps both packs' sounds when neither replaces", () => {
    const text2 = (s: string) => new TextEncoder().encode(s);
    const a = zipSync({
      "pack.mcmeta": text2(JSON.stringify({ pack: { pack_format: 15 } })),
      "assets/x/sounds.json": text2(JSON.stringify({ hit: { category: "player", sounds: ["a/hit"] } })),
    });
    const b = zipSync({
      "pack.mcmeta": text2(JSON.stringify({ pack: { pack_format: 15 } })),
      "assets/x/sounds.json": text2(JSON.stringify({ hit: { sounds: ["b/hit"] } })),
    });
    const merged = mergeJavaPacks([{ name: "a", bytes: a }, { name: "b", bytes: b }]);
    const doc = JSON.parse(merged.vfs.readText("assets/x/sounds.json")!) as Record<string, { sounds: string[] }>;
    expect(doc.hit!.sounds).toEqual(["a/hit", "b/hit"]);
  });
});

describe("verified rename families", () => {
  it("maps colour and legacy families to real Bedrock texture names", () => {
    expect(remapVanillaTexture("assets/minecraft/textures/block/black_concrete.png")).toEqual({
      outputPath: "textures/blocks/concrete_black.png",
      exact: true,
    });
    expect(remapVanillaTexture("assets/minecraft/textures/block/light_gray_wool.png")).toEqual({
      outputPath: "textures/blocks/wool_colored_silver.png",
      exact: true,
    });
    expect(remapVanillaTexture("assets/minecraft/textures/block/cobbled_deepslate.png")?.outputPath).toBe(
      "textures/blocks/deepslate/cobbled_deepslate.png",
    );
    expect(remapVanillaTexture("assets/minecraft/textures/item/red_bundle.png")?.outputPath).toBe(
      "textures/items/bundle_red.png",
    );
  });

  it("refuses path traversal segments in texture names", () => {
    expect(remapVanillaTexture("assets/minecraft/textures/block/../../evil.png")).toBeUndefined();
  });
});

describe("bbmodel fidelity notes", () => {
  it("reports non-cube elements and non-linear keyframes as approximations", () => {
    const vfs = new VirtualFs();
    vfs.writeText(
      "mob.bbmodel",
      JSON.stringify({
        name: "Mob",
        resolution: { width: 16, height: 16 },
        elements: [
          { uuid: "c1", type: "cube", from: [0, 0, 0], to: [2, 2, 2], faces: {} },
          { uuid: "m1", type: "mesh" },
        ],
        outliner: [{ uuid: "g1", name: "body", children: ["c1"] }],
        animations: [
          {
            name: "idle",
            loop: "hold",
            animators: {
              g1: {
                name: "body",
                keyframes: [
                  { channel: "rotation", time: 0, interpolation: "catmullrom", data_points: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }] },
                ],
              },
            },
          },
        ],
      }),
    );
    const result = buildModelEngineInput(vfs);
    expect(result.models).toHaveLength(1);
    const notes = result.approximations.flatMap((a) => a.notes).join("\n");
    expect(notes).toContain("non-cube element");
    expect(notes).toContain("multiple data points");
    expect(notes).toContain("non-linear interpolation");
    expect(notes).toContain("loop mode once/hold");
  });
});

describe("16-bit chest textures", () => {
  it("leaves them in the Java layout and reports the approximation", async () => {
    const data = new Uint16Array(64 * 64 * 4).fill(65535);
    const chest16 = new Uint8Array(encode({ width: 64, height: 64, data, channels: 4, depth: 16 }));
    expect(chest16[24]).toBe(16);
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
      "assets/minecraft/textures/entity/chest/normal.png": chest16,
    });
    const result = await convertPack(zip, { packName: "Chest16", optimizePack: false });
    const out = readZip(result.mcpack);
    expect(out.read("textures/entity/chest/normal.png")).toEqual(chest16);
    expect(
      result.report.entries.some((e) => e.stage === "entity-composites" && e.detail?.includes("16-bit")),
    ).toBe(true);
  });
});

describe("gzip tar with negative size stays bounded through readZipDetailed", () => {
  it("does not hang and produces a readable failure", async () => {
    const tar = new Uint8Array(1024);
    tar.set(tarHeader("assets/x.png", "-0000001000\0"), 0);
    const gz = gzipSync(tar);
    await expect(convertPack(gz, { packName: "BadTar" })).rejects.toThrow();
  });
});
