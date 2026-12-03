// Phase 2 experiments on a built .mcpack: PNG recompressors and zip entry
// compression, each PNG result checked pixel-identical with the reference
// decoder. Prints one JSON line.
// Usage: node <flags> compression.mts <file.mcpack> [--oxipng-levels 2,4,6] [--zopfli]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "fflate";
import { deflateAsync } from "@gfx/zopfli";
import { readZip } from "../src/io/zip.js";
import { decodeReferencePng } from "../src/verify/lossless.js";
import { zopfliRecompressPng } from "../src/image/zopfliPng.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"))!;
const levelsArg = args[args.indexOf("--oxipng-levels") + 1];
const oxiLevels = args.includes("--oxipng-levels") ? levelsArg!.split(",").map(Number) : [];
const vfs = readZip(new Uint8Array(fs.readFileSync(file)));

const oxiDir = path.resolve(here, "../../../apps/web/node_modules/@jsquash/oxipng/codec/pkg");
const oxi = await import(pathToFileURL(path.join(oxiDir, "squoosh_oxipng.js")).href);
await oxi.default(fs.readFileSync(path.join(oxiDir, "squoosh_oxipng_bg.wasm")));

const same = (a: Uint8Array, b: Uint8Array): boolean => {
  const x = decodeReferencePng(a);
  const y = decodeReferencePng(b);
  if (!x || !y || x.width !== y.width || x.height !== y.height) return false;
  for (let i = 0; i < x.data.length; i++) if (x.data[i] !== y.data[i]) return false;
  return true;
};

const pngs = vfs.list({ suffix: ".png" });
const others = vfs.list().filter((p) => !p.endsWith(".png"));
const result: Record<string, unknown> = { file: path.basename(file), pngs: pngs.length, others: others.length };
const base = pngs.reduce((n, p) => n + vfs.read(p)!.length, 0);
result.pngBytes = base;

for (const level of oxiLevels) {
  let total = 0;
  let lossy = 0;
  const t = performance.now();
  for (const p of pngs) {
    const src = vfs.read(p)!;
    const out = new Uint8Array(oxi.optimise(src, level, false, false));
    if (out.length < src.length) {
      if (!same(src, out)) lossy++;
      total += out.length;
    } else total += src.length;
  }
  result[`oxipng_L${level}`] = { bytes: total, saved: base - total, ms: Math.round(performance.now() - t), lossyFiles: lossy };
}

if (args.includes("--zopfli")) {
  let total = 0;
  let lossy = 0;
  const t = performance.now();
  for (const p of pngs) {
    const src = vfs.read(p)!;
    const out = await zopfliRecompressPng(src);
    if (out && !same(src, out)) lossy++;
    total += out?.length ?? src.length;
  }
  result.zopfliIdat = { bytes: total, saved: base - total, ms: Math.round(performance.now() - t), lossyFiles: lossy };
}

// Zip entry compression: sum of compressed payloads (per-entry headers are the
// same for every variant, so the payload sum is the exact size delta).
const sum = (paths: string[], f: (b: Uint8Array) => number): number => paths.reduce((n, p) => n + f(vfs.read(p)!), 0);
const t1 = performance.now();
const pngDeflate = sum(pngs, (b) => Math.min(b.length, deflateSync(b, { level: 9 }).length));
const pngDeflateMs = performance.now() - t1;
const t2 = performance.now();
const otherDeflate9 = sum(others, (b) => deflateSync(b, { level: 9 }).length);
const otherDeflateMs = performance.now() - t2;
const t3 = performance.now();
let otherZopfli = 0;
for (const p of others) {
  const b = vfs.read(p)!;
  otherZopfli += Math.min((await deflateAsync(b, { numiterations: 15 })).length, deflateSync(b, { level: 9 }).length);
}
const otherZopfliMs = performance.now() - t3;
result.zip = {
  pngStored: base,
  pngDeflate9BestOf: pngDeflate,
  pngDeflateMs: Math.round(pngDeflateMs),
  otherRaw: sum(others, (b) => b.length),
  otherDeflate9,
  otherDeflateMs: Math.round(otherDeflateMs),
  otherZopfli15: otherZopfli,
  otherZopfliMs: Math.round(otherZopfliMs),
};
console.log(JSON.stringify(result));
