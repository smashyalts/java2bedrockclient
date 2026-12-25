// Checks that splitting animated textures into parts draws the same as
// stitching a whole atlas per frame: converts a pack both ways and compares
// every face of every animated item, pixel for pixel, at a spread of times.
// Usage: node <flags> splitParts.mts <pack.zip> [--sheets]
import fs from "node:fs";
import path from "node:path";
import { convertPack } from "../src/index.js";
import { readZip } from "../src/io/zip.js";
import { DrawnFaces } from "../src/verify/drawnFaces.js";

const input = process.argv[2]!;
const bytes = new Uint8Array(fs.readFileSync(input));
const convert = async (splitAnimatedTextures: boolean, compactLayout: boolean): Promise<DrawnFaces> =>
  new DrawnFaces(readZip((await convertPack(bytes, { packName: "p", splitAnimatedTextures, compactLayout, animationSheets: splitAnimatedTextures && process.argv.includes("--sheets") })).mcpack));
const stitched = await convert(false, false);
const split = await convert(true, true);

const items = stitched.animatedItems();
const missing = items.filter((id) => !split.animatedItems().includes(id));
let compared = 0;
let outside = 0;
const bad: string[] = [];
// Off the frame boundaries, and under 30 s: a stitched timeline is cut there,
// so strips whose lengths need a longer common loop jump back early.
const times = Array.from({ length: 24 }, (_, i) => 0.0137 + i * 0.05 + (i > 11 ? i * 1.2 : 0));
for (const id of items) {
  for (const t of times) {
    const a = stitched.at(id, t);
    const b = split.at(id, t);
    // UVs past the texture edge read a neighbouring tile in a stitched atlas.
    const inside = (f: string): boolean => !f.includes(" outside ");
    outside += a.length - a.filter(inside).length;
    if (a.length !== b.length) bad.push(`${id} @${t.toFixed(2)}: ${a.length} faces vs ${b.length}`);
    const other = new Set(b);
    for (const face of a) {
      compared++;
      if (inside(face) && !other.has(face)) {
        const near = b.find((x) => x.split(" ")[0] === face.split(" ")[0]);
        bad.push(`${id} @${t.toFixed(2)}: ${face} vs ${near?.slice(near.indexOf(" "))}`);
      }
    }
  }
}
console.log(
  `${path.basename(input)}: ${items.length} animated items, ${compared} faces compared, ${bad.length} differ, ${missing.length} missing, ${outside} outside`,
);
for (const line of [...missing, ...bad].slice(0, 8)) console.log("  " + line);
if (bad.length + missing.length > 0) process.exitCode = 1;
