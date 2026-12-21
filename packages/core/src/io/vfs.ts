import { isCleanRelativePath } from "./pathSafe.js";

/** Optional provenance metadata for a written file (architecture R8). */
export interface WriteMeta {
  origin?: "generated" | "passthrough" | "merged";
  stage?: string;
}

/**
 * Minimal in-memory virtual filesystem. Paths are forward-slash, no leading slash.
 * Used for both the parsed Java pack and the Bedrock pack being built, so the
 * core stays independent of Node/browser filesystem APIs.
 */
export class VirtualFs {
  private files = new Map<string, Uint8Array>();
  private origins = new Map<string, WriteMeta>();
  private sortedPaths: string[] | null = null;
  private readonly decoder = new TextDecoder("utf-8");
  private readonly encoder = new TextEncoder();

  /**
   * When true, {@link writeJson} always emits compact JSON regardless of its
   * `pretty` argument — the pack-optimization switch, so every stage's JSON
   * (geometry, attachables, animations, …) is minified, not just the packaging
   * stage's. Off by default so the Java-side VFS and un-optimized runs stay
   * readable.
   */
  constructor(private minifyJson = false) {}

  private invalidate(): void {
    this.sortedPaths = null;
  }

  static normalize(path: string): string {
    return path.replace(/\\/g, "/").replace(/^\/+/, "");
  }

  has(path: string): boolean {
    return this.files.has(VirtualFs.normalize(path));
  }

  read(path: string): Uint8Array | undefined {
    return this.files.get(VirtualFs.normalize(path));
  }

  readText(path: string): string | undefined {
    const data = this.read(path);
    if (data === undefined) return undefined;
    return this.decoder.decode(data);
  }

  write(path: string, data: Uint8Array, meta?: WriteMeta): void {
    const key = VirtualFs.normalize(path);
    // Every path that enters the pack has to be a clean relative path — the
    // emitted archive is extracted by third-party tools that trust entry
    // names, so a `..` segment (or absolute/control-char name) must fail here
    // rather than ship in a `.mcpack` (R-03/R-15).
    if (!isCleanRelativePath(key)) throw new Error(`unsafe pack path: ${JSON.stringify(path)}`);
    // Only a NEW key changes the sorted path set. Stages routinely overwrite
    // paths they just enumerated (the optimizer re-encoding textures in place),
    // and invalidating there forced a full re-sort of every path in the pack on
    // the next list().
    if (!this.files.has(key)) this.invalidate();
    this.files.set(key, data);
    if (meta !== undefined) this.origins.set(key, meta);
    else this.origins.delete(key);
  }

  /** Provenance of a written file, when a stage tagged it (R8). */
  originOf(path: string): WriteMeta | undefined {
    return this.origins.get(VirtualFs.normalize(path));
  }

  writeText(path: string, text: string, meta?: WriteMeta): void {
    this.write(path, this.encoder.encode(text), meta);
  }

  writeJson(path: string, value: unknown, pretty = true, meta?: WriteMeta): void {
    const indent = this.minifyJson ? undefined : pretty ? 2 : undefined;
    this.writeText(path, JSON.stringify(value, null, indent), meta);
  }

  delete(path: string): boolean {
    const key = VirtualFs.normalize(path);
    this.origins.delete(key);
    const deleted = this.files.delete(key);
    if (deleted) this.invalidate();
    return deleted;
  }

  /** All paths, optionally filtered by prefix and/or suffix. */
  list(options?: { prefix?: string; suffix?: string }): string[] {
    const prefix = options?.prefix ? VirtualFs.normalize(options.prefix) : undefined;
    const suffix = options?.suffix;
    if (this.sortedPaths === null) {
      this.sortedPaths = [...this.files.keys()].sort();
    }
    if (prefix === undefined && suffix === undefined) return [...this.sortedPaths];
    const out: string[] = [];
    for (const path of this.sortedPaths) {
      if (prefix !== undefined && !path.startsWith(prefix)) continue;
      if (suffix !== undefined && !path.endsWith(suffix)) continue;
      out.push(path);
    }
    return out;
  }

  get size(): number {
    return this.files.size;
  }

  entries(): IterableIterator<[string, Uint8Array]> {
    return this.files.entries();
  }
}
