// Max-compression levers on the PNGs of a built .mcpack. Every candidate is
// checked pixel-identical with the reference decoder; final numbers are what
// lands in the zip (best of store/deflate9 per entry).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "fflate";
import { readZip } from "../src/io/zip.js";
import { decodeReferencePng } from "../src/verify/lossless.js";
import { zopfliRecompressPng } from "../src/image/zopfliPng.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const vfs = readZip(new Uint8Array(fs.readFileSync(process.argv[2]!)));
const oxiDir = path.resolve(here, "../../../apps/web/node_modules/@jsquash/oxipng/codec/pkg");
const oxi = await import(pathToFileURL(path.join(oxiDir, "squoosh_oxipng.js")).href);
await oxi.default(fs.readFileSync(path.join(oxiDir, "squoosh_oxipng_bg.wasm")));

const same = (a: Uint8Array, b: Uint8Array): boolean => {
  const x = decodeReferencePng(a)!;
  const y = decodeReferencePng(b);
  if (!y || x.width !== y.width || x.height !== y.height) return false;
  for (let i = 0; i < x.data.length; i++) if (x.data[i] !== y.data[i]) return false;
  return true;
};
const inZip = (b: Uint8Array): number => Math.min(b.length, deflateSync(b, { level: 9 }).length);
const smaller = (a: Uint8Array, b: Uint8Array | undefined): Uint8Array => (b && b.length < a.length ? b : a);

const pngs = vfs.list({ suffix: ".png" }).map((p) => vfs.read(p)!);
type Row = { bytes: number; zip: number; ms: number; lossy: number };
const out: Record<string, Row> = {};
const run = async (name: string, f: (b: Uint8Array) => Promise<Uint8Array> | Uint8Array): Promise<Uint8Array[]> => {
  const t = performance.now();
  const res: Uint8Array[] = [];
  for (const b of pngs) res.push(await f(b));
  const ms = performance.now() - t;
  let lossy = 0;
  res.forEach((r, i) => {
    if (r !== pngs[i] && !same(pngs[i]!, r)) lossy++;
  });
  out[name] = { bytes: res.reduce((n, r) => n + r.length, 0), zip: res.reduce((n, r) => n + inZip(r), 0), ms: Math.round(ms), lossy };
  return res;
};

await run("current", (b) => b);
const ox = (level: number, floor: number) => (b: Uint8Array) => (b.length < floor ? b : smaller(b, new Uint8Array(oxi.optimise(b, level, false, false))));
await run("oxipng4 >=4KB (today)", ox(4, 4096));
const l4all = await run("oxipng4 all", ox(4, 0));
await run("oxipng6 all", ox(6, 0));
let i = 0;
await run("oxipng4 all + zopfli IDAT", async (b) => {
  const base = l4all[i++]!;
  return smaller(base, await zopfliRecompressPng(base));
});
console.log(JSON.stringify({ file: path.basename(process.argv[2]!), pngs: pngs.length, ...out }));
