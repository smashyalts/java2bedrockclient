import { afterEach, describe, expect, it } from "vitest";
import { VirtualFs } from "../src/io/vfs.js";
import { readZip, writeZip } from "../src/io/zip.js";
import { zipEntrySizes } from "../bench/zipStats.js";

function sample(): VirtualFs {
  const v = new VirtualFs();
  v.writeText("texts/tiny.lang", "a=b");
  v.writeText("big.json", JSON.stringify({ list: new Array(200).fill("repeat me") }));
  let x = 0x9e3779b9;
  const noise = Uint8Array.from({ length: 512 }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x & 0xff;
  });
  v.write("noise.png", noise); // incompressible
  return v;
}

const originalTz = process.env.TZ;
afterEach(() => {
  process.env.TZ = originalTz;
});

describe("writeZip", () => {
  it("writes the same bytes for the same files and mtime in any time zone", () => {
    process.env.TZ = "America/Los_Angeles";
    const a = writeZip(sample(), { mtime: 1_700_000_000 });
    process.env.TZ = "Asia/Tokyo";
    const b = writeZip(sample(), { mtime: 1_700_000_000 });
    expect(b).toEqual(a);
  });

  it("writes the same bytes whatever order the files were added in", () => {
    const forward = sample();
    const reverse = new VirtualFs();
    for (const p of forward.list().reverse()) reverse.write(p, forward.read(p)!);
    expect(writeZip(reverse, { mtime: 0 })).toEqual(writeZip(forward, { mtime: 0 }));
  });

  it("deflates only entries that get smaller, and round-trips", () => {
    const zip = writeZip(sample(), { mtime: 0 });
    const methods = Object.fromEntries(zipEntrySizes(zip).map((e) => [e.name, e.method]));
    expect(methods["big.json"]).toBe(8);
    expect(methods["texts/tiny.lang"]).toBe(0); // deflate would grow 3 bytes
    expect(methods["noise.png"]).toBe(0);
    const back = readZip(zip);
    for (const p of sample().list()) expect(back.read(p)).toEqual(sample().read(p));
  });

  it("maxCompression never grows an entry, is deterministic, and round-trips", () => {
    const v = sample();
    // Repetitive JSON of the shape geometry files have, where zlib's matcher
    // beats fflate's.
    v.writeText(
      "models/entity/g.json",
      JSON.stringify({ bones: Array.from({ length: 300 }, (_, i) => ({ name: `b${i % 17}`, pivot: [i % 5, 8, -(i % 3)], cubes: [{ origin: [-1, i % 9, 2], size: [2, 1, 2], uv: [i % 16, 0] }] })) }),
    );
    const normal = zipEntrySizes(writeZip(v, { mtime: 0 }));
    const maxZip = writeZip(v, { mtime: 0, maxCompression: true });
    const max = zipEntrySizes(maxZip);
    max.forEach((e, i) => expect(e.compressed).toBeLessThanOrEqual(normal[i]!.compressed));
    expect(max.reduce((n, e) => n + e.compressed, 0)).toBeLessThan(normal.reduce((n, e) => n + e.compressed, 0));
    expect(writeZip(v, { mtime: 0, maxCompression: true })).toEqual(maxZip);
    const back = readZip(maxZip);
    for (const p of v.list()) expect(back.read(p)).toEqual(v.read(p));
  });
});
