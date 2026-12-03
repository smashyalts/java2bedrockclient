// Does re-deflating PNG IDATs with pako still pay once oxipng has run on
// every PNG (max mode)? Per file: oxipng(png) vs oxipng(pako-IDAT(png)) vs
// pako-IDAT(png) alone; totals of the best each strategy can ship.
import fs from "node:fs";
import { unzlibSync } from "fflate";
import pako from "pako";
import { readZip } from "../src/io/zip.js";
import { pngChunk } from "../src/image/png.js";
import { createOxipngRecompressor } from "./oxipngRecompressor.ts";

const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function pakoIdat(b: Uint8Array): Uint8Array {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const keep: Uint8Array[] = [];
  const idat: Uint8Array[] = [];
  let o = 8;
  let idatAt = -1;
  while (o + 12 <= b.length) {
    const l = v.getUint32(o);
    const t = String.fromCharCode(...b.subarray(o + 4, o + 8));
    if (t === "IDAT") {
      if (idatAt < 0) idatAt = keep.length;
      idat.push(b.subarray(o + 8, o + 8 + l));
    } else keep.push(b.subarray(o, o + 12 + l));
    o += 12 + l;
  }
  const z = new Uint8Array(idat.reduce((n, x) => n + x.length, 0));
  let k = 0;
  for (const x of idat) { z.set(x, k); k += x.length; }
  const chunk = pngChunk("IDAT", pako.deflate(unzlibSync(z), { level: 9, memLevel: 9 }));
  const parts = [sig, ...keep.slice(0, idatAt), chunk, ...keep.slice(idatAt)];
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  k = 0;
  for (const x of parts) { out.set(x, k); k += x.length; }
  return out.length < b.length ? out : b;
}

const oxi = await createOxipngRecompressor(4);
for (const f of process.argv.slice(2)) {
  const vfs = readZip(new Uint8Array(fs.readFileSync(f)));
  const pngs = vfs.list({ suffix: ".png" }).map((p) => vfs.read(p)!);
  const pk = pngs.map(pakoIdat);
  const a = await oxi.run(pngs);
  const c = await oxi.run(pk);
  let base = 0, pakoOnly = 0, oxOnly = 0, both = 0;
  pngs.forEach((p, i) => {
    base += p.length;
    pakoOnly += pk[i]!.length;
    const ox = a[i] ?? p;
    oxOnly += ox.length;
    both += Math.min(ox.length, pk[i]!.length, (c[i] ?? pk[i]!).length);
  });
  console.log(f.split(/[\/]/).pop(), { base, pakoOnly, oxOnly, oxPlusPako: both, extraFromPakoInMax: oxOnly - both });
}
