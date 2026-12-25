/// <reference lib="webworker" />
import { expose, transfer } from "comlink";
import {
  convertPack,
  optimizeJavaPack,
  type ConvertOptions,
  type ConvertResult,
  type OptimizeJavaResult,
} from "@geyser-converter/core";
import { init as initLibdeflate, deflate as libdeflateDeflate } from "libdeflate-wasm";
import wasmUrl from "libdeflate-wasm/libdeflate.wasm?url";
import { createEncodePool } from "./encodePool.js";
import { createZopfliPool, poolSize } from "./zopfliPool.js";

export interface WorkerApi {
  convert(
    /**
     * One pack, or several to merge into a single Bedrock pack (list order is
     * priority — the first pack wins any file two of them both define).
     */
    zipBytes: Uint8Array | Uint8Array[],
    options: Partial<ConvertOptions>,
    onProgress: (stage: string, done: number, total: number) => void,
    /** Optional plugin config zips (Nexo/Oraxen/ItemsAdder/CraftEngine/HMCCosmetics, any mix). */
    configZips?: Uint8Array[],
    /** oxipng effort level (4–6) for the max-compression pass. */
    oxipngLevel?: number,
  ): Promise<ConvertResult & { hintCount?: number }>;
  /** Losslessly shrink a Java resource pack; the output is still a Java pack. */
  optimizeJava(
    zipBytes: Uint8Array,
    onProgress: (stage: string, done: number, total: number) => void,
  ): Promise<OptimizeJavaResult>;
}

/**
 * Raw DEFLATE via libdeflate-wasm: measured ~8% smaller and ~5x faster than
 * fflate level 9 on JSON/text; 64 KB wasm, single-threaded, no special headers
 * (GitHub Pages compatible). Undefined when it cannot start; core then falls
 * back to fflate.
 */
async function loadZipDeflater(): Promise<typeof libdeflateDeflate | undefined> {
  try {
    await initLibdeflate(wasmUrl);
    return libdeflateDeflate;
  } catch {
    return undefined;
  }
}

const api: WorkerApi = {
  async convert(zipBytes, options, onProgress, configZips, oxipngLevel) {
    // The page shows "reading files" from the moment it starts reading the drop
    // until the first stage reports, which hides both the config parse and the
    // unzip + index of the pack. On a large pack that is a silent window with
    // no way to tell work from a hang, so name each step as it begins.
    let hintCount: number | undefined;
    if (configZips !== undefined && configZips.length > 0) {
      onProgress("reading plugin configs", 0, 1);
      // The pipeline parses plugin config zips once (hints + ModelEngine
      // blueprint scan) and reports unreadable zips with the same friendly
      // message. Use the received buffers directly — no second full copy.
      options = {
        ...options,
        pluginConfigZips: configZips,
        configZipProvided: true,
      };
    }
    // Parallelize the geometry stage's PNG encoding (the conversion hotspot)
    // across a worker pool; workers spawn lazily so small packs pay nothing.
    const encodePool = createEncodePool(poolSize());
    // Browser default: lossless oxipng pass over every PNG (level 2 is fast and
    // already captures most of the win); maxCompression raises it to the
    // selected 4–6 level. Each job is bounded by a timeout, so a browser that
    // cannot init the wasm keeps the original bytes and never freezes.
    onProgress("opening pack", 0, 1);
    const wantsRecompress = options.optimizePack !== false;
    const pool = wantsRecompress
      ? createZopfliPool(poolSize(), options.maxCompression === true ? (oxipngLevel ?? 4) : 2)
      : undefined;
    options = { ...options, pngEncoder: encodePool };
    if (pool !== undefined) options = { ...options, recompressor: pool };

    const zipDeflater = await loadZipDeflater();
    if (zipDeflater !== undefined) options = { ...options, zipDeflater };
    try {
      const result = await convertPack(zipBytes, options, (stage, done, total) => {
        onProgress(stage, done, total);
      });
      hintCount = result.hintCount;
      return { ...result, hintCount };
    } finally {
      pool?.dispose();
      encodePool.dispose();
    }
  },

  async optimizeJava(zipBytes, onProgress) {
    onProgress("opening pack", 0, 1);
    const pool = createZopfliPool(poolSize(), 4);
    try {
      const result = await optimizeJavaPack(zipBytes, {
        recompressor: pool,
        zipDeflater: await loadZipDeflater(),
        onProgress: (stage, done, total) => onProgress(stage, done, total),
      });
      return transfer(result, [result.zip.buffer]);
    } finally {
      pool.dispose();
    }
  },
};

expose(api);
