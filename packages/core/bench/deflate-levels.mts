// Indexed-PNG IDAT deflate: size vs time per fflate level, on the real scanline
// data of every indexed PNG in a built .mcpack.
import fs from "node:fs";
import UPNG from "upng-js";
import { zlibSync } from "fflate";
import { readZip } from "../src/io/zip.js";

const vfs = readZip(new Uint8Array(fs.readFileSync(process.argv[2]!)));
const raws: Uint8Array[] = [];
for (const p of vfs.list({ suffix: ".png" })) {
  const b = vfs.read(p)!;
  if (b[25] !== 3) continue;
  const png = (UPNG as any).decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  const rowBytes = Math.ceil((png.width * png.depth) / 8);
  const raw = new Uint8Array((rowBytes + 1) * png.height);
  for (let y = 0; y < png.height; y++) raw.set(png.data.subarray(y * rowBytes, (y + 1) * rowBytes), y * (rowBytes + 1) + 1);
  raws.push(raw);
}
const rawTotal = raws.reduce((n, r) => n + r.length, 0);
console.log(`${raws.length} indexed PNGs, ${rawTotal} raw bytes`);
for (const level of [6, 7, 8, 9] as const) {
  for (const mem of [undefined, 12] as const) {
    let bytes = 0;
    const t = performance.now();
    for (const r of raws) bytes += zlibSync(r, mem === undefined ? { level } : { level, mem }).length;
    console.log(`level ${level}${mem ? ` mem ${mem}` : ""}: ${bytes} B, ${Math.round(performance.now() - t)} ms`);
  }
}
