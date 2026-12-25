/// <reference lib="webworker" />
/**
 * PNG optimizer pool worker: losslessly re-optimizes one PNG per message with
 * oxipng (Squoosh's wasm build — filter search + max-effort deflate). A second
 * pass then searches palette orders and colour types oxipng does not try,
 * deflated with libdeflate; below level 4 only on small images and mostly
 * blank sheets, where it is quick. From level 4 on the best encodings also go
 * through our own slow deflate. Pixels are unchanged, only the encoding shrinks.
 * Nested under the conversion worker (see zopfliPool.ts).
 *
 * oxipng (wasm-bindgen) initializes cleanly in the browser, unlike the older
 * emscripten zopfli whose runtime never fired and hung the pass.
 */
import optimise from "@jsquash/oxipng/optimise.js";
import { crushPng, FULL_CRUSH_LEVEL, smallestInZip } from "@geyser-converter/core";
import { init as initLibdeflate, zlib } from "libdeflate-wasm";
import wasmUrl from "libdeflate-wasm/libdeflate.wasm?url";

interface Job {
  id: number;
  bytes: Uint8Array;
  /** oxipng effort level 1–6; higher = more filter/deflate trials (slower, smaller). */
  level: number;
}

self.onmessage = async (e: MessageEvent<Job>) => {
  const { id, bytes, level } = e.data;
  let best = bytes;
  try {
    // oxipng wants a plain ArrayBuffer holding exactly this PNG's bytes.
    const copy = bytes.slice();
    const out = new Uint8Array(
      await optimise(copy.buffer as ArrayBuffer, { level, interlace: false, optimiseAlpha: false }),
    );
    // Until libdeflate can say which one zips smaller, the smaller file wins.
    if (out.length < bytes.length) best = out;
    await initLibdeflate(wasmUrl);
    best = smallestInZip([bytes, out], zlib);
  } catch {
    // keep the bytes we have
  }
  // The search below can outlast the pool's time limit; this is what it keeps then.
  if (best !== bytes) (self as unknown as Worker).postMessage({ id, result: best, partial: true });
  try {
    await initLibdeflate(wasmUrl);
    best = crushPng(best, zlib, level < FULL_CRUSH_LEVEL) ?? best;
  } catch {
    // keep oxipng's result
  }
  // Reply undefined when nothing got smaller, so the pool keeps the original.
  if (best !== bytes) {
    (self as unknown as Worker).postMessage({ id, result: best }, [best.buffer]);
  } else {
    (self as unknown as Worker).postMessage({ id, result: undefined });
  }
};
