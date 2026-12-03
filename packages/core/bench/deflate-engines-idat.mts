// fflate vs pako (zlib port) on the IDAT streams of every PNG in built
// .mcpacks: what swapping the PNG encoder's deflate would buy, and cost.
// Usage: node <flags> deflate-engines-idat.mts <file.mcpack...>
import fs from "node:fs";
import { unzlibSync, zlibSync } from "fflate";
import { readZip } from "../src/io/zip.js";
import pako from "pako";
for (const f of process.argv.slice(2)) {
  const vfs = readZip(new Uint8Array(fs.readFileSync(f)));
  let ff = 0, pk = 0, n = 0, tff = 0, tpk = 0;
  for (const p of vfs.list({ suffix: ".png" })) {
    const b = vfs.read(p)!; const v = new DataView(b.buffer, b.byteOffset);
    const parts: Uint8Array[] = []; let o = 8;
    while (o + 8 <= b.length) { const l = v.getUint32(o); const t = String.fromCharCode(...b.subarray(o + 4, o + 8)); if (t === "IDAT") parts.push(b.subarray(o + 8, o + 8 + l)); o += 12 + l; }
    const z = new Uint8Array(parts.reduce((a, x) => a + x.length, 0)); let k = 0; for (const x of parts) { z.set(x, k); k += x.length; }
    let raw: Uint8Array; try { raw = unzlibSync(z); } catch { continue; }
    n++;
    let t = performance.now(); ff += zlibSync(raw, { level: 9 }).length; tff += performance.now() - t;
    t = performance.now(); pk += pako.deflate(raw, { level: 9, memLevel: 9 }).length; tpk += performance.now() - t;
  }
  console.log(f.split(/[\/]/).pop(), n, "IDATs fflate9", ff, Math.round(tff) + "ms pako9", pk, Math.round(tpk) + "ms", ((pk - ff) / ff * 100).toFixed(2) + "%");
}
