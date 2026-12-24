// Compares PNG encoders on the textures of a built .mcpack: bytes and time.
// Every output is checked pixel-identical with the verifier's own decoder.
// Usage: node <flags> pngCrush.mts <pack.mcpack> [sample size]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readZip } from "../src/io/zip.js";
import { crushPng } from "../src/image/pngCrush.js";
import { decodePng, encodePng } from "../src/image/png.js";
import { decodeReferencePng } from "../src/verify/lossless.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, "../../../apps/web/node_modules");
const oxi = await import(pathToFileURL(path.join(web, "@jsquash/oxipng/codec/pkg/squoosh_oxipng.js")).href);
await oxi.default(fs.readFileSync(path.join(web, "@jsquash/oxipng/codec/pkg/squoosh_oxipng_bg.wasm")));
const ld = await import(pathToFileURL(path.join(web, "libdeflate-wasm/dist/index.js")).href);
ld.initSync(fs.readFileSync(path.join(web, "libdeflate-wasm/dist/libdeflate.wasm")));

const vfs = readZip(new Uint8Array(fs.readFileSync(process.argv[2]!)));
const all = vfs.list({ suffix: ".png" }).map((p) => vfs.read(p)!).filter((b) => b[24]! <= 8);
const step = Math.max(1, Math.floor(all.length / Number(process.argv[3] ?? 100)));
const pngs = all.filter((_, i) => i % step === 0);

const optimise = (level: number) => (b: Uint8Array): Uint8Array => new Uint8Array(oxi.optimise(b, level, false, false));
const smaller = (a: Uint8Array, b: Uint8Array | undefined): Uint8Array => (b !== undefined && b.length < a.length ? b : a);
const variants: Record<string, (b: Uint8Array) => Uint8Array> = {
  encodePng: (b) => encodePng(decodePng(b)),
  oxipng2: optimise(2),
  oxipng4: optimise(4),
  oxipng6: optimise(6),
  crush: (b) => crushPng(b, ld.zlib) ?? b,
  "oxipng2+crush": (b) => { const o = optimise(2)(b); return smaller(o, crushPng(o, ld.zlib)); },
  "oxipng4+crush": (b) => { const o = optimise(4)(b); return smaller(o, crushPng(o, ld.zlib)); },
};
const line: Record<string, string> = {};
for (const [name, run] of Object.entries(variants)) {
  const t = performance.now();
  const out = pngs.map(run);
  const ms = (performance.now() - t) / pngs.length;
  const wrong = out.filter((o, i) => {
    const a = decodeReferencePng(pngs[i]!)!;
    const b = decodeReferencePng(o);
    return b === undefined || a.width !== b.width || Buffer.compare(Buffer.from(a.data.buffer), Buffer.from(b.data.buffer)) !== 0;
  }).length;
  line[name] = `${out.reduce((n, o) => n + o.length, 0)} B, ${ms.toFixed(1)} ms${wrong > 0 ? `, ${wrong} WRONG` : ""}`;
}
console.log(path.basename(process.argv[2]!), pngs.length, line);
