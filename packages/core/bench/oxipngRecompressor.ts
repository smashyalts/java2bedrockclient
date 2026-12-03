// In-process oxipng recompressor, the same codec the web worker pool runs, so
// Node benchmarks of max compression match what the browser does (minus the
// parallelism).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function createOxipngRecompressor(level = 4) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.resolve(here, "../../../apps/web/node_modules/@jsquash/oxipng/codec/pkg");
  const oxi = await import(pathToFileURL(path.join(dir, "squoosh_oxipng.js")).href);
  await oxi.default(fs.readFileSync(path.join(dir, "squoosh_oxipng_bg.wasm")));
  return {
    async run(pngs: Uint8Array[]): Promise<(Uint8Array | undefined)[]> {
      return pngs.map((b) => {
        try {
          const out = new Uint8Array(oxi.optimise(b, level, false, false));
          return out.length < b.length ? out : undefined;
        } catch {
          return undefined;
        }
      });
    },
  };
}
