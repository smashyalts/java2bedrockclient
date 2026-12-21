import { describe, expect, it } from "vitest";
import { zipSync, gzipSync, zlibSync } from "fflate";
import {
  createImage,
  decodePng,
  encodePng,
  pngChunk,
  precheckPngBytes,
  readPngHeader,
} from "../src/image/png.js";
import { TextureCache } from "../src/image/textureCache.js";
import { parseLenientJson, parseStrictJson } from "../src/java/json.js";
import { parseScaleMagnitude } from "../src/java/configShared.js";
import { mergeJavaPacks } from "../src/java/mergePacks.js";
import { uniqueGeneratedName, type GeneratedNames } from "../src/util/generatedName.js";

const enc = new TextEncoder();

function solidPng(w: number, h: number): Uint8Array {
  const img = createImage(w, h);
  for (let i = 0; i < img.data.length; i += 4) {
    img.data[i] = 200;
    img.data[i + 3] = 255;
  }
  return encodePng(img);
}

function ihdr(width: number, height: number): Uint8Array {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = 6; // RGBA
  return data;
}

function buildPng(chunks: [string, Uint8Array][]): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, ...chunks.map(([type, data]) => pngChunk(type, data))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe("PNG precheck fail-closed (review 2)", () => {
  it("rejects a gzip-wrapped IDAT instead of letting pako auto-detect it", () => {
    const raw = new Uint8Array(16 * 16 * 4 + 16);
    const png = buildPng([
      ["IHDR", ihdr(16, 16)],
      ["IDAT", gzipSync(raw)],
      ["IEND", new Uint8Array(0)],
    ]);
    expect(() => decodePng(png)).toThrow(/not a valid zlib stream/);
    expect(() => precheckPngBytes(png)).toThrow(/not a valid zlib stream/);
  });

  it("rejects a PNG whose first chunk is not IHDR", () => {
    const png = buildPng([
      ["tEXt", enc.encode("Comment\0hi")],
      ["IHDR", ihdr(4, 4)],
      ["IDAT", zlibSync(new Uint8Array(4 * 4 * 4 + 4))],
      ["IEND", new Uint8Array(0)],
    ]);
    expect(readPngHeader(png)).toBeUndefined();
    expect(() => decodePng(png)).toThrow(/first chunk is not a valid IHDR/);
  });

  it("rejects a PNG IDAT that expands past its scanline size", () => {
    // 16×16 RGBA needs 16*(16*4+1)=1040 bytes; pad the deflate payload.
    const raw = new Uint8Array(1 << 20);
    const png = buildPng([
      ["IHDR", ihdr(16, 16)],
      ["IDAT", zlibSync(raw)],
      ["IEND", new Uint8Array(0)],
    ]);
    expect(() => decodePng(png)).toThrow(/IDAT expands past its scanline size/);
  });

  it("still decodes a valid PNG", () => {
    const img = decodePng(solidPng(8, 8));
    expect(img.width).toBe(8);
    expect(img.data[0]).toBe(200);
  });
});

function solidImage(w: number, h: number) {
  const img = createImage(w, h);
  img.data[0] = 1;
  img.data[3] = 255;
  return img;
}

describe("TextureCache budget (review 2)", () => {
  it("evicts least-recently-used images to stay within its pixel budget", () => {
    const cache = new TextureCache(32); // 2 images of 4×4
    const img = solidImage(4, 4);
    cache.set("a", img);
    cache.set("b", img);
    expect(cache.retainedPixels).toBe(32);
    // Touch "a" so "b" becomes the eviction candidate.
    expect(cache.get("a")).toBe(img);
    cache.set("c", img);
    expect(cache.retainedPixels).toBe(32);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(img);
    expect(cache.get("c")).toBe(img);
  });

  it("does not retain an image larger than the whole budget", () => {
    const cache = new TextureCache(16);
    const big = solidImage(8, 8);
    cache.set("big", big);
    expect(cache.retainedPixels).toBe(0);
    expect(cache.has("big")).toBe(false);
  });
});

describe("pre-stage parser hardening (review 2)", () => {
  it("survives pathologically nested JSON without throwing", () => {
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    // Native JSON.parse is iterative and may succeed; the jsonc fallback would
    // overflow the stack. Either way the parser must return (or return
    // undefined), never throw at a pre-stage call site.
    expect(() => parseLenientJson(deep)).not.toThrow();
    expect(() => parseStrictJson(deep)).not.toThrow();
  });

  it("still accepts comments and trailing commas", () => {
    expect(parseLenientJson<{ a: number }>('{ /* c */ "a": 1, }')).toEqual({ a: 1 });
    expect(parseStrictJson<{ a: number }>('{ /* c */ "a": 1, }')).toEqual({ a: 1 });
    expect(parseStrictJson('{"a": ')).toBeUndefined();
  });

  it("parses a scale with thousands of parts without Math.max spread", () => {
    const parts = Array.from({ length: 5000 }, (_, i) => String(i));
    expect(() => parseScaleMagnitude(parts.join(","))).not.toThrow();
    expect(parseScaleMagnitude("1.5,-100,0.25")).toBe(100);
    expect(() => parseScaleMagnitude(parts)).not.toThrow();
  });

  it("keeps a __proto__ key from pack.mcmeta as an own data property", () => {
    const mk = (fmt: number, extra: string) =>
      zipSync({
        "pack.mcmeta": enc.encode(`{"pack":{"pack_format":${fmt}}${extra}}`),
      });
    const merged = mergeJavaPacks([
      { name: "a", bytes: mk(15, ',"__proto__":{"x":1}') },
      { name: "b", bytes: mk(15, ',"__proto__":{"y":2}') },
    ]);
    const text = merged.vfs.readText("pack.mcmeta")!;
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(true);
    expect(parsed["__proto__"]).toEqual({ x: 1 });
  });

  it("reports an overlay copy that is not valid JSON instead of silently wiping the base", () => {
    const base = '{"keep":"base"}';
    const pack = zipSync({
      "pack.mcmeta": enc.encode(
        JSON.stringify({
          pack: { pack_format: 15 },
          overlays: { entries: [{ directory: "ov", min_format: 1, max_format: 99 }] },
        }),
      ),
      "assets/x/lang/en_us.json": enc.encode(base),
      "ov/assets/x/lang/en_us.json": enc.encode('{"broken": '),
    });
    const merged = mergeJavaPacks([{ name: "p", bytes: pack }]);
    const notes = merged.overlays[0]?.applied[0]?.notes ?? [];
    expect(notes.some((n) => n.includes("not valid JSON"))).toBe(true);
  });
});

describe("generated-name registry (review 2)", () => {
  const registry = () => new Map<string, GeneratedNames>();

  it("falls back to the namespace for punctuation-only seeds", () => {
    const reg = registry();
    const a = uniqueGeneratedName(reg, "icon", "!!!", 0);
    const b = uniqueGeneratedName(reg, "icon", "???", 0);
    expect(a).toBe("icon");
    expect(b).toBe("icon_2");
  });

  it("allocates N colliding seeds in near-linear time", () => {
    const reg = registry();
    const start = Date.now();
    const names = new Set<string>();
    for (let i = 0; i < 5000; i++) names.add(uniqueGeneratedName(reg, "icon", `a-${i}`, 0));
    expect(names.size).toBe(5000);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("keeps block-model and block-texture ids with the same text distinct", () => {
    const reg = registry();
    const model = uniqueGeneratedName(reg, "block", "model:ns:block/ruby", 44, "ns:block/ruby");
    const texture = uniqueGeneratedName(reg, "block", "texture:ns:block/ruby", 44, "ns:block/ruby");
    expect(model).not.toBe(texture);
    expect(model).toBe("ns_block_ruby");
    expect(texture).toBe("ns_block_ruby_2");
  });
});
