// In-process oxipng recompressor, the same codec the web worker pool runs, so
// Node benchmarks of max compression match what the browser does (minus the
// parallelism).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crushPng } from "../src/image/pngCrush.js";

export async function createOxipngRecompressor(level = 4) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.resolve(here, "../../../apps/web/node_modules/@jsquash/oxipng/codec/pkg");
  const oxi = await import(pathToFileURL(path.join(dir, "squoosh_oxipng.js")).href);
  await oxi.default(fs.readFileSync(path.join(dir, "squoosh_oxipng_bg.wasm")));
  const ldDir = path.resolve(here, "../../../apps/web/node_modules/libdeflate-wasm/dist");
  const ld = await import(pathToFileURL(path.join(ldDir, "index.js")).href);
  ld.initSync(fs.readFileSync(path.join(ldDir, "libdeflate.wasm")));
  return {
    async run(pngs: Uint8Array[]): Promise<(Uint8Array | undefined)[]> {
      return pngs.map((b) => {
        // Same steps as apps/web/src/worker/zopfli.worker.ts, failures included.
        let best = b;
        try {
          const out = new Uint8Array(oxi.optimise(b, level, false, false));
          if (out.length < best.length) best = out;
        } catch {
          // keep the bytes we have
        }
        if (level >= 4) {
          try {
            best = crushPng(best, ld.zlib) ?? best;
          } catch {
            // keep oxipng's result
          }
        }
        return best === b ? undefined : best;
      });
    },
  };
}
