// fflate vs pako (zlib port) deflate on the zip entries of built .mcpacks:
// text entries, and PNG entries as the zip sees them.
// Usage: node <flags> deflate-engines-zip.mts <file.mcpack...>
import fs from "node:fs";
import { deflateSync } from "fflate";
import { readZip } from "../src/io/zip.js";
import pako from "pako";
for (const f of process.argv.slice(2)) {
  const vfs = readZip(new Uint8Array(fs.readFileSync(f)));
  const json = vfs.list().filter((p) => !p.endsWith(".png") && !p.endsWith(".ogg")).map((p) => vfs.read(p)!);
  const pngs = vfs.list({ suffix: ".png" }).map((p) => vfs.read(p)!);
  const sum = (xs: Uint8Array[], g: (b: Uint8Array) => number) => xs.reduce((n, b) => n + Math.min(b.length, g(b)), 0);
  let t = performance.now();
  const ff = sum(json, (b) => deflateSync(b, { level: 9 }).length); const tff = performance.now() - t; t = performance.now();
  const pk = sum(json, (b) => pako.deflateRaw(b, { level: 9, memLevel: 9 }).length); const tpk = performance.now() - t;
  console.log(f.split(/[\/]/).pop(), "text fflate9", ff, Math.round(tff) + "ms", "pako9", pk, Math.round(tpk) + "ms", ((pk - ff) / ff * 100).toFixed(2) + "%",
    "| png-in-zip fflate9", sum(pngs, (b) => deflateSync(b, { level: 9 }).length), "pako9", sum(pngs, (b) => pako.deflateRaw(b, { level: 9, memLevel: 9 }).length));
}
