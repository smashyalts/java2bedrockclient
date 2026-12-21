/**
 * Helpers for records keyed by pack/plugin-controlled strings. A plain
 * `{}` inherits Object.prototype, so `table["constructor"]` returns the
 * `Object` function instead of undefined — lookups then produce bogus paths,
 * mappings or TypeErrors. Every pack-keyed record read or built by the
 * converter goes through one of these.
 */

/** Own-property lookup that never walks Object.prototype. */
export function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** Shallow copy of a record onto a null-prototype object (safe to index). */
export function nullProtoRecord<T>(record: Record<string, T> | undefined): Record<string, T> {
  const out = Object.create(null) as Record<string, T>;
  if (record !== undefined) {
    for (const key of Object.keys(record)) {
      Object.defineProperty(out, key, {
        value: record[key]!,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** Null-prototype record keeping only string-valued entries. */
export function stringRecord(record: unknown): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (record === null || typeof record !== "object") return out;
  for (const key of Object.keys(record as Record<string, unknown>)) {
    const value = (record as Record<string, unknown>)[key];
    if (typeof value === "string") {
      Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return out;
}

/** Null-prototype record keeping only finite-number entries. */
export function numberRecord(record: unknown): Record<string, number> {
  const out = Object.create(null) as Record<string, number>;
  if (record === null || typeof record !== "object") return out;
  for (const key of Object.keys(record as Record<string, unknown>)) {
    const value = (record as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return out;
}

/** Null-prototype copy keeping string values and simple `{asset, slot}` objects. */
export function equippableRecord(record: unknown): Record<string, { asset: string; slot: string }> {
  const out = Object.create(null) as Record<string, { asset: string; slot: string }>;
  if (record === null || typeof record !== "object") return out;
  for (const key of Object.keys(record as Record<string, unknown>)) {
    const value = (record as Record<string, unknown>)[key];
    if (value === null || typeof value !== "object") continue;
    const { asset, slot } = value as { asset?: unknown; slot?: unknown };
    if (typeof asset !== "string" || typeof slot !== "string") continue;
    Object.defineProperty(out, key, {
      value: { asset, slot },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Prefix used for names Windows reserves as devices (CON, NUL, COM1, …). */
export function avoidWindowsDeviceName(name: string): string {
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name) ? `_${name}` : name;
}
