// Lossless + reproducibility check on a real pack.
// Converts with the optimizer off (reference) and on, at a pinned build time,
// verifies the optimized pack loses nothing, and converts once more to check
// the bytes are reproducible. Exit code 1 on any failure.
// Usage: node <flags> verify.mts <pack.zip> [--max] [--oxipng [--web-default]] [--compact] [--libdeflate] [--sheets] [--root-textures] [--drop-english] [--menus]
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { convertPack } from "../src/index.js";
import { createOxipngRecompressor } from "./oxipngRecompressor.ts";
import { loadLibdeflate } from "./libdeflate.ts";
import { verifyLosslessPacks } from "../src/verify/lossless.js";

const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith("--"))!;
const bytes = new Uint8Array(fs.readFileSync(input));
const packName = path.basename(input).replace(/\.(zip|mcpack|tar\.gz|tgz)$/i, "");
const buildTime = 1_700_000_000;
const maxCompression = args.includes("--max") || args.includes("--oxipng");
const recompressor = args.includes("--oxipng") ? await createOxipngRecompressor(args.includes("--web-default") ? 2 : 4) : undefined;

const compactLayout = args.includes("--compact");
const zipDeflater = args.includes("--libdeflate") ? await loadLibdeflate() : undefined;
const rootTextures = args.includes("--root-textures");
const dropEnglishDuplicates = args.includes("--drop-english");
// Changes what the converter draws from, not how it is packed, so both sides get it.
const animationSheets = args.includes("--sheets");
const menuBackgrounds = args.includes("--menus");
const options = {
  packName, animationSheets, menuBackgrounds, optimizePack: true, compactLayout, rootTextures, dropEnglishDuplicates, maxCompression, recompressor, zipDeflater, buildTime,
};

const ref = await convertPack(bytes, { packName, animationSheets, menuBackgrounds, optimizePack: false, buildTime });
const opt = await convertPack(bytes, options);
const again = await convertPack(bytes, options);
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

const report = verifyLosslessPacks(ref.mcpack, opt.mcpack, {
  compactLayout,
  englishFallback: dropEnglishDuplicates,
  externalText: `${ref.geyserMappings ?? ""}${ref.geyserBlockMappings ?? ""}`,
});
// Whatever ships next to the pack must not change with the optimizer.
const sameMappings = ref.geyserMappings === opt.geyserMappings && ref.geyserBlockMappings === opt.geyserBlockMappings;
const reproducible = sha(opt.mcpack) === sha(again.mcpack);
const byKind: Record<string, number> = {};
for (const i of report.issues) byKind[i.kind] = (byKind[i.kind] ?? 0) + 1;
console.log(
  JSON.stringify({
    pack: packName,
    lossless: report.ok,
    reproducible,
    sameMappings,
    sha256: sha(opt.mcpack),
    referenceBytes: ref.mcpack.length,
    optimizedBytes: opt.mcpack.length,
    stats: report.stats,
    issuesByKind: byKind,
    sampleIssues: report.issues.slice(0, 8),
  }),
);
process.exitCode = report.ok && reproducible && sameMappings ? 0 : 1;
