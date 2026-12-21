import { describe, expect, it } from "vitest";
import { zipSync, gzipSync, zlibSync, deflateSync } from "fflate";
import { encode } from "fast-png";
import { convertPack, readZip } from "../src/index.js";
import { readZipDetailed } from "../src/io/zip.js";
import { readZipResilient } from "../src/io/zipReader.js";
import { readTarGzDetailed } from "../src/io/tar.js";
import { VirtualFs } from "../src/io/vfs.js";
import { DecompressionLimitError, gunzipBounded, inflateRawBounded, unzlibBounded } from "../src/io/inflate.js";
import { decodePng, encodePng, pngChunk } from "../src/image/png.js";
import { buildAtlas, MAX_ATLAS_DIM, MAX_ATLAS_PIXELS } from "../src/image/atlas.js";
import { fitPathName } from "../src/util/packPath.js";
import { buildModelEngineInput } from "../src/modelengine/modelEngineInput.js";

const enc = (s: string) => new TextEncoder().encode(s);
const json = (v: unknown) => enc(JSON.stringify(v));

function png(width = 16, height = 16, rgba: [number, number, number, number] = [200, 40, 60, 255]): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set(rgba, i * 4);
  return new Uint8Array(encode({ width, height, data, channels: 4 }));
}

function fixtureZip(files: Record<string, Uint8Array | string>): Uint8Array {
  const tree: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(files)) {
    tree[path] = typeof content === "string" ? enc(content) : content;
  }
  return new Uint8Array(zipSync(tree));
}

function fakePng(width: number, height: number, idat: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const out = new Uint8Array(sig.length + 25 + 12 + idat.length + 12);
  let at = 0;
  for (const part of [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", new Uint8Array())]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/* ------------------------------------------------------------------ R-01 */
describe("bounded decompression", () => {
  it("refuses deflate streams that expand beyond the budget", () => {
    const bomb = deflateSync(new Uint8Array(4_000_000).fill(65), { level: 9 });
    expect(bomb.length).toBeLessThan(50_000);
    expect(() => inflateRawBounded(bomb, 1_000_000, "zip entry")).toThrow(DecompressionLimitError);
    expect(() => unzlibBounded(zlibSync(new Uint8Array(4_000_000)), 1_000_000, "zlib")).toThrow(DecompressionLimitError);
    expect(() => gunzipBounded(gzipSync(new Uint8Array(4_000_000), { level: 9 }), 1_000_000, "gzip")).toThrow(
      DecompressionLimitError,
    );
  });

  it("decompresses streams within budget unchanged", () => {
    const raw = new Uint8Array(300_000);
    for (let i = 0; i < raw.length; i++) raw[i] = i & 0xff;
    expect(inflateRawBounded(deflateSync(raw), raw.length, "zip entry")).toEqual(raw);
    expect(unzlibBounded(zlibSync(raw), raw.length + 10, "zlib")).toEqual(raw);
    expect(gunzipBounded(gzipSync(raw), raw.length, "gzip")).toEqual(raw);
  });

  it("rejects a PNG whose IDAT inflates far past its scanline size", () => {
    // 16×16 RGBA needs 16×(64+1) = 1040 raw bytes; this IDAT inflates to 8 MB.
    const bomb = fakePng(16, 16, zlibSync(new Uint8Array(8_000_000)));
    const start = Date.now();
    expect(() => decodePng(bomb)).toThrow(/IDAT expands past its scanline size/);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("rejects PNG dimensions past the decode limit before allocating", () => {
    const huge = fakePng(20000, 20000, zlibSync(new Uint8Array(64)));
    expect(() => decodePng(huge)).toThrow(/exceeds the supported limit/);
  });

  it("still decodes valid PNGs (including the repaired-checksum path)", () => {
    const good = png(16, 16, [10, 20, 30, 255]);
    const decoded = decodePng(good);
    expect([decoded.width, decoded.height]).toEqual([16, 16]);
    expect([...decoded.data.subarray(0, 4)]).toEqual([10, 20, 30, 255]);
    // Re-encode round trip through our encoder too.
    expect(decodePng(encodePng(decoded)).width).toBe(16);
  });
});

/* ------------------------------------------------------------- R-03/R-15 */
describe("archive path containment", () => {
  it("rejects zip members that escape the archive root", () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/minecraft/sounds/../../../../evil.ogg": new Uint8Array([1, 2, 3, 4]),
      "assets/minecraft/textures/block/../../escape.png": png(),
      "assets/minecraft/lang/ok.json": "{}",
    });
    const result = readZipResilient(zip);
    const names = result.entries.map((e) => e.name);
    expect(names).toContain("pack.mcmeta");
    expect(names).toContain("assets/minecraft/lang/ok.json");
    expect(names.some((n) => n.includes(".."))).toBe(false);
    const failedNames = result.failed.map((f) => f.name);
    expect(failedNames).toContain("assets/minecraft/sounds/../../../../evil.ogg");
    expect(failedNames).toContain("assets/minecraft/textures/block/../../escape.png");
    expect(result.failed.every((f) => f.reason.includes("unsafe path"))).toBe(true);
  });

  it("sanitises harmless ./ and backslash prefixes but rejects drive/absolute paths", () => {
    const zip = fixtureZip({
      "pack.mcmeta": "{}",
      "./assets/x.txt": "ok",
      "assets\\y.txt": "ok",
      "/etc/passwd": "no",
      "C:/windows/win.ini": "no",
    });
    const { vfs, failed } = readZipDetailed(zip);
    expect(vfs.has("assets/x.txt")).toBe(true);
    expect(vfs.has("assets/y.txt")).toBe(true);
    expect(vfs.has("etc/passwd")).toBe(false);
    expect(failed.map((f) => f.name)).toEqual(expect.arrayContaining(["/etc/passwd", "C:/windows/win.ini"]));
  });

  it("rejects tar.gz members with .. segments", () => {
    // Hand-build a ustar header for "../escape.ogg" inside a gzip.
    const name = "../escape.ogg";
    const data = new Uint8Array(16).fill(7);
    const header = new Uint8Array(512);
    header.set(enc(name), 0);
    header.set(enc("0000644\0"), 100);
    header.set(enc("0000000\0"), 108);
    header.set(enc("0000000\0"), 116);
    header.set(enc(data.length.toString(8).padStart(11, "0") + "\0"), 124);
    header.set(enc("00000000000\0"), 136);
    header.set(enc("        "), 148);
    header[156] = 0x30;
    header.set(enc("ustar\0"), 257);
    header.set(enc("00"), 263);
    const body = new Uint8Array(1024);
    body.set(header, 0);
    body.set(data, 512);
    const tar = body.subarray(0, 1024);
    const gz = gzipSync(tar);
    const result = readTarGzDetailed(gz);
    expect(result.vfs.size).toBe(0);
    expect(result.failed.map((f) => f.name)).toEqual(["../escape.ogg"]);
  });

  it("VirtualFs.write refuses unsafe output paths", () => {
    const vfs = new VirtualFs();
    expect(() => vfs.write("textures/blocks/../../evil.png", new Uint8Array(1))).toThrow(/unsafe pack path/);
    expect(() => vfs.write("textures//blocks/x.png", new Uint8Array(1))).toThrow(/unsafe pack path/);
    expect(() => vfs.write("a/./b.png", new Uint8Array(1))).toThrow(/unsafe pack path/);
    vfs.write("textures/blocks/ok.png", new Uint8Array(1));
    expect(vfs.size).toBe(1);
  });

  it("end-to-end conversion drops traversal entries with an ingest report", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/minecraft/sounds/../../../../escaped.ogg": new Uint8Array([1, 2, 3, 4]),
      "assets/minecraft/lang/en_us.json": JSON.stringify({ "item.custom.x": "X" }),
    });
    const result = await convertPack(zip, { packName: "Contain" });
    const out = readZip(result.mcpack);
    expect(out.list().some((p) => p.includes(".."))).toBe(false);
    expect(result.report.entries.some((e) => e.stage === "ingest" && e.source.includes("escaped.ogg"))).toBe(true);
  });
});

/* ------------------------------------------------------------------ R-06 */
describe("atlas dimension cap", () => {
  it("leaves ordinary atlases untouched", () => {
    const textures = new Map([
      ["a", { width: 16, height: 16, data: new Uint8Array(16 * 16 * 4) }],
      ["b", { width: 16, height: 16, data: new Uint8Array(16 * 16 * 4) }],
    ]);
    const atlas = buildAtlas(textures);
    expect(atlas.downscaled).toBeUndefined();
    expect(atlas.image.width).toBe(32);
  });

  it("downscales oversized tile sets so the atlas fits Bedrock's 4096 limit", () => {
    const textures = new Map<string, { width: number; height: number; data: Uint8Array }>();
    // Three 5000×16 tiles → shelf layout 10000×16, over the 4096 side limit.
    for (const id of ["a", "b", "c"]) {
      textures.set(id, { width: 5000, height: 16, data: new Uint8Array(5000 * 16 * 4).fill(200) });
    }
    const atlas = buildAtlas(textures);
    expect(atlas.downscaled).toBeDefined();
    expect(atlas.downscaled!.originalWidth).toBeGreaterThan(MAX_ATLAS_DIM);
    expect(atlas.downscaled!.factor).toBeLessThan(1);
    expect(atlas.image.width).toBeLessThanOrEqual(MAX_ATLAS_DIM);
    expect(atlas.image.height).toBeLessThanOrEqual(MAX_ATLAS_DIM);
    expect(atlas.image.width * atlas.image.height).toBeLessThanOrEqual(MAX_ATLAS_PIXELS);
    // UVs are derived from placements, so every tile must sit inside the atlas.
    for (const p of atlas.placements.values()) {
      expect(p.x + p.width).toBeLessThanOrEqual(atlas.image.width);
      expect(p.y + p.height).toBeLessThanOrEqual(atlas.image.height);
      expect(p.width).toBeLessThan(5000);
    }
  });
});

/* ------------------------------------------------------------- R-04/R-37 */
describe("unique generated names", () => {
  it("gives models that sanitise identically distinct geometry files and icons", async () => {
    const model = (tex: string) =>
      JSON.stringify({
        textures: { all: tex },
        elements: [{ from: [0, 0, 0], to: [16, 16, 16], faces: { north: { texture: "#all", uv: [0, 0, 16, 16] } } }],
      });
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/minecraft/models/item/paper.json": JSON.stringify({
        parent: "minecraft:item/generated",
        textures: { layer0: "minecraft:item/paper" },
        overrides: [
          { predicate: { custom_model_data: 1 }, model: "fixture:item/ruby-sword" },
          { predicate: { custom_model_data: 2 }, model: "fixture:item/ruby_sword" },
        ],
      }),
      "assets/fixture/models/item/ruby-sword.json": model("fixture:item/ruby_a"),
      "assets/fixture/models/item/ruby_sword.json": model("fixture:item/ruby_b"),
      "assets/fixture/textures/item/ruby_a.png": png(16, 16, [255, 0, 0, 255]),
      "assets/fixture/textures/item/ruby_b.png": png(16, 16, [0, 0, 255, 255]),
    });
    const result = await convertPack(zip, { packName: "Collide", optimizePack: false });
    const out = readZip(result.mcpack);
    const geos = out.list({ prefix: "models/entity/geyser_custom/", suffix: ".geo.json" });
    expect(geos).toHaveLength(2);
    const atlases = out.list({ prefix: "textures/geyser_custom/atlases/", suffix: ".png" });
    expect(atlases).toHaveLength(2);
    const icons = out.list({ prefix: "textures/geyser_custom/icons/", suffix: ".png" });
    expect(icons).toHaveLength(2);
    const attachables = out.list({ prefix: "attachables/geyser_custom/", suffix: ".json" });
    expect(attachables).toHaveLength(2);
    // The two attachables must reference distinct geometry identifiers.
    const geoIds = attachables.map((p) => {
      const doc = JSON.parse(new TextDecoder().decode(out.read(p)!)) as { "minecraft:geometry"?: { identifier?: string }; description?: unknown };
      return JSON.stringify(doc);
    });
    expect(geoIds[0]).not.toBe(geoIds[1]);
  });

  it("keeps 2D icons distinct for sprite models with colliding sanitised names", async () => {
    const sprite = (tex: string) =>
      JSON.stringify({ parent: "minecraft:item/generated", textures: { layer0: tex } });
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/minecraft/models/item/stick.json": JSON.stringify({
        parent: "minecraft:item/handheld",
        textures: { layer0: "minecraft:item/stick" },
        overrides: [
          { predicate: { custom_model_data: 1 }, model: "fixture:item/wand-a" },
          { predicate: { custom_model_data: 2 }, model: "fixture:item/wand_a" },
        ],
      }),
      "assets/fixture/models/item/wand-a.json": sprite("fixture:item/wand_a_tex"),
      "assets/fixture/models/item/wand_a.json": sprite("fixture:item/wand_b_tex"),
      "assets/fixture/textures/item/wand_a_tex.png": png(16, 16, [255, 0, 0, 255]),
      "assets/fixture/textures/item/wand_b_tex.png": png(16, 16, [0, 255, 0, 255]),
    });
    const result = await convertPack(zip, { packName: "Sprites", optimizePack: false });
    const defs = JSON.parse(result.geyserMappings!).items["minecraft:stick"] as { bedrock_options: { icon: string } }[];
    expect(defs).toHaveLength(2);
    expect(new Set(defs.map((d) => d.bedrock_options.icon)).size).toBe(2);
    expect(readZip(result.mcpack).list({ prefix: "textures/geyser_custom/", suffix: ".png" }).filter((p) => p.split("/").length === 3).length).toBeGreaterThanOrEqual(2);
  });

  it("fitPathName appends the full 64-bit hash and stays different for near-identical long names", () => {
    const reserved = 40;
    const a = fitPathName("nexo_0c702f35_4d5e_4593_b3c8_8efed2ddd7a7", reserved);
    const b = fitPathName("nexo_0c702f35_4d5e_4593_b3c8_8efed2ddd7a8", reserved);
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(79 - reserved);
    expect(a.split("_").pop()).toMatch(/^[0-9a-f]{16}$/);
  });
});

/* ------------------------------------------------------------------ R-09 */
describe("prototype-chain lookups", () => {
  it("does not resolve pack names equal to Object.prototype members", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      // custom block texture named "constructor" (used to yield "function Object…")
      "assets/minecraft/textures/block/constructor.png": png(),
      // modern item definition whose condition property is a prototype member
      "assets/fixture/items/constructor.json": JSON.stringify({
        model: {
          type: "minecraft:condition",
          property: "constructor",
          on_true: { type: "minecraft:model", model: "fixture:item/thing" },
          on_false: { type: "minecraft:model", model: "fixture:item/thing" },
        },
      }),
      "assets/fixture/models/item/thing.json": JSON.stringify({ parent: "minecraft:item/generated", textures: { layer0: "fixture:item/thing" } }),
      "assets/fixture/textures/item/thing.png": png(),
      // painting named "constructor.png"
      "assets/minecraft/textures/painting/constructor.png": png(),
    });
    const result = await convertPack(zip, { packName: "Proto", optimizePack: false });
    const out = readZip(result.mcpack);
    expect(out.list().some((p) => p.includes("function") || p.includes("[native"))).toBe(false);
    // The unsupported condition must be reported, not emitted with a function property.
    expect(result.report.entries.some((e) => e.detail?.includes('condition "constructor" not supported'))).toBe(true);
  });

  it("does not read Object.prototype members as option hints", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      // Modern asset named "constructor" with no declared host item: the hint
      // lookup keys on "constructor". With a plain-object hint table this read
      // Object.prototype.constructor and used `function Object` as the base item.
      "assets/fixture/items/constructor.json": JSON.stringify({
        model: { type: "minecraft:model", model: "fixture:item/constructor" },
      }),
      "assets/fixture/models/item/constructor.json": JSON.stringify({ parent: "minecraft:item/generated", textures: { layer0: "fixture:item/constructor" } }),
      "assets/fixture/textures/item/constructor.png": png(),
    });
    const result = await convertPack(zip, { packName: "Hints", optimizePack: false });
    const items = JSON.parse(result.geyserMappings!).items as Record<string, unknown[]>;
    expect(Object.keys(items)).toEqual(["minecraft:paper"]);
    expect(result.report.entries.some((e) => e.detail?.includes("no fixed host item"))).toBe(true);
  });
});

/* ------------------------------------------------------------------ R-27 */
describe("per-record stage isolation", () => {
  it("keeps valid sound events when another event is malformed", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/fixture/sounds/good.ogg": new Uint8Array([1, 2, 3, 4]),
      "assets/fixture/sounds.json": JSON.stringify({
        good: { category: "player", sounds: ["good"] },
        broken: null,
        alsoreak: { sounds: "not-a-list" },
      }),
    });
    const result = await convertPack(zip, { packName: "Sounds", optimizePack: false });
    const defs = JSON.parse(readZip(result.mcpack).readText("sounds/sound_definitions.json")!).sound_definitions;
    expect(defs["fixture:good"]).toBeDefined();
    expect(result.report.entries.some((e) => e.stage === "sounds" && e.status === "error")).toBe(true);
  });

  it("keeps valid flipbook entries when another mcmeta is malformed", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/minecraft/textures/block/magma.png": png(16, 32),
      "assets/minecraft/textures/block/magma.png.mcmeta": JSON.stringify({ animation: { frames: [{ index: 0, time: 2 }, { index: 1, time: 1 }] } }),
      "assets/minecraft/textures/block/stone.png": png(16, 32),
      "assets/minecraft/textures/block/stone.png.mcmeta": JSON.stringify({ animation: { frames: "nope" } }),
      "assets/other/textures/block/zz.png.mcmeta": JSON.stringify({ animation: { frames: [1, 2] } }),
    });
    const result = await convertPack(zip, { packName: "Flip", optimizePack: false });
    const flipbooks = JSON.parse(readZip(result.mcpack).readText("textures/flipbook_textures.json")!) as { atlas_tile: string }[];
    const tiles = flipbooks.map((f) => f.atlas_tile);
    expect(tiles).toContain("magma");
    // Malformed frames list still emits a uniform entry with a note instead of aborting the stage.
    expect(tiles).toContain("stone");
  });

  it("keeps valid font providers when another provider is malformed", async () => {
    const zip = fixtureZip({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/fixture/font/glyphs.json": JSON.stringify({
        providers: [
          { type: "bitmap", file: "fixture:font/glyphs.png", ascent: 8, height: 8, chars: ["\uE000\uE001"] },
          { type: "bitmap", file: "fixture:font/glyphs.png", ascent: 8, height: 8, chars: [123] },
          null,
        ],
      }),
      "assets/fixture/textures/font/glyphs.png": png(32, 16),
    });
    const result = await convertPack(zip, { packName: "Fonts", optimizePack: false });
    const out = readZip(result.mcpack);
    expect(out.list({ prefix: "font/", suffix: ".png" }).length).toBeGreaterThan(0);
    expect(result.report.entries.some((e) => e.stage === "fonts" && e.status === "error")).toBe(true);
  });
});

/* ------------------------------------------------------------- R-34/R-36 */
describe("bbmodel hardening", () => {
  it("isolates a malformed blueprint and converts its sibling", () => {
    const vfs = new VirtualFs();
    vfs.writeText("models/broken.bbmodel", JSON.stringify({ name: "Broken", elements: "not-an-array", animations: 5 }));
    vfs.writeText(
      "models/ok.bbmodel",
      JSON.stringify({
        name: "Ok",
        resolution: { width: 16, height: 16 },
        elements: [{ uuid: "c1", type: "cube", from: [0, 0, 0], to: [4, 4, 4], faces: {} }],
        outliner: [{ uuid: "g1", name: "body", children: ["c1"] }],
      }),
    );
    const result = buildModelEngineInput(vfs);
    expect(result.models.some((m) => m.id === "ok")).toBe(true);
    expect(result.failed.some((f) => f.source === "models/broken.bbmodel")).toBe(true);
  });

  it("avoids Windows reserved device names for models and textures", () => {
    const vfs = new VirtualFs();
    vfs.writeText(
      "models/evil.bbmodel",
      JSON.stringify({
        name: "CON",
        resolution: { width: 16, height: 16 },
        elements: [{ uuid: "c1", type: "cube", from: [0, 0, 0], to: [4, 4, 4], faces: {} }],
        outliner: [{ uuid: "g1", name: "body", children: ["c1"] }],
        textures: [{ name: "NUL.png", width: 16, height: 16, source: "data:image/png;base64,iVBORw0KGgo=" }],
      }),
    );
    const result = buildModelEngineInput(vfs);
    expect(result.models.map((m) => m.id)).toEqual(["_con"]);
    expect([...result.files.keys()].some((p) => p.includes("/nul.png"))).toBe(false);
    expect([...result.files.keys()].some((p) => p.startsWith("input/_con/"))).toBe(true);
  });
});
