// Run build.mts N times per pack in fresh processes; report medians and
// whether repeated builds are byte-identical.
// Usage: node <flags> baseline.mts <runs> <label> <pack...> [-- extra build.mts flags]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const [runsArg, label, ...packs] = dash >= 0 ? argv.slice(0, dash) : argv;
const extra = dash >= 0 ? argv.slice(dash + 1) : [];
const runs = Number(runsArg);
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

const rows = [];
for (const pack of packs) {
  const results = [];
  for (let i = 0; i < runs; i++) {
    const out = execFileSync(
      process.execPath,
      ["--no-warnings", "--experimental-transform-types", "--import", "./ts-resolve.mjs", "build.mts", pack, ...extra],
      { cwd: here, maxBuffer: 64 << 20, encoding: "utf8" },
    );
    results.push(JSON.parse(out.trim().split("\n").pop()!));
  }
  const first = results[0];
  const row = {
    pack: first.pack,
    inputBytes: first.inputBytes,
    mcpackBytes: first.mcpackBytes,
    files: first.files,
    medianMs: median(results.map((r) => r.ms)),
    minMs: Math.min(...results.map((r) => r.ms)),
    maxMs: Math.max(...results.map((r) => r.ms)),
    medianRssMB: median(results.map((r) => r.maxRssMB)),
    identicalAcrossRuns: new Set(results.map((r) => r.sha256)).size === 1,
    sizeStableAcrossRuns: new Set(results.map((r) => r.mcpackBytes)).size === 1,
    byType: first.byType,
    stages: first.stages,
    ops: first.ops,
    summary: first.summary,
  };
  rows.push(row);
  console.error(`${row.pack}: ${row.mcpackBytes} B, ${row.files} files, ${row.medianMs} ms, ${row.medianRssMB} MB, identical=${row.identicalAcrossRuns}`);
}
fs.mkdirSync(path.join(here, "results"), { recursive: true });
fs.writeFileSync(path.join(here, "results", `${label}.json`), JSON.stringify(rows, null, 2));
