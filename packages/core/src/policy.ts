/**
 * Resource policy (architecture R1): the single home for memory/entry caps.
 *
 * The values are unchanged from the pre-policy modules; modules re-export them
 * so existing imports keep working, while new code reads `ctx.limits` (or
 * `options.limits`) so hosts/tests can shrink caps without patching modules.
 * All caps are positive integers after resolution.
 */
export interface Limits {
  zipEntryBytes: number;
  zipArchiveBytes: number;
  zipEntries: number;
  tarBytes: number;
  tarEntries: number;
  tarMetadataBytes: number;
  pngDim: number;
  pngPixels: number;
  pngRawBytes: number;
  pngAncillaryBytes: number;
  textureCachePixels: number;
  atlasDim: number;
  atlasPixels: number;
  interpolatedPixels: number;
  encodeFlushPixels: number;
  encodePoolThreshold: number;
  configZipsMax: number;
  configZipBytes: number;
  yamlVisits: number;
  multipartParts: number;
  mcmapFrames: number;
  maxAnimationFrames: number;
  maxConfigZipBytesBrowser: number;
}

export const DEFAULT_LIMITS: Limits = {
  zipEntryBytes: 128 * 1024 * 1024,
  zipArchiveBytes: 512 * 1024 * 1024,
  zipEntries: 200_000,
  tarBytes: 256 * 1024 * 1024,
  tarEntries: 200_000,
  tarMetadataBytes: 16 * 1024,
  pngDim: 16_384,
  pngPixels: 32 * 1024 * 1024,
  pngRawBytes: 9 * 32 * 1024 * 1024 + 64 * 1024,
  pngAncillaryBytes: 4 * 1024 * 1024,
  textureCachePixels: 64 * 1024 * 1024,
  atlasDim: 4096,
  atlasPixels: 4096 * 4096,
  interpolatedPixels: 32 * 1024 * 1024,
  encodeFlushPixels: 32 * 1024 * 1024,
  encodePoolThreshold: 24,
  configZipsMax: 16,
  configZipBytes: 512 * 1024 * 1024,
  yamlVisits: 200_000,
  multipartParts: 4096,
  mcmapFrames: 4096,
  maxAnimationFrames: 2000,
  maxConfigZipBytesBrowser: 256 * 1024 * 1024,
};

/** Merge a caller-supplied partial policy over the defaults (invalid values ignored). */
export function resolveLimits(overrides?: Partial<Limits>): Limits {
  const out: Limits = { ...DEFAULT_LIMITS };
  if (overrides === undefined) return out;
  for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
    const value = overrides[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
      out[key] = Math.floor(value);
    }
  }
  return out;
}
