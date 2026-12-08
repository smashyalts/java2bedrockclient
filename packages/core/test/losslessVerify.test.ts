import { describe, expect, it } from "vitest";
import { zipSync, zlibSync } from "fflate";
import { encode } from "fast-png";
import { convertPack, readZip } from "../src/index.js";
import { VirtualFs } from "../src/io/vfs.js";
import { decodePng, pngChunk } from "../src/image/png.js";
import { decodeReferencePng, verifyLossless, verifyLosslessPacks } from "../src/verify/lossless.js";
import { timestampVersion } from "../src/bedrock/manifest.js";

const BUILD_TIME = 1_700_000_000;

function rgba8(w: number, h: number, seed: number): Uint8Array {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 37 + seed * 101) & 0xff;
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return new Uint8Array(encode({ width: w, height: h, data, channels: 4 }));
}

/** Hand-built PNG: fast-png can't write a tRNS colour key. */
function rawPng(width: number, height: number, depth: number, ctype: number, rows: Uint8Array[], extra: Uint8Array[] = []): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr.set([depth, ctype, 0, 0, 0], 8);
  const raw = new Uint8Array(rows.reduce((n, r) => n + r.length + 1, 0));
  let o = 0;
  for (const r of rows) {
    raw[o++] = 0;
    raw.set(r, o);
    o += r.length;
  }
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    ...extra,
    pngChunk("IDAT", zlibSync(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** 4x4 RGB whose (10,20,30) pixels are transparent through a tRNS colour key. */
function rgbColourKeyPng(): Uint8Array {
  const rows: Uint8Array[] = [];
  for (let y = 0; y < 4; y++) {
    const row = new Uint8Array(12);
    for (let x = 0; x < 4; x++) row.set((x + y) % 2 === 0 ? [10, 20, 30] : [200, 100 + x, 50 + y], x * 3);
    rows.push(row);
  }
  return rawPng(4, 4, 8, 2, rows, [pngChunk("tRNS", new Uint8Array([0, 10, 0, 20, 0, 30]))]);
}

/** 4x4 16-bit RGBA with low bytes an 8-bit encode cannot keep. */
function rgba16Png(): Uint8Array {
  const data = new Uint16Array(4 * 4 * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 4099 + 13) & 0xffff;
  for (let i = 3; i < data.length; i += 4) data[i] = 65535;
  return new Uint8Array(encode({ width: 4, height: 4, data, channels: 4, depth: 16 }));
}

function fixtureZip(files: Record<string, Uint8Array | string>): Uint8Array {
  const tree: Record<string, Uint8Array> = {};
  for (const [path, content] of Object.entries(files)) {
    tree[path] = typeof content === "string" ? new TextEncoder().encode(content) : content;
  }
  return zipSync(tree);
}

const item = (tex: string): string =>
  JSON.stringify({ parent: "minecraft:item/generated", textures: { layer0: tex } });

/** Exercises every optimizer pass: dupes, dead files, passthrough re-encode. */
function fixturePack(): Uint8Array {
  return fixtureZip({
    "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34, description: "verify" } }),
    "assets/minecraft/models/item/stick.json": JSON.stringify({
      parent: "minecraft:item/generated",
      textures: { layer0: "minecraft:item/stick" },
      overrides: [
        { predicate: { custom_model_data: 1 }, model: "custom:item/a" },
        { predicate: { custom_model_data: 2 }, model: "custom:item/b" },
        { predicate: { custom_model_data: 3 }, model: "custom:item/keyed" },
      ],
    }),
    "assets/custom/models/item/a.json": item("custom:item/a"),
    "assets/custom/models/item/b.json": item("custom:item/b"),
    "assets/custom/models/item/keyed.json": item("custom:item/keyed"),
    "assets/custom/textures/item/a.png": rgba8(16, 16, 1),
    "assets/custom/textures/item/b.png": rgba8(16, 16, 1), // duplicate of a
    "assets/custom/textures/item/keyed.png": rgbColourKeyPng(),
    "assets/custom/textures/item/unused.png": rgba8(16, 16, 2),
    "assets/minecraft/textures/block/stone.png": rgba8(16, 16, 3),
    "assets/minecraft/textures/block/dirt.png": rgbColourKeyPng(),
    "assets/minecraft/textures/block/granite.png": rgba16Png(),
  });
}

describe("reference PNG decoder", () => {
  it("applies a tRNS colour key on RGB", () => {
    const img = decodeReferencePng(rgbColourKeyPng())!;
    expect(img.data[3]).toBe(0); // (0,0) is the key colour
    expect(img.data[7]).toBe(65535);
  });

  it("reads 'protected' PNGs with broken CRCs and zlib checksum, as Java does", () => {
    const clean = rgba8(8, 8, 9);
    const bad = clean.slice();
    const v = new DataView(bad.buffer);
    let o = 8;
    while (o + 12 <= bad.length) {
      const len = v.getUint32(o);
      const type = String.fromCharCode(...bad.subarray(o + 4, o + 8));
      if (type === "IDAT") bad[o + 8 + len - 1]! ^= 0xff; // last adler32 byte
      v.setUint32(o + 8 + len, 0xdeadbeef); // every chunk CRC
      o += 12 + len;
    }
    expect(decodeReferencePng(bad)!.data).toEqual(decodeReferencePng(clean)!.data);
  });

  it("keeps 16-bit precision", () => {
    const img = decodeReferencePng(rgba16Png())!;
    expect(img.data[0]).toBe(13);
  });
});

describe("converter PNG decoder", () => {
  it("applies a tRNS colour key on RGB (was decoded opaque)", () => {
    const img = decodePng(rgbColourKeyPng());
    expect(img.data[3]).toBe(0);
    expect(img.data[7]).toBe(255);
  });

  it("applies a tRNS colour key on greyscale (was decoded opaque)", () => {
    const rows = [new Uint8Array([5, 9]), new Uint8Array([9, 5])];
    const img = decodePng(rawPng(2, 2, 8, 0, rows, [pngChunk("tRNS", new Uint8Array([0, 9]))]));
    expect([img.data[3], img.data[7], img.data[11], img.data[15]]).toEqual([255, 0, 0, 255]);
  });
});

describe("lossless verifier on a real conversion", () => {
  it("clamps buildTime so the manifest version matches the zip timestamps", async () => {
    const res = await convertPack(fixturePack(), { packName: "V", buildTime: 0 });
    const manifest = JSON.parse(readZip(res.mcpack).readText("manifest.json")!);
    expect(manifest.header.version).toEqual(timestampVersion(315532800)); // 1980-01-01, as the zip
    // The version holds 32 bits of seconds; past 2106-02-07 it would wrap to 1970.
    const late = await convertPack(fixturePack(), { packName: "V", buildTime: 5_000_000_000 });
    expect(JSON.parse(readZip(late.mcpack).readText("manifest.json")!).header.version).toEqual([1, 65535, 65535]);
  });

  it("rejects a buildTime that is not a number", async () => {
    await expect(convertPack(fixturePack(), { packName: "V", buildTime: Number.NaN })).rejects.toThrow(/buildTime/);
  });

  it("optimizer output is lossless and reproducible against the unoptimized reference", async () => {
    const zip = fixturePack();
    const ref = await convertPack(zip, { packName: "V", optimizePack: false, buildTime: BUILD_TIME });
    const opt = await convertPack(zip, { packName: "V", optimizePack: true, buildTime: BUILD_TIME });
    const again = await convertPack(zip, { packName: "V", optimizePack: true, buildTime: BUILD_TIME });

    const report = verifyLosslessPacks(ref.mcpack, opt.mcpack);
    expect(report.issues).toEqual([]);
    // Every pass actually ran, so a pass is not "lossless" by doing nothing.
    expect(report.stats.duplicatesMerged).toBeGreaterThan(0);
    expect(opt.mcpack.length).toBeLessThan(ref.mcpack.length);

    expect(again.mcpack).toEqual(opt.mcpack);
  });

  it("random packs convert losslessly and reproducibly (property test)", async () => {
    let s = 20261203;
    const r = (): number => {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return (s >>> 0) / 4294967296;
    };
    const pick = <T>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
    const textureMakers = [
      () => rgba8(16, 16, Math.floor(r() * 4)), // few seeds → frequent duplicates
      () => rgba8(32, 16, Math.floor(r() * 50)),
      rgbColourKeyPng,
      rgba16Png,
      () => {
        const rows = [new Uint8Array([5, 9, 5, 9]), new Uint8Array([9, 5, 9, 5])];
        return rawPng(4, 2, 8, 0, rows, r() < 0.5 ? [pngChunk("tRNS", new Uint8Array([0, 9]))] : []);
      },
    ];
    const vanilla = ["block/stone", "block/dirt", "item/apple", "item/stick", "block/oak_planks"];
    for (let n = 0; n < 25; n++) {
      const files: Record<string, Uint8Array | string> = {
        "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34, description: `random ${n}` } }),
      };
      const overrides = [];
      const items = 1 + Math.floor(r() * 8);
      for (let i = 0; i < items; i++) {
        overrides.push({ predicate: { custom_model_data: i + 1 }, model: `rnd:item/i${i}` });
        files[`assets/rnd/models/item/i${i}.json`] = item(`rnd:item/t${i}`);
        files[`assets/rnd/textures/item/t${i}.png`] = pick(textureMakers)();
      }
      files["assets/minecraft/models/item/stick.json"] = JSON.stringify({
        parent: "minecraft:item/generated",
        textures: { layer0: "minecraft:item/stick" },
        overrides,
      });
      for (const v of vanilla) if (r() < 0.5) files[`assets/minecraft/textures/${v}.png`] = pick(textureMakers)();
      const zip = fixtureZip(files);
      const ref = await convertPack(zip, { packName: "R", optimizePack: false, buildTime: BUILD_TIME });
      const opt = await convertPack(zip, { packName: "R", optimizePack: true, buildTime: BUILD_TIME });
      const again = await convertPack(zip, { packName: "R", optimizePack: true, buildTime: BUILD_TIME });
      expect(verifyLosslessPacks(ref.mcpack, opt.mcpack).issues, `pack ${n}`).toEqual([]);
      expect(again.mcpack, `pack ${n} reproducible`).toEqual(opt.mcpack);
    }
  });

  it("colour-keyed source texture stays transparent in the converted icon", async () => {
    const res = await convertPack(fixturePack(), { packName: "V", buildTime: BUILD_TIME });
    const vfs = readZip(res.mcpack);
    const icon = vfs.list({ suffix: ".png" }).find((p) => p.includes("keyed"));
    expect(icon).toBeDefined();
    const img = decodeReferencePng(vfs.read(icon!)!)!;
    expect(img.data[3]).toBe(0);
  });
});

describe("lossless verifier catches losses", () => {
  function base(): VirtualFs {
    const v = new VirtualFs();
    v.write("textures/geyser_custom/a.png", rgba8(4, 4, 1));
    v.write("textures/geyser_custom/b.png", rgba8(4, 4, 2));
    v.write("textures/geyser_custom/dead.png", rgba8(4, 4, 3));
    v.write("textures/blocks/stone.png", rgba8(4, 4, 4));
    v.writeJson("textures/item_texture.json", {
      texture_data: { a: { textures: "textures/geyser_custom/a" }, b: { textures: "textures/geyser_custom/b" } },
    });
    v.writeText("texts/en_US.lang", "item.a=A\n");
    return v;
  }
  const copy = (v: VirtualFs): VirtualFs => {
    const c = new VirtualFs();
    for (const p of v.list()) c.write(p, v.read(p)!.slice());
    return c;
  };

  it("accepts an identical copy and a dead-texture sweep", () => {
    const opt = copy(base());
    opt.delete("textures/geyser_custom/dead.png");
    const r = verifyLossless(base(), opt);
    expect(r.issues).toEqual([]);
    expect(r.stats.deadTexturesRemoved).toBe(1);
  });

  it("accepts re-encoding and reformatting that keep pixels and values", () => {
    const opt = copy(base());
    const img = decodePng(opt.read("textures/blocks/stone.png")!);
    opt.write("textures/blocks/stone.png", new Uint8Array(encode({ ...img, channels: 4 })));
    opt.writeText("textures/item_texture.json", JSON.stringify(JSON.parse(opt.readText("textures/item_texture.json")!)));
    expect(verifyLossless(base(), opt).issues).toEqual([]);
  });

  it("flags a changed pixel", () => {
    const opt = copy(base());
    const img = decodePng(opt.read("textures/geyser_custom/a.png")!);
    img.data[0] = img.data[0]! ^ 1;
    opt.write("textures/geyser_custom/a.png", new Uint8Array(encode({ ...img, channels: 4 })));
    // The JSON that references it now points at different pixels too.
    expect(verifyLossless(base(), opt).issues.map((i) => i.kind).sort()).toEqual(["json", "pixels"]);
  });

  it("flags a 16→8-bit quantisation", () => {
    const ref = base();
    ref.write("textures/blocks/granite.png", rgba16Png());
    const opt = copy(ref);
    const img = decodePng(opt.read("textures/blocks/granite.png")!);
    opt.write("textures/blocks/granite.png", new Uint8Array(encode({ ...img, channels: 4 })));
    expect(verifyLossless(ref, opt).issues.map((i) => i.kind)).toEqual(["pixels"]);
  });

  it("flags a reference rewritten to a different texture", () => {
    const opt = copy(base());
    opt.delete("textures/geyser_custom/b.png");
    opt.writeJson("textures/item_texture.json", {
      texture_data: { a: { textures: "textures/geyser_custom/a" }, b: { textures: "textures/geyser_custom/a" } },
    });
    const kinds = verifyLossless(base(), opt).issues.map((i) => i.kind).sort();
    expect(kinds).toEqual(["json", "missing"]);
  });

  it("flags removal of a convention-loaded texture", () => {
    const opt = copy(base());
    opt.delete("textures/blocks/stone.png");
    expect(verifyLossless(base(), opt).issues.map((i) => i.kind)).toEqual(["missing"]);
  });

  it("flags changed bytes in other files and extra files", () => {
    const opt = copy(base());
    opt.writeText("texts/en_US.lang", "item.a=B\n");
    opt.writeText("extra.txt", "x");
    expect(verifyLossless(base(), opt).issues.map((i) => i.kind).sort()).toEqual(["bytes", "extra"]);
  });
});
