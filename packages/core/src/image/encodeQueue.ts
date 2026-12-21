import { encodePng, type RgbaImage } from "./png.js";
import type { PngEncoder } from "../convert/context.js";

export interface EncodeJob {
  path: string;
  image: RgbaImage;
}

export interface EncodeQueueOptions {
  encoder?: PngEncoder;
  poolThreshold: number;
  flushPixels: number;
  write: (path: string, bytes: Uint8Array) => void;
  onError: (path: string, message: string) => void;
}

export interface PngEncodeQueue {
  enqueue(job: EncodeJob): Promise<void>;
  flush(): Promise<void>;
}

/**
 * Shared deferred PNG encode queue (architecture R3). Geometry and items
 * stages used to carry identical copies of this logic; one implementation
 * keeps both failure-safe (a rejected/short pool result falls back to
 * in-process encoding instead of losing images) and bounds queued RGBA by
 * `flushPixels`.
 */
export function createEncodeQueue(options: EncodeQueueOptions): PngEncodeQueue {
  let jobs: EncodeJob[] = [];
  let queuedPixels = 0;
  // A batch flushed by the pixel budget can hold just one huge atlas, far
  // below poolThreshold. Once that budget path uses the pool, keep using it
  // for later flushes too; the threshold only spares a small pack from
  // spawning the pool at all.
  let pooled = false;

  const flush = async (): Promise<void> => {
    if (jobs.length === 0) return;
    const batch = jobs;
    jobs = [];
    queuedPixels = 0;
    let pngs: (Uint8Array | undefined)[] | undefined;
    if (options.encoder !== undefined && (pooled || batch.length >= options.poolThreshold)) {
      pooled = true;
      try {
        pngs = await options.encoder.encode(batch.map((j) => j.image));
      } catch (err) {
        options.onError("png encode pool", err instanceof Error ? err.message : String(err));
        pngs = undefined;
      }
    }
    for (let i = 0; i < batch.length; i++) {
      const job = batch[i]!;
      let bytes = pngs?.[i];
      if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
        try {
          bytes = encodePng(job.image);
        } catch (err) {
          options.onError(job.path, `PNG encode failed: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
      }
      options.write(job.path, bytes);
    }
  };

  return {
    async enqueue(job: EncodeJob): Promise<void> {
      jobs.push(job);
      queuedPixels += job.image.width * job.image.height;
      if (queuedPixels >= options.flushPixels) await flush();
    },
    flush,
  };
}
