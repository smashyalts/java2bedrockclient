// The raw-DEFLATE codec the web worker injects, loaded from disk for Node.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function loadLibdeflate(): Promise<(data: Uint8Array, level: number) => Uint8Array> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.resolve(here, "../../../apps/web/node_modules/libdeflate-wasm/dist");
  const lib = await import(pathToFileURL(path.join(dir, "index.js")).href);
  lib.initSync(fs.readFileSync(path.join(dir, "libdeflate.wasm")));
  return lib.deflate;
}
