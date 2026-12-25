import { FULL_CRUSH_LEVEL, FULL_SEARCH_PIXELS, type PngRecompressor } from "@geyser-converter/core";

interface Reply {
  id: number;
  result: Uint8Array | undefined;
  /** Smaller already, with the final reply still to come. */
  partial?: boolean;
}

/** Per-file zopfli budget. Some browsers never initialize the zopfli wasm, so
 *  a job can hang forever; if one exceeds this we drop it (keep the partial
 *  result or the original) and recycle the worker, guaranteeing the pass
 *  completes. Ordinary textures take well under a second. */
const JOB_TIMEOUT_MS = 12_000;
/**
 * Added for the images that take longest: a 2048×2048 glyph sheet, and from
 * FULL_CRUSH_LEVEL on a 256×256 texture, the largest that gets our own slow
 * deflate. Either can take 5 s on a fast CPU.
 */
const LARGE_TIMEOUT_MS = 40_000;

function timeoutFor(png: Uint8Array, level: number): number {
  if (png.length < 24) return JOB_TIMEOUT_MS;
  const ihdr = new DataView(png.buffer, png.byteOffset + 16, 8);
  const pixels = ihdr.getUint32(0) * ihdr.getUint32(4);
  const largest = level >= FULL_CRUSH_LEVEL && pixels <= FULL_SEARCH_PIXELS ? FULL_SEARCH_PIXELS : 2048 ** 2;
  return JOB_TIMEOUT_MS + LARGE_TIMEOUT_MS * Math.min(pixels / largest, 1);
}

/** Workers that failed, perhaps before they got a job and anyone listened. */
const dead = new WeakSet<Worker>();

function spawn(): Worker {
  const worker = new Worker(new URL("./zopfli.worker.ts", import.meta.url), { type: "module" });
  worker.addEventListener("error", () => dead.add(worker));
  return worker;
}

/**
 * A Web Worker pool implementing the core PngRecompressor interface. Spreads
 * the (slow, single-threaded) zopfli recompression of the maxCompression pass
 * across N workers so a big pack finishes in ~1/N of the time.
 *
 * Plain workers + postMessage — no SharedArrayBuffer, so this works on static
 * hosts (GitHub Pages) that can't set the COOP/COEP headers wasm threads need.
 * Each job is bounded by a timeout; a worker that hangs on a file is terminated
 * and replaced, so the pass always makes progress and never freezes the UI.
 */
export function createZopfliPool(size: number, level = 4): PngRecompressor & { dispose(): void } {
  let workers: Worker[] = [];
  for (let i = 0; i < Math.max(1, size); i++) workers.push(spawn());
  /**
   * Every in-flight job's watchdog. dispose() has to clear these: a timer that
   * fires after teardown terminates an already-dead worker and then spawns a
   * *replacement* that nothing will ever terminate, so cancelling a conversion
   * leaked a fresh wasm worker per pending job — and the closures kept every
   * large PNG in the pack alive with them.
   */
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let disposed = false;
  /**
   * Some browsers cannot start a worker inside a worker. Trying again for every
   * PNG would take minutes and shrink none, so give up when the first ones all
   * fail and none has ever replied.
   */
  let replied = false;
  let failures = 0;
  const broken = (): boolean => !replied && failures >= Math.max(1, size);

  return {
    dispose(): void {
      disposed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const w of workers) w.terminate();
      workers = [];
    },

    run(pngs, onProgress) {
      return new Promise((resolve) => {
        const results = new Array<Uint8Array | undefined>(pngs.length);
        if (pngs.length === 0 || broken()) {
          resolve(results);
          return;
        }
        let next = 0;
        let done = 0;

        const finish = (id: number, result: Uint8Array | undefined): void => {
          results[id] = result;
          done++;
          onProgress?.(done, pngs.length);
          if (done === pngs.length) resolve(results);
        };

        // Keep one worker busy on one job at a time; hand it the next job when
        // it replies (or when its current job times out and it's replaced).
        const pump = (worker: Worker, slot: number): void => {
          if (next >= pngs.length) return;
          const id = next++;
          let settled = false;
          let partial: Uint8Array | undefined;

          const cleanup = (): void => {
            clearTimeout(timer);
            timers.delete(timer);
            worker.removeEventListener("message", onMessage);
            worker.removeEventListener("error", onError);
            worker.removeEventListener("messageerror", onMessageError);
          };
          const replaceAndContinue = (): void => {
            worker.terminate();
            if (disposed) return;
            const replacement = spawn();
            workers[slot] = replacement;
            pump(replacement, slot);
          };

          const onMessage = (e: MessageEvent<Reply>): void => {
            if (e.data.id !== id || settled) return;
            replied = true;
            if (e.data.partial === true) {
              partial = e.data.result;
              return;
            }
            settled = true;
            cleanup();
            finish(id, e.data.result);
            pump(worker, slot);
          };
          worker.addEventListener("message", onMessage);

          // error/messageerror used to be unhandled, so a wasm load failure
          // charged 12 s + a fresh spawn for every PNG (R3 apps #7).
          const onError = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            finish(id, partial);
            failures++;
            if (broken()) {
              while (next < pngs.length) finish(next++, undefined);
              return;
            }
            replaceAndContinue();
          };
          worker.addEventListener("error", onError);
          const onMessageError = onError;
          worker.addEventListener("messageerror", onMessageError);

          const timer = setTimeout(() => {
            timers.delete(timer);
            if (settled || disposed) return;
            settled = true;
            cleanup();
            finish(id, partial);
            replaceAndContinue();
          }, timeoutFor(pngs[id]!, level));
          timers.add(timer);

          // Do NOT transfer the input buffer — the VFS still holds it and needs
          // it intact when zopfli returns undefined (no shrink). Structured
          // clone copies it to the worker; the (fresh) result is transferred back.
          if (dead.has(worker)) onError();
          else worker.postMessage({ id, bytes: pngs[id], level });
        };

        workers.forEach((w, slot) => pump(w, slot));
      });
    },
  };
}

/** Reasonable pool size: leave a core for the UI, cap so we don't thrash. */
export function poolSize(): number {
  const cores = (globalThis.navigator?.hardwareConcurrency ?? 4) as number;
  return Math.max(1, Math.min(8, cores - 1));
}
