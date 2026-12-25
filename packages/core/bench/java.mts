// Optimizes a Java pack the way the web app does and verifies the result.
// Usage: node <flags> java.mts <pack.zip> [--fast] [--out file.zip]
import fs from "node:fs";
import path from "node:path";
import { optimizeJavaPack } from "../src/java/optimizeJavaPack.js";
import { verifyJavaPack } from "../src/verify/lossless.js";
import { createOxipngRecompressor } from "./oxipngRecompressor.ts";
import { loadLibdeflate } from "./libdeflate.ts";

const args = process.argv.slice(2);
const bytes = new Uint8Array(fs.readFileSync(args[0]!));
const t = performance.now();
const { zip, report } = await optimizeJavaPack(bytes, {
  recompressor: await createOxipngRecompressor(args.includes("--fast") ? 2 : 4),
  zipDeflater: await loadLibdeflate(),
});
const ms = Math.round(performance.now() - t);
const out = args.indexOf("--out");
if (out >= 0) fs.writeFileSync(args[out + 1]!, zip);
const issues = verifyJavaPack(bytes, zip, report.removed);
console.log(path.basename(args[0]!), `${bytes.length} → ${zip.length} (${((zip.length / bytes.length - 1) * 100).toFixed(1)}%) ${ms} ms, issues: ${issues.length}`);
console.log(JSON.stringify({ ...report, removed: report.removed.length, unreadable: report.unreadable.length, issues: issues.slice(0, 5) }));
process.exitCode = issues.length > 0 ? 1 : 0;
