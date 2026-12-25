import { Gunzip, Inflate, inflateSync, Unzlib } from "fflate";

/**
 * Bounded decompression. A deflate stream can expand ~1032:1 (20 MB of zeros
 * fits in 20 KB), so a tiny upload could otherwise allocate gigabytes inside
 * `inflateSync`/`gunzipSync`/`unzlibSync` (R-01). These helpers stream the
 * compressed input in small chunks and abort the moment output passes the
 * budget: fflate only emits incrementally when it is fed incrementally.
 */

export class DecompressionLimitError extends Error {
  constructor(what: string, limit: number) {
    super(`${what} exceeds the ${limit} byte decompression limit`);
    this.name = "DecompressionLimitError";
  }
}

/** Compressed bytes fed per push: 1 KiB in yields ~64–260 KiB output chunks. */
const INPUT_CHUNK = 1024;

interface StreamLike {
  ondata: ((chunk: Uint8Array, final: boolean) => void) | undefined;
  push(chunk: Uint8Array, final?: boolean): void;
}

function runStream(make: () => StreamLike, data: Uint8Array, maxBytes: number, what: string): Uint8Array {
  if (maxBytes <= 0) throw new DecompressionLimitError(what, Math.max(0, maxBytes));
  const stream = make();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  stream.ondata = (chunk) => {
    if (exceeded || chunk.length === 0) return;
    total += chunk.length;
    if (total > maxBytes) {
      exceeded = true;
      throw new DecompressionLimitError(what, maxBytes);
    }
    // fflate reuses its internal output buffer, so keep a copy.
    chunks.push(chunk.slice());
  };
  try {
    if (data.length <= INPUT_CHUNK) {
      stream.push(data, true);
    } else {
      for (let i = 0; i < data.length; i += INPUT_CHUNK) {
        const end = Math.min(i + INPUT_CHUNK, data.length);
        stream.push(data.subarray(i, end), end === data.length);
      }
    }
  } catch (err) {
    if (exceeded) throw new DecompressionLimitError(what, maxBytes);
    throw err;
  }
  if (exceeded) throw new DecompressionLimitError(what, maxBytes);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Inflate a raw deflate stream (ZIP method 8), refusing output over `maxBytes`. */
export function inflateRawBounded(data: Uint8Array, maxBytes: number, what: string): Uint8Array {
  return runStream(() => new Inflate() as unknown as StreamLike, data, maxBytes, what);
}

/** Longest input for {@link inflateRawExact}: it can cost 1032 output bytes per input byte before it gives up. */
export const MAX_EXACT_INPUT = 64 * 1024;

/**
 * Inflate a short raw deflate stream that should give exactly `size` bytes, or
 * undefined when it does not or is damaged. Only for up to
 * {@link MAX_EXACT_INPUT} bytes of input.
 *
 * The streaming inflater allocates 128 KB or more per stream, which for the
 * thousands of tiny files in a pack costs more than inflating them. This one
 * writes into a buffer of the promised size and never allocates beyond it.
 */
export function inflateRawExact(data: Uint8Array, size: number): Uint8Array | undefined {
  if (data.length > MAX_EXACT_INPUT || size > data.length * 1032) return undefined;
  try {
    // One spare byte tells output that is too long from output that fits.
    const out = inflateSync(data, { out: new Uint8Array(size + 1) });
    return out.length === size ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Gunzip a gzip stream, refusing output over `maxBytes`. */
export function gunzipBounded(data: Uint8Array, maxBytes: number, what: string): Uint8Array {
  return runStream(() => new Gunzip() as unknown as StreamLike, data, maxBytes, what);
}

/** Inflate a zlib stream (PNG IDAT, …), refusing output over `maxBytes`. */
export function unzlibBounded(data: Uint8Array, maxBytes: number, what: string): Uint8Array {
  return runStream(() => new Unzlib() as unknown as StreamLike, data, maxBytes, what);
}
