import { describe, expect, it } from "vitest";
import { zipSync, zlibSync, deflateSync } from "fflate";
import { convertPack, readZip } from "../src/index.js";
import { createImage, encodePng, pngChunk, precheckPngBytes, readPngHeader } from "../src/image/png.js";
import { VirtualFs } from "../src/io/vfs.js";
import { readZipResilient } from "../src/io/zipReader.js";
import { readZipDetailed as readZipViaZip } from "../src/io/zip.js";
import { writeZip } from "../src/io/zip.js";
import { uniqueGeneratedName } from "../src/util/generatedName.js";
import { verifyLossless } from "../src/verify/lossless.js";
import { isCleanRelativePath } from "../src/io/pathSafe.js";

const enc = new TextEncoder();

function solidPng(w: number, h: number, color: [number, number, number, number] = [200, 30, 30, 255]): Uint8Array {
  const img = createImage(w, h);
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = color[0];
    img.data[i + 1] = color[1];
    img.data[i + 2] = color[2];
    img.data[i + 3] = color[3];
  }
  return encodePng(img);
}

function zipOf(files: Record<string, Uint8Array | string>): Uint8Array {
  const tree: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(files)) {
    tree[path] = typeof content === "string" ? enc.encode(content) : content;
  }
  return zipSync(tree);
}

describe("round 3 fixes", () => {
  it("avoidWindowsDeviceName is applied to generated names", () => {
    const names = new Map();
    expect(uniqueGeneratedName(names, "icon", "con", 0)).toBe("_con");
    expect(uniqueGeneratedName(names, "icon", "com1", 0)).toBe("_com1");
    expect(uniqueGeneratedName(names, "icon", "nul", 0)).toBe("_nul");
  });

  it("failed non-bomb zip entries refund the shared decompression budget", () => {
    const v = new VirtualFs();
    v.write("bad.bin", new Uint8Array(1024).fill(1));
    v.write("good.txt", enc.encode("ok"));
    const zip = writeZip(v, { mtime: 0 });
    // Patch central-directory method for bad.bin to an unsupported method.
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const needle = enc.encode("bad.bin");
    outer: for (let i = 0; i + needle.length < zip.length; i++) {
      // Central header signature 0x02014b50
      if (view.getUint32(i, true) === 0x02014b50) {
        const nameLen = view.getUint16(i + 28, true);
        let same = true;
        for (let j = 0; j < nameLen; j++) if (zip[i + 46 + j] !== needle[j]) same = false;
        if (same) {
          view.setUint16(i + 10, 99, true);
          break outer;
        }
      }
    }
    const budget = { remaining: 4096 };
    const result = readZipResilient(zip, budget);
    expect(result.failed.some((f) => f.name === "bad.bin")).toBe(true);
    expect(result.entries.some((e) => e.name === "good.txt")).toBe(true);
    // Unsupported method is not a bomb: the allowance must be refunded.
    expect(budget.remaining).toBeGreaterThan(3000);
  });

  it("keeps the full animated strip for a full-cube custom block", async () => {
    const strip = solidPng(16, 32);
    const pack = zipOf({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/minecraft/blockstates/note_block.json": JSON.stringify({
        variants: { "note=0,instrument=harp,powered=false": { model: "test:block/anim" } },
      }),
      "assets/test/models/block/anim.json": JSON.stringify({
        parent: "minecraft:block/cube_all",
        textures: { all: "test:block/anim" },
      }),
      "assets/test/textures/block/anim.png": strip,
      "assets/test/textures/block/anim.png.mcmeta": JSON.stringify({ animation: { frametime: 2 } }),
    });
    const result = await convertPack(pack, { packName: "Anim", optimizePack: false });
    const out = readZip(result.mcpack);
    const blockPngs = out.list({ prefix: "textures/geyser_custom/blocks/", suffix: ".png" });
    expect(blockPngs.length).toBeGreaterThan(0);
    expect(readPngHeader(out.read(blockPngs[0]!)!)?.height).toBe(32);
    expect(out.has("textures/flipbook_textures.json")).toBe(true);
  });

  it("converts a custom block parented to vanilla block/cube_top", async () => {
    const tex = solidPng(16, 16);
    const pack = zipOf({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/minecraft/blockstates/note_block.json": JSON.stringify({
        variants: { "note=0,instrument=harp,powered=false": { model: "test:block/top" } },
      }),
      "assets/test/models/block/top.json": JSON.stringify({
        parent: "minecraft:block/cube_top",
        textures: { top: "test:block/top", side: "test:block/side" },
      }),
      "assets/test/textures/block/top.png": tex,
      "assets/test/textures/block/side.png": tex,
    });
    const result = await convertPack(pack, { packName: "Top", optimizePack: false });
    expect(result.geyserBlockMappings).toBeDefined();
    expect(result.report.entries.some((e) => e.source.includes("note_block.json") && e.status === "converted")).toBe(true);
    expect(result.report.entries.some((e) => e.source.includes("note_block.json") && e.status === "skipped")).toBe(false);
  });

  it("preserves sound weight and reports unreferenced ogg files as skipped", async () => {
    const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3, 4]);
    const pack = zipOf({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/test/sounds.json": JSON.stringify({
        hit: { sounds: [{ name: "test:hit", weight: 3, volume: 0.5 }] },
      }),
      "assets/test/sounds/hit.ogg": ogg,
      "assets/test/sounds/unused.ogg": ogg,
    });
    const result = await convertPack(pack, { packName: "Sounds" });
    const out = readZip(result.mcpack);
    const defs = JSON.parse(out.readText("sounds/sound_definitions.json")!);
    expect(defs.sound_definitions["test:hit"].sounds[0].weight).toBe(3);
    expect(out.has("sounds/test/hit.ogg")).toBe(true);
    expect(out.has("sounds/test/unused.ogg")).toBe(false);
    expect(result.report.entries.some((e) => e.source.endsWith("unused.ogg") && e.status === "skipped")).toBe(true);
  });

  it("verifier fails closed on JSON deeper than its depth cap", () => {
    const deep = (leaf: string): string => {
      let s = leaf;
      for (let i = 0; i < 260; i++) s = `{"a":${s}}`;
      return `{"k":${s}}`;
    };
    const ref = new VirtualFs();
    ref.writeText("a.json", deep("1"));
    const opt = new VirtualFs();
    opt.writeText("a.json", deep("2"));
    const report = verifyLossless(ref, opt);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.path === "a.json")).toBe(true);
  });

  it("rejects PNG ancillary chunks that inflate past the 4 MB cap", () => {
    const ihdr = new Uint8Array(13);
    const v = new DataView(ihdr.buffer);
    v.setUint32(0, 1);
    v.setUint32(4, 1);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const ztxt = new Uint8Array(2 + 6 + 1 + zlibSync(new Uint8Array(5 * 1024 * 1024)).length);
    ztxt.set(enc.encode("k"), 0);
    // keyword "k\0", compression method 0, then compressed text
    ztxt[2] = 0;
    ztxt.set(zlibSync(new Uint8Array(5 * 1024 * 1024)), 3);
    const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("zTXt", ztxt), pngChunk("IDAT", zlibSync(new Uint8Array(5))), pngChunk("IEND", new Uint8Array(0))];
    const total = parts.reduce((n, p) => n + p.length, 0);
    const png = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      png.set(p, at);
      at += p.length;
    }
    expect(() => precheckPngBytes(png)).toThrow(/expands past/);
  });

  it("emits only clean paths <= 79 chars and a report ok flag", async () => {
    const tex = solidPng(16, 16);
    const longModel = "x".repeat(120);
    const pack = zipOf({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/minecraft/models/item/stick.json": JSON.stringify({
        parent: "minecraft:item/handheld",
        textures: { layer0: `test:item/${longModel}` },
        overrides: [{ predicate: { custom_model_data: 1 }, model: `test:item/${longModel}` }],
      }),
      [`assets/test/models/item/${longModel}.json`]: JSON.stringify({
        parent: "minecraft:item/handheld",
        textures: { layer0: `test:item/${longModel}` },
      }),
      [`assets/test/textures/item/${longModel}.png`]: tex,
    });
    const result = await convertPack(pack, { packName: "Paths" });
    expect(result.report.ok).toBe(true);
    const out = readZip(result.mcpack);
    for (const path of out.list()) {
      expect(isCleanRelativePath(path)).toBe(true);
      expect(path.length).toBeLessThanOrEqual(79);
    }
  });

  it("uses an injected raw-deflate implementation for the zip output", async () => {
    const tex = solidPng(16, 16);
    const pack = zipOf({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "assets/minecraft/textures/block/stone.png": tex,
    });
    let calls = 0;
    const result = await convertPack(pack, {
      packName: "Deflate",
      zipDeflater: (data, level) => {
        calls++;
        expect(level).toBe(12);
        return deflateSync(data, { level: 6 });
      },
    });
    expect(calls).toBeGreaterThan(0);
    expect(readZip(result.mcpack).has("manifest.json")).toBe(true);
  });

  it("runs an injected recompressor during normal lossless optimization (no maxCompression flag)", async () => {
    const tex = solidPng(16, 16);
    const pack = zipOf({
      "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
      "pack.png": tex,
    });
    let seen = 0;
    const result = await convertPack(pack, {
      packName: "Recompress",
      recompressor: {
        async run(pngs) {
          seen = pngs.length;
          return pngs.map(() => undefined);
        },
      },
    });
    expect(seen).toBeGreaterThan(0);
    expect(result.mcpack.length).toBeGreaterThan(0);
  });

  it("reads back a small zip written by writeZip", () => {
    const vfs = new VirtualFs();
    vfs.writeText("x.json", JSON.stringify({ ok: true }));
    expect(readZipViaZip(writeZip(vfs, { mtime: 0 })).vfs.readText("x.json")).toBeTruthy();
  });
});
