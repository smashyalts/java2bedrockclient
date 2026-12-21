/**
 * Archive member/path validation. Every name that enters the pack (zip, tar,
 * or a stage's output) must be a clean relative path: no `..` segments, no
 * absolute or drive-prefixed names, no control characters. This is the single
 * guard behind the zip-slip family (R-03/R-15): downstream extractors of the
 * emitted `.mcpack` trust entry names, so an unsafe name must never reach the
 * VirtualFs, let alone `writeZip`.
 */

/** Longest archive member name accepted (ZIP allows 65,535 bytes). */
export const MAX_MEMBER_NAME_LENGTH = 4096;

/**
 * Normalize an archive member name (backslashes → `/`, collapse `.`/empty
 * segments). Returns undefined when the name escapes the archive root or is
 * malformed — callers report the entry as failed instead of extracting it.
 */
export function sanitizeMemberName(raw: string): string | undefined {
  if (raw.length === 0 || raw.length > MAX_MEMBER_NAME_LENGTH) return undefined;
  // Control characters (including NUL) can truncate paths in native unzip
  // tools and never appear in a legitimate pack path.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(raw)) return undefined;
  const name = raw.replace(/\\/g, "/");
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return undefined;
  const clean: string[] = [];
  for (const segment of name.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return undefined;
    clean.push(segment);
  }
  return clean.length > 0 ? clean.join("/") : undefined;
}

/**
 * True when an already-normalized (forward-slash) path is a clean relative
 * path: non-empty, no leading slash, no backslashes, no control characters,
 * and no `.`/`..`/empty segments.
 */
export function isCleanRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_MEMBER_NAME_LENGTH) return false;
  if (path.startsWith("/") || path.includes("\\")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(path)) return false;
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
  }
  return true;
}
