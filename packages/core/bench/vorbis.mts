// Optimizes every .ogg in a pack and has ffmpeg decode both versions: the PCM
// must be bit-identical. Usage: node <flags> vorbis.mts <pack.zip> [max files]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readZip } from "../src/io/zip.js";
import { optimizeOgg } from "../src/audio/vorbis.js";

const vfs = readZip(new Uint8Array(fs.readFileSync(process.argv[2]!)));
const all = vfs.list({ suffix: ".ogg" });
const step = Math.max(1, Math.floor(all.length / Number(process.argv[3] ?? 40)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vorbis-"));
const pcm = (bytes: Uint8Array): string => {
  const file = path.join(dir, "a.ogg");
  fs.writeFileSync(file, bytes);
  return execFileSync("ffmpeg", ["-v", "error", "-i", file, "-f", "md5", "-c:a", "pcm_f32le", "-"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
};
let before = 0, after = 0, ms = 0, changed = 0;
const kept: string[] = [], wrong: string[] = [];
for (const p of all.filter((_, i) => i % step === 0)) {
  const src = vfs.read(p)!;
  const t = performance.now();
  const out = optimizeOgg(src);
  ms += performance.now() - t;
  before += src.length;
  after += (out ?? src).length;
  if (out === undefined) kept.push(p);
  else {
    changed++;
    if (pcm(src) !== pcm(out)) wrong.push(p);
  }
}
fs.rmSync(dir, { recursive: true });
console.log(path.basename(process.argv[2]!), { files: changed + kept.length, changed, before, after, saved: `${((1 - after / before) * 100).toFixed(1)}%`, ms: Math.round(ms), kept: kept.slice(0, 5), wrong });
