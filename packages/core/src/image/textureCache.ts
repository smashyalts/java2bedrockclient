import type { RgbaImage } from "./png.js";
import { DEFAULT_LIMITS } from "../policy.js";

/**
 * Minimal cache interface used by `decodeCached`. Two implementations: the
 * pipeline's budgeted {@link TextureCache} and throwaway Maps in tools/tests.
 */
export interface ImageCache {
  has(path: string): boolean;
  get(path: string): RgbaImage | undefined;
  set(path: string, image: RgbaImage | undefined): void;
}

/** Default cache budget: 64 Mpx of decoded RGBA (256 MB). */
export const DEFAULT_TEXTURE_CACHE_PIXELS = DEFAULT_LIMITS.textureCachePixels;

/**
 * LRU cache bounded by total decoded pixels. The old pipeline-wide Map held
 * every decoded texture for the whole conversion, so a handful of tiny solid
 * PNGs at the 32 Mpx per-image limit pinned gigabytes of RGBA (R2-04).
 *
 * Eviction only drops cache references: an image already returned to a caller
 * stays alive until that caller is done with it (e.g. while its atlas is being
 * built). `undefined` results (missing/corrupt textures) are cached for free so
 * repeated lookups do not re-attempt a failing decode.
 */
export class TextureCache implements ImageCache {
  private readonly map = new Map<string, RgbaImage | undefined>();
  private readonly pixelsOf = new Map<string, number>();
  private pixels = 0;

  constructor(private readonly maxPixels: number = DEFAULT_TEXTURE_CACHE_PIXELS) {}

  has(path: string): boolean {
    return this.map.has(path);
  }

  get(path: string): RgbaImage | undefined {
    if (!this.map.has(path)) return undefined;
    const value = this.map.get(path);
    if (value !== undefined) {
      // Touch: re-insert so Map iteration order is least- to most-recently used.
      this.map.delete(path);
      this.map.set(path, value);
    }
    return value;
  }

  set(path: string, image: RgbaImage | undefined): void {
    if (this.map.has(path)) {
      this.pixels -= this.pixelsOf.get(path) ?? 0;
      this.pixelsOf.delete(path);
      this.map.delete(path);
    }
    if (image === undefined) {
      this.map.set(path, undefined);
      return;
    }
    const pixels = image.width * image.height;
    // A single image above the whole budget is returned to its caller but not
    // retained; evicting everything to hold it would just thrash the cache.
    if (pixels > this.maxPixels) return;
    while (this.pixels + pixels > this.maxPixels) {
      const oldest = this.map.keys().next();
      if (oldest.done === true) break;
      this.pixels -= this.pixelsOf.get(oldest.value) ?? 0;
      this.pixelsOf.delete(oldest.value);
      this.map.delete(oldest.value);
    }
    this.map.set(path, image);
    this.pixelsOf.set(path, pixels);
    this.pixels += pixels;
  }

  /** Currently retained decoded pixels (for tests/diagnostics). */
  get retainedPixels(): number {
    return this.pixels;
  }
}
