import { afterEach, describe, expect, it } from "vitest";
import { VirtualFs } from "../src/io/vfs.js";
import { readZip, readZipDetailed, writeZip } from "../src/io/zip.js";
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

  it("writes ZIP64 end records past 65,535 entries, and reads back every file", () => {
    const v = new VirtualFs();
    for (let i = 0; i < 70_000; i++) v.writeText(`f/${i}.txt`, String(i));
    const zip = writeZip(v, { mtime: 0 });
    const tail = new DataView(zip.buffer, zip.byteOffset + zip.length - 22);
    expect(tail.getUint16(10, true)).toBe(0xffff); // classic count saturated
    const back = readZip(zip);
    expect(back.size).toBe(70_000);
    expect(back.readText("f/69999.txt")).toBe("69999");
  });

  it("clamps timestamps to the DOS range instead of wrapping the year", () => {
    const year = (zip: Uint8Array): number => 1980 + (zipEntrySizes(zip)[0]!.mtimeDos >>> 25);
    expect(year(writeZip(sample(), { mtime: 0 }))).toBe(1980);
    expect(year(writeZip(sample(), { mtime: 5_000_000_000 }))).toBe(2107);
    expect(() => writeZip(sample(), { mtime: Number.NaN })).toThrow(/mtime/);
  });

  it("reads entry offsets from the ZIP64 extra field, as a writer puts them past 4 GB", () => {
    // Rewrite a small archive's central directory the way writeZip does for an
    // entry past 4 GB: 0xFFFFFFFF in the offset field, the real offset in an
    // 0x0001 extra field (here after an unrelated extra field).
    const v = new VirtualFs();
    v.writeText("a.txt", "first");
    v.writeText("b.txt", "second");
    const zip = writeZip(v, { mtime: 0 });
    const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const eocd = zip.length - 22;
    const parts: Uint8Array[] = [zip.slice(0, dv.getUint32(eocd + 16, true))];
    for (let p = dv.getUint32(eocd + 16, true); p < eocd; ) {
      const nameLength = dv.getUint16(p + 28, true);
      const header = zip.slice(p, p + 46 + nameLength);
      const hv = new DataView(header.buffer);
      const extra = new Uint8Array(9 + 12);
      const xv = new DataView(extra.buffer);
      xv.setUint16(0, 0x5455, true);
      xv.setUint16(2, 5, true);
      xv.setUint16(9, 0x0001, true);
      xv.setUint16(11, 8, true);
      xv.setBigUint64(13, BigInt(hv.getUint32(42, true)), true);
      hv.setUint32(42, 0xffffffff, true);
      hv.setUint16(30, extra.length, true);
      parts.push(header, extra);
      p += 46 + nameLength;
    }
    const end = zip.slice(eocd);
    new DataView(end.buffer).setUint32(12, parts.slice(1).reduce((n, x) => n + x.length, 0), true);
    parts.push(end);
    const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
    parts.reduce((at, x) => (out.set(x, at), at + x.length), 0);

    const { vfs, failed } = readZipDetailed(out);
    expect(failed).toEqual([]);
    expect(vfs.readText("a.txt")).toBe("first");
    expect(vfs.readText("b.txt")).toBe("second");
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
