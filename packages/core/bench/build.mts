// One measured conversion, run in its own process so peak RSS is per build.
// Usage: node <flags> build.mts <pack.zip> [--no-opt] [--max] [--oxipng] [--oxipng-level 2] [--compact] [--libdeflate] [--sheets] [--root-textures] [--drop-english] [--menus] [--out file.mcpack]
// Prints one JSON line: wall time, peak RSS, output size/hash, per-type histogram.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { convertPack } from "../src/index.js";
import { createOxipngRecompressor } from "./oxipngRecompressor.ts";
import { loadLibdeflate } from "./libdeflate.ts";
import { zipEntrySizes } from "./zipStats.ts";

const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith("--"))!;
const flag = (name: string): boolean => args.includes(name);
const value = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const bytes = new Uint8Array(fs.readFileSync(input));
const packName = path.basename(input).replace(/\.(zip|mcpack|tar\.gz|tgz)$/i, "");
const buildTime = value("--build-time");
const t0 = performance.now();
const result = await convertPack(bytes, {
  packName,
  optimizePack: !flag("--no-opt"),
  maxCompression: flag("--max") || flag("--oxipng"),
  // Level 2 is what the web app runs by default.
  ...(flag("--oxipng") ? { recompressor: await createOxipngRecompressor(Number(value("--oxipng-level") ?? 4)) } : {}),
  compactLayout: flag("--compact"),
  animationSheets: flag("--sheets"),
  rootTextures: flag("--root-textures"),
  dropEnglishDuplicates: flag("--drop-english"),
  menuBackgrounds: flag("--menus"),
  ...(flag("--libdeflate") ? { zipDeflater: await loadLibdeflate() } : {}),
  ...(buildTime !== undefined ? { buildTime: Number(buildTime) } : {}),
});
const ms = performance.now() - t0;

const out = value("--out");
if (out !== undefined) fs.writeFileSync(out, result.mcpack);

const entries = zipEntrySizes(result.mcpack);
const byType: Record<string, { files: number; raw: number; zipped: number }> = {};
for (const e of entries) {
  const ext = /\.([a-z0-9]+)$/i.exec(e.name)?.[1]?.toLowerCase() ?? "(none)";
  const t = (byType[ext] ??= { files: 0, raw: 0, zipped: 0 });
  t.files++;
  t.raw += e.raw;
  t.zipped += e.compressed;
}

console.log(
  JSON.stringify({
    pack: packName,
    inputBytes: bytes.length,
    ms: Math.round(ms),
    maxRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
    mcpackBytes: result.mcpack.length,
    files: entries.length,
    sha256: createHash("sha256").update(result.mcpack).digest("hex"),
    byType,
    stages: Object.fromEntries(result.timings.stages.map((s) => [s.name, Math.round(s.ms)])),
    ops: result.timings.ops.slice(0, 10),
    summary: result.report.summary,
  }),
);
