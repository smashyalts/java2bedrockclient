/// <reference lib="webworker" />
/**
 * PNG optimizer pool worker: losslessly re-optimizes one PNG per message with
 * oxipng (Squoosh's wasm build — filter search + max-effort deflate). From
 * level 4 a second pass follows, which searches palette orders and colour types
 * oxipng does not try, deflated with libdeflate. Pixels are unchanged, only the
 * encoding shrinks. Nested under the conversion worker (see zopfliPool.ts).
 *
 * oxipng (wasm-bindgen) initializes cleanly in the browser, unlike the older
 * emscripten zopfli whose runtime never fired and hung the pass.
 */
import optimise from "@jsquash/oxipng/optimise.js";
import { crushPng } from "@geyser-converter/core";
import { init as initLibdeflate, zlib } from "libdeflate-wasm";
import wasmUrl from "libdeflate-wasm/libdeflate.wasm?url";

interface Job {
  id: number;
  bytes: Uint8Array;
  /** oxipng effort level 1–6; higher = more filter/deflate trials (slower, smaller). */
  level: number;
}

/** Lowest oxipng level that also runs the palette/colour-type search. */
const CRUSH_LEVEL = 4;

self.onmessage = async (e: MessageEvent<Job>) => {
  const { id, bytes, level } = e.data;
  let best = bytes;
  try {
    // oxipng wants a plain ArrayBuffer holding exactly this PNG's bytes.
    const copy = bytes.slice();
    const out = new Uint8Array(
      await optimise(copy.buffer as ArrayBuffer, { level, interlace: false, optimiseAlpha: false }),
    );
    if (out.length < best.length) best = out;
  } catch {
    // keep the bytes we have
  }
  if (level >= CRUSH_LEVEL) {
    try {
      await initLibdeflate(wasmUrl);
      best = crushPng(best, zlib) ?? best;
    } catch {
      // keep oxipng's result
    }
  }
  // Reply undefined when nothing got smaller, so the pool keeps the original.
  if (best !== bytes) {
    (self as unknown as Worker).postMessage({ id, result: best }, [best.buffer]);
  } else {
    (self as unknown as Worker).postMessage({ id, result: undefined });
  }
};
