import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { unzlibSync, zipSync, zlibSync } from "fflate";
import { encode } from "fast-png";
import { convertPack, optimizeJavaPack, readZip } from "../src/index.js";
import { optimizeOgg, vorbisIdentity } from "../src/audio/vorbis.js";
import { compactLayout, layoutTag } from "../src/bedrock/compactLayout.js";
import { isVanillaTexturePath } from "../src/bedrock/vanillaTextureRoots.js";
import { decodePng, readPngHeader, settleModelTexture } from "../src/image/png.js";
import { zlibOptimal } from "../src/image/deflateOptimal.js";
import { crushPng } from "../src/image/pngCrush.js";
import { VirtualFs } from "../src/io/vfs.js";
import { readZipDetailed } from "../src/io/zip.js";
import { minifyJsonText } from "../src/java/minifyJson.js";
import { verifyJavaPack, verifyLosslessPacks } from "../src/verify/lossless.js";

const zlib = (data: Uint8Array): Uint8Array => zlibSync(data, { level: 9 });
const tone = new Uint8Array(fs.readFileSync(new URL("./fixtures/tone.ogg", import.meta.url)));

function png(width: number, height: number, pixel: (x: number, y: number) => number[]): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  return new Uint8Array(encode({ width, height, data, channels: 4 }));
}

const colourful = (seed: number): Uint8Array => png(16, 16, (x, y) => [x * 15, y * 15, (seed * 40) & 255, 255]);

function zipOf(files: Record<string, Uint8Array | string>): Uint8Array {
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, v]) => [path, typeof v === "string" ? new TextEncoder().encode(v) : v]),
    ),
  );
}

describe("compact layout", () => {
  const geometry = (id: string, width: number): string =>
    JSON.stringify({
      format_version: "1.16.0",
      "minecraft:geometry": [{ description: { identifier: id, texture_width: width }, bones: [{ name: "b" }] }],
    });
  const attachable = (n: number): string =>
    JSON.stringify({
      format_version: "1.10.0",
      "minecraft:attachable": {
        description: {
          identifier: `geyser_custom:item_${n}`,
          textures: { default: `textures/geyser_custom/item_${n}` },
          geometry: { default: `geometry.geyser_custom.item_${n}` },
          animations: { hold: `animation.geyser_custom.item_${n}.hold` },
          scripts: { animate: [{ hold: "context.is_first_person" }] },
        },
      },
    });

  function sample(): VirtualFs {
    const vfs = new VirtualFs();
    for (const n of [1, 2, 3]) {
      vfs.write(`textures/geyser_custom/item_${n}.png`, colourful(n));
      vfs.writeText(`attachables/item_${n}.json`, attachable(n));
      // 1 and 2 share a geometry; 3 differs.
      vfs.writeText(`models/entity/item_${n}.geo.json`, geometry(`geometry.geyser_custom.item_${n}`, n === 3 ? 32 : 16));
      vfs.writeText(
        `animations/item_${n}.animation.json`,
        JSON.stringify({ format_version: "1.8.0", animations: { [`animation.geyser_custom.item_${n}.hold`]: { loop: n } } }),
      );
    }
    vfs.write("textures/items/stick.png", colourful(9));
    return vfs;
  }

  it("shortens names, merges files and keeps every reference resolvable", () => {
    const vfs = sample();
    const stats = compactLayout(vfs, { packName: "P", externalText: "" });
    const tag = layoutTag("P");

    expect(vfs.has("textures/items/stick.png")).toBe(true); // overrides a vanilla texture by path
    const geoFiles = vfs.list({ prefix: "models/" });
    expect(geoFiles).toEqual([`models/entity/${tag}0.geo.json`]);
    expect(vfs.list({ prefix: "animations/" })).toHaveLength(1);
    expect(stats.duplicatesMerged).toBe(1);

    const geoIds = JSON.parse(vfs.readText(geoFiles[0]!)!)["minecraft:geometry"].map(
      (g: { description: { identifier: string } }) => g.description.identifier,
    );
    const animations = JSON.parse(vfs.readText(vfs.list({ prefix: "animations/" })[0]!)!).animations;
    const attachables = vfs.list({ prefix: "attachables/" });
    expect(attachables).toHaveLength(3);
    for (const path of attachables) {
      const { description } = JSON.parse(vfs.readText(path)!)["minecraft:attachable"];
      const n = Number(description.identifier.slice(-1)); // the public id is untouched
      expect(vfs.read(`${description.textures.default}.png`)).toEqual(colourful(n));
      expect(geoIds).toContain(description.geometry.default);
      const [local] = Object.keys(description.scripts.animate[0]);
      expect(animations[description.animations[local!]]).toEqual({ loop: n });
    }
  });

  it("keeps ids and paths that something outside the pack names", () => {
    const vfs = sample();
    compactLayout(vfs, {
      packName: "P",
      externalText: '{"geometry":"geometry.geyser_custom.item_3","texture":"textures/geyser_custom/item_1"}',
    });
    expect(vfs.has("textures/geyser_custom/item_1.png")).toBe(true);
    expect(vfs.has("textures/geyser_custom/item_2.png")).toBe(false);
    expect(vfs.readText(vfs.list({ prefix: "models/" })[0]!)!).toContain("geometry.geyser_custom.item_3");
  });

  it("leaves the pack untouched when it fails halfway", () => {
    const vfs = sample();
    const files = (): [string, string][] => vfs.list().map((p) => [p, Buffer.from(vfs.read(p)!).toString("base64")]);
    const before = files();
    const writeText = vfs.writeText.bind(vfs);
    let writes = 0;
    vfs.writeText = (...args) => {
      if (++writes === 3) throw new Error("disk on fire");
      writeText(...args);
    };
    expect(() => compactLayout(vfs, { packName: "P", externalText: "" })).toThrow("disk on fire");
    expect(files().sort()).toEqual(before.sort());
  });

  it("gives two packs different names so they can be stacked", () => {
    const names = (packName: string): string[] => {
      const vfs = sample();
      compactLayout(vfs, { packName, externalText: "" });
      return vfs.list().filter((p) => p !== "textures/items/stick.png");
    };
    const second = new Set(names("Second"));
    expect(names("First").filter((p) => second.has(p))).toEqual([]);
  });

  const javaPack = zipOf({
    "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }),
    "assets/minecraft/models/item/stick.json": JSON.stringify({
      parent: "minecraft:item/generated",
      textures: { layer0: "minecraft:item/stick" },
      overrides: [1, 2, 3, 4].map((n) => ({ predicate: { custom_model_data: n }, model: `c:item/m${n}` })),
    }),
    ...Object.fromEntries(
      [1, 2, 3, 4].flatMap((n) => [
        [
          `assets/c/models/item/m${n}.json`,
          n < 3
            ? JSON.stringify({ parent: "minecraft:item/generated", textures: { layer0: `c:item/m${n}` } })
            : JSON.stringify({
                textures: { "0": `c:item/m${n}` },
                elements: [{ from: [0, 0, 0], to: [n, 8, 8], faces: { north: { uv: [0, 0, 16, 16], texture: "#0" } } }],
              }),
        ],
        [`assets/c/textures/item/m${n}.png`, colourful(n)],
      ]),
    ),
  });

  it("converts to the same content, smaller, with the same mappings", async () => {
    const base = { packName: "Compact", buildTime: 1_700_000_000 };
    const reference = await convertPack(javaPack, { ...base, optimizePack: false });
    const readable = await convertPack(javaPack, base);
    const compact = await convertPack(javaPack, { ...base, compactLayout: true });
    expect(compact.geyserMappings).toEqual(readable.geyserMappings);
    expect(compact.mcpack.length).toBeLessThan(readable.mcpack.length);
    const check = verifyLosslessPacks(reference.mcpack, compact.mcpack, {
      compactLayout: true,
      externalText: compact.geyserMappings ?? "",
    });
    expect(check.issues).toEqual([]);
  });

  it("is refused by the verifier when a reference points at the wrong texture", async () => {
    const base = { packName: "Compact", buildTime: 1_700_000_000 };
    const reference = await convertPack(javaPack, { ...base, optimizePack: false });
    const compact = await convertPack(javaPack, { ...base, compactLayout: true });
    const vfs = readZip(compact.mcpack);
    const attachables = vfs.list({ prefix: "attachables/" });
    expect(attachables.length).toBeGreaterThan(1);
    const textureOf = (path: string): string => /"textures\/[^"]+"/.exec(vfs.readText(path)!)![0];
    const [a, b] = attachables as [string, string];
    const wrong = vfs.readText(a)!.replaceAll(textureOf(a), textureOf(b));
    expect(wrong).not.toBe(vfs.readText(a));
    vfs.writeText(a, wrong);
    const tampered = zipSync(Object.fromEntries(vfs.list().map((p) => [p, vfs.read(p)!])));
    const check = verifyLosslessPacks(reference.mcpack, tampered, {
      compactLayout: true,
      externalText: compact.geyserMappings ?? "",
    });
    expect(check.issues.length).toBeGreaterThan(0);
  });
});

describe("vanilla texture paths", () => {
  it("only counts folders vanilla really has", () => {
    expect(isVanillaTexturePath("textures/items/stick.png")).toBe(true);
    expect(isVanillaTexturePath("textures/items/spear/x.png")).toBe(true);
    expect(isVanillaTexturePath("textures/items/my_plugin/x.png")).toBe(false);
  });
});

describe("crushPng", () => {
  const cases: Record<string, Uint8Array> = {
    "few colours": png(32, 32, (x, y) => ((x >> 2) + (y >> 3)) % 3 === 0 ? [200, 30, 40, 255] : [20, 30, 240, 255]),
    "translucent palette": png(16, 16, (x, y) => [x * 10, 80, 90, y < 4 ? 0 : y < 8 ? 100 : 255]),
    "hidden colour under transparency": png(16, 16, (x, y) => (x < 8 ? [x * 9, y * 9, 7, 0] : [1, 2, 3, 255])),
    greyscale: png(16, 16, (x, y) => [x * y, x * y, x * y, 255]),
    "grey with alpha": png(20, 20, (x, y) => [x * 12, x * 12, x * 12, y * 12]),
    "true colour": png(40, 40, (x, y) => [x * 6, y * 6, (x * y) & 255, 255]),
    "true colour with alpha": png(40, 40, (x, y) => [x * 6, y * 6, (x * y) & 255, (x + y) * 3]),
  };
  for (const [name, input] of Object.entries(cases)) {
    it(`keeps every pixel: ${name}`, () => {
      const out = crushPng(input, zlib);
      expect(out!.length).toBeLessThan(input.length);
      expect(decodePng(out!).data).toEqual(decodePng(input).data);
    });
  }

  it("returns undefined when nothing gets smaller", () => {
    const small = crushPng(cases["few colours"]!, zlib)!;
    expect(crushPng(small, zlib)).toBeUndefined();
    expect(crushPng(png(1, 1, () => [5, 6, 7, 8]), zlib)).toBeUndefined();
  });

  it("quick mode takes small images and mostly blank sheets of any size", () => {
    const glyph = (x: number, y: number): number[] =>
      x < 60 && y < 40 && (x ^ y) % 5 < 2 ? [x * 4, y * 6, (x * y) & 255, 255] : [0, 0, 0, 0];
    const sheet = png(700, 700, glyph);
    const out = crushPng(sheet, zlib, true)!;
    expect(out.length).toBeLessThan(sheet.length);
    expect(decodePng(out).data).toEqual(decodePng(sheet).data);
    expect(crushPng(cases["few colours"]!, zlib, true)).toBeDefined();
    expect(crushPng(png(100, 100, (x, y) => [x, y, 0, 255]), zlib, true)).toBeUndefined();
  });

  it("leaves 16-bit images alone", () => {
    const data = new Uint16Array(8 * 8 * 4).map((_, i) => i * 251);
    expect(crushPng(new Uint8Array(encode({ width: 8, height: 8, data, channels: 4, depth: 16 })), zlib)).toBeUndefined();
  });
});

describe("optimizeOgg", () => {
  it("shrinks a sound and keeps its audio", () => {
    const out = optimizeOgg(tone)!;
    expect(out.length).toBeLessThan(tone.length);
    expect(vorbisIdentity(out)).toBe(vorbisIdentity(tone));
    expect(vorbisIdentity(tone)).toBeDefined();
  });

  it("returns undefined for anything it cannot read", () => {
    expect(optimizeOgg(new Uint8Array(0))).toBeUndefined();
    expect(optimizeOgg(new TextEncoder().encode("OggS but not really"))).toBeUndefined();
    expect(optimizeOgg(tone.subarray(0, tone.length >> 1))).toBeUndefined();
    const damaged = tone.slice();
    damaged[tone.length >> 1]! ^= 0x55;
    expect(optimizeOgg(damaged)).toBeUndefined();
  });

  it("refuses a tiny header that claims gigabytes of codebooks", () => {
    const setup: number[] = [];
    let at = 0;
    const bits = (value: number, count: number): void => {
      for (let i = 0; i < count; i++, at++) {
        if ((at & 7) === 0) setup.push(0);
        if (Math.floor(value / 2 ** i) & 1) setup[at >> 3]! |= 1 << (at & 7);
      }
    };
    for (const byte of [5, ...Buffer.from("vorbis")]) bits(byte, 8);
    bits(255, 8);
    // 256 ordered codebooks of 2^20 entries, all 20 bits long.
    for (let i = 0; i < 256; i++) {
      for (const [value, count] of [[0x564342, 24], [1, 16], [1 << 20, 24], [1, 1], [19, 5], [1 << 20, 21], [0, 4]]) bits(value!, count!);
    }
    const page = (packet: number[], sequence: number, flags: number): Buffer => {
      const lacing = [...new Array<number>(Math.floor(packet.length / 255)).fill(255), packet.length % 255];
      const out = Buffer.from([...Buffer.from("OggS"), 0, flags, ...new Array<number>(20).fill(0), lacing.length, ...lacing, ...packet]);
      out[18] = sequence;
      let crc = 0;
      for (const byte of out) {
        crc ^= byte << 24;
        for (let k = 0; k < 8; k++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
      }
      out.writeInt32LE(crc, 22);
      return out;
    };
    const identification = [1, ...Buffer.from("vorbis"), 0, 0, 0, 0, 1, ...new Array<number>(16).fill(0), 0xb8, 1];
    const comment = [3, ...Buffer.from("vorbis"), ...new Array<number>(9).fill(0)];
    const file = Uint8Array.from([page(identification, 0, 2), page(comment, 1, 0), page(setup, 2, 4)].flatMap((p) => [...p]));
    expect(file.length).toBeLessThan(4000);
    // Reading them all takes 20 s and 7 GB, far past this test's time limit.
    expect(optimizeOgg(file)).toBeUndefined();
  });
});

describe("minifyJsonText", () => {
  it("drops whitespace and comments, never a token", () => {
    expect(minifyJsonText('{\n  "a" : [ 1.0, 1e5 ], // note\n  "b": "x  // y"\n}\n')).toBe('{"a":[1.0,1e5],"b":"x  // y"}');
  });
  it("keeps duplicate keys and big numbers as written", () => {
    expect(minifyJsonText('{ "a": 1, "a": 12345678901234567890 }')).toBe('{"a":1,"a":12345678901234567890}');
  });
});

describe("optimizeJavaPack", () => {
  const greyPng = png(16, 16, (x) => [x * 16, x * 16, x * 16, 255]);
  const files = (packFormat: number): Record<string, Uint8Array | string> => ({
    "pack.mcmeta": JSON.stringify({ pack: { pack_format: packFormat, description: "§aHi" } }, null, 2),
    "assets/c/models/item/a.json": JSON.stringify({ parent: "item/generated", textures: { layer0: "c:item/a" } }, null, 4),
    "assets/c/textures/item/a.png": greyPng,
    "assets/minecraft/textures/entity/banner/base.png": greyPng,
    "assets/c/sounds/tone.ogg": tone,
    "assets/c/shaders/core/x.fsh": "#version 150\nvoid main() {}\n",
    "assets/.DS_Store": "junk",
  });

  it("returns the same pack, smaller", async () => {
    const input = zipOf(files(34));
    const { zip, report } = await optimizeJavaPack(input);
    expect(zip.length).toBeLessThan(input.length);
    expect(report.bytesAfter).toBe(zip.length);
    expect(report.removed).toEqual(["assets/.DS_Store"]);
    expect(report.sounds.changed).toBe(1);
    expect(verifyJavaPack(input, zip, report.removed)).toEqual([]);
    expect(readZip(zip).list().sort()).toEqual(Object.keys(files(34)).filter((p) => !p.endsWith(".DS_Store")).sort());
  });

  it("is stable, so the pack's SHA-1 only changes when the pack does", async () => {
    const input = zipOf(files(34));
    const first = await optimizeJavaPack(input);
    expect((await optimizeJavaPack(input)).zip).toEqual(first.zip);
  });

  it("keeps the colour type where the game depends on it", async () => {
    const colourType = async (packFormat: number, path: string): Promise<number | undefined> =>
      readPngHeader(readZip((await optimizeJavaPack(zipOf(files(packFormat)))).zip).read(path)!)?.colorType;
    const original = readPngHeader(greyPng)!.colorType;
    expect(await colourType(34, "assets/minecraft/textures/entity/banner/base.png")).toBe(original);
    // Before 1.13 the game applied a gamma curve to greyscale PNGs.
    expect([0, 4]).not.toContain(await colourType(3, "assets/c/textures/item/a.png"));
  });

  it("notices when an optimized pack differs", async () => {
    const input = zipOf(files(34));
    const { zip, report } = await optimizeJavaPack(input);
    const vfs = readZip(zip);
    vfs.write("assets/c/textures/item/a.png", colourful(1));
    vfs.delete("assets/c/shaders/core/x.fsh");
    const tampered = zipSync(Object.fromEntries(vfs.list().map((p) => [p, vfs.read(p)!])));
    expect(verifyJavaPack(input, tampered, report.removed).map((i) => i.path).sort()).toEqual([
      "assets/c/shaders/core/x.fsh",
      "assets/c/textures/item/a.png",
    ]);
  });

  it("keeps every file the game can tell apart, and the copy it would load", async () => {
    const before = "assets/a/optifine/Foo.properties";
    const files = { "pack.mcmeta": JSON.stringify({ pack: { pack_format: 15 } }), [before]: "upper", "assets/a/optifine/foo.properties": "lower" };
    const both = readZipDetailed((await optimizeJavaPack(zipOf(files))).zip, undefined, true).vfs;
    expect(both.readText(before)).toBe("upper");
    expect(both.readText("assets/a/optifine/foo.properties")).toBe("lower");

    // Rename the second entry to the first's name: Java's ZipFile finds the last one.
    const twice = zipOf(files);
    const to = new TextEncoder().encode("Foo.properties");
    const find = (): number => Buffer.from(twice).indexOf("foo.properties");
    for (let i = find(); i >= 0; i = find()) twice.set(to, i);
    const { zip, report } = await optimizeJavaPack(twice);
    expect(readZip(zip).readText(before)).toBe("lower");
    expect(report.files).toBe(2);
    expect(verifyJavaPack(twice, zip, report.removed)).toEqual([]);
  });

  it("rejects a zip that is not a resource pack", async () => {
    await expect(optimizeJavaPack(zipOf({ "readme.txt": "hi" }))).rejects.toThrow(/no assets folder/);
  });
});

describe("compact geometry", () => {
  const cube = (n: number) => ({ origin: [n, 0, 0], size: [1, 2, 3], uv: { north: { uv: [0, 0], uv_size: [n, n] } } });
  const pack = (values: Record<string, number[]>): VirtualFs => {
    const vfs = new VirtualFs();
    for (const [name, cubes] of Object.entries(values)) {
      vfs.writeJson(`models/entity/geyser_custom/${name}.geo.json`, {
        format_version: "1.16.0",
        "minecraft:geometry": [
          {
            description: { identifier: `geometry.geyser_custom.${name}`, texture_width: 16, texture_height: 16 },
            bones: [{ name: "b", cubes: cubes.map(cube) }],
          },
        ],
      });
    }
    return vfs;
  };
  const cubesIn = (vfs: VirtualFs): number[][] =>
    vfs
      .list({ prefix: "models/" })
      .flatMap((p) => JSON.parse(vfs.readText(p)!)["minecraft:geometry"])
      .map((g) => g.bones[0].cubes.map((c: { origin: number[] }) => c.origin[0]));

  it("drops only the digits a 32-bit float cannot hold", () => {
    const numbers = [3.6666799999999995, -3.2231300000000003, 0.1, 1 / 3, 16777217, 1e-7, -0.25, 0, 1e300];
    const vfs = pack({ a: numbers });
    compactLayout(vfs, { packName: "p", externalText: "" });
    const [out] = cubesIn(vfs);
    expect(out!.map(Math.fround)).toEqual(numbers.map(Math.fround));
    expect(out!.slice(0, 3)).toEqual([3.66668, -3.22313, 0.1]);
    expect(out![8]).toBe(1e300);
  });

  it("puts geometries that share cubes next to each other", () => {
    const vfs = pack({ a: [1, 2, 3, 4], b: [11, 12, 13, 14], c: [1, 2, 3, 5], d: [11, 12, 13, 15] });
    compactLayout(vfs, { packName: "p", externalText: "" });
    expect(cubesIn(vfs)).toEqual([[1, 2, 3, 4], [1, 2, 3, 5], [11, 12, 13, 14], [11, 12, 13, 15]]);
  });
});

describe("settleModelTexture", () => {
  const image = () => ({ width: 3, height: 1, data: new Uint8Array([9, 8, 7, 0, 1, 2, 3, 0, 40, 50, 60, 255]) });

  it("clears colour under transparent pixels when the material never draws them", () => {
    for (const material of ["entity_alphatest_one_sided", "entity_alphablend"]) {
      const img = image();
      settleModelTexture(img, material);
      expect([...img.data]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 40, 50, 60, 255]);
    }
  });

  it("keeps the bled colour for a material that could show it", () => {
    const img = image();
    settleModelTexture(img, "entity");
    expect([...img.data]).toEqual([9, 8, 7, 0, 40, 50, 60, 0, 40, 50, 60, 255]);
  });
});

describe("zlibOptimal", () => {
  const noise = (n: number, values: number): Uint8Array => {
    let x = 1;
    return Uint8Array.from({ length: n }, () => (x = Math.imul(x, 1103515245) + 12345) >>> 16).map((v) => v % values);
  };
  const cases: Record<string, Uint8Array> = {
    empty: new Uint8Array(0),
    "one byte": Uint8Array.of(7),
    "one repeated byte": new Uint8Array(5000).fill(9),
    "runs of different lengths": Uint8Array.from({ length: 6000 }, (_, i) => (i % 97 < 60 ? 0 : i % 7)),
    "incompressible bytes": noise(3000, 256),
    "few values": noise(4000, 3),
    "two kinds of data": Uint8Array.from([...noise(4000, 4), ...noise(4000, 200)]),
    "every byte value": Uint8Array.from({ length: 1024 }, (_, i) => i),
    "bytes whose hashes collide": noise(1000, 4).map((v) => 1 + v * 32).reduce((out, v, i) => out.fill(v, i * 4, i * 4 + 4), new Uint8Array(4000)),
    "repeats at the edge of the window": Uint8Array.from([...noise(300, 256), ...new Uint8Array(32768 - 300), ...noise(300, 256)]),
  };
  for (const [name, data] of Object.entries(cases)) {
    it(`round-trips: ${name}`, () => {
      const out = zlibOptimal(data, 8);
      expect(unzlibSync(out)).toEqual(data);
      expect(out.length).toBeLessThanOrEqual(zlibSync(data, { level: 9 }).length);
    });
  }

  it("gives the same bytes every time", () => {
    const data = cases["few values"]!;
    expect(zlibOptimal(data)).toEqual(zlibOptimal(data));
  });
});

describe("options not yet tested in a client", () => {
  const lang = (o: Record<string, string>): string => JSON.stringify(o);
  const source = zipOf({
    "pack.mcmeta": JSON.stringify({ pack: { pack_format: 34 } }),
    "assets/minecraft/models/item/stick.json": JSON.stringify({
      parent: "minecraft:item/handheld",
      textures: { layer0: "minecraft:item/stick" },
      overrides: [{ predicate: { custom_model_data: 1 }, model: "my:item/gem" }],
    }),
    "assets/my/models/item/gem.json": JSON.stringify({ parent: "minecraft:item/generated", textures: { layer0: "my:item/gem" } }),
    "assets/my/textures/item/gem.png": colourful(1),
    "assets/my/lang/en_us.json": lang({ "item.my.gem": "Gem", "item.my.ore": "Ore", "gui.done": "OK" }),
    "assets/my/lang/de_de.json": lang({ "item.my.gem": "Juwel", "item.my.ore": "Ore", "gui.done": "OK" }),
    "assets/my/lang/fr_fr.json": lang({ "item.my.gem": "Gem", "item.my.ore": "Ore" }),
  });
  const build = (options: object) => convertPack(source, { packName: "p", buildTime: 1_700_000_000, ...options });

  it("rootTextures moves every texture reference along", async () => {
    const reference = await build({ optimizePack: false });
    const { mcpack } = await build({ compactLayout: true, rootTextures: true });
    const pack = readZip(mcpack);
    expect(pack.list().filter((p) => p.startsWith("textures/") && p.endsWith(".png"))).toEqual([]);
    const items = JSON.parse(pack.readText("textures/item_texture.json")!).texture_data as Record<string, { textures: string }>;
    for (const { textures } of Object.values(items)) expect(pack.has(`${textures}.png`)).toBe(true);
    const externalText = reference.geyserMappings ?? "";
    expect(verifyLosslessPacks(reference.mcpack, mcpack, { compactLayout: true, externalText }).issues).toEqual([]);
  });

  it("dropEnglishDuplicates keeps vanilla keys and real translations", async () => {
    const reference = await build({ optimizePack: false });
    const { mcpack } = await build({ dropEnglishDuplicates: true });
    const pack = readZip(mcpack);
    expect(pack.readText("texts/de_DE.lang")).toBe("item.my.gem=Juwel\ngui.done=OK\n");
    expect(pack.readText("texts/fr_FR.lang")).toBe("item.my.gem=Gem\n");
    expect(verifyLosslessPacks(reference.mcpack, mcpack, { englishFallback: true }).issues).toEqual([]);
    expect(verifyLosslessPacks(reference.mcpack, mcpack).ok).toBe(false);
  });

  it("are off unless asked for", async () => {
    const pack = readZip((await build({ compactLayout: true })).mcpack);
    expect(pack.readText("texts/de_DE.lang")).toContain("item.my.ore=Ore");
    expect(pack.list().filter((p) => !p.includes("/") && p.endsWith(".png") && p !== "pack_icon.png")).toEqual([]);
  });
});
