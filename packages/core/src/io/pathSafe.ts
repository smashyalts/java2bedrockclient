/**
 * Archive member/path validation. Every name that enters the pack (zip, tar,
 * or a stage's output) must be a clean relative path: no `..` segments, no
 * absolute or drive-prefixed names, no control characters, and nothing Windows
 * treats specially (reserved device names, trailing dots/spaces, `:` alternate
 * data streams, `<>|"?*`). This is the single guard behind the zip-slip family
 * (R-03/R-15/R-20/R2-20): downstream extractors of the emitted `.mcpack` trust
 * entry names, so an unsafe name must never reach the VirtualFs, let alone
 * `writeZip`.
 */

/** Longest archive member name accepted (ZIP allows 65,535 bytes). */
export const MAX_MEMBER_NAME_LENGTH = 4096;

/** Characters Windows forbids in a file name (control chars are checked too). */
// eslint-disable-next-line no-control-regex
const WINDOWS_FORBIDDEN = /[<>:"|?*\x00-\x1f\x7f]/;
/** Device base names Windows reserves (case-insensitive, before any dot). */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * True when a single path segment is safe to create on every platform the
 * emitted pack is extracted on. Rejects empty/`.`/`..`, trailing dots or
 * spaces (Win32 strips them, aliasing names), `:` (drive/ADS), other Windows
 * metacharacters, and reserved device basenames (CON, NUL, COM1, ...).
 */
function safeSegment(segment: string): boolean {
  if (segment === "" || segment === "." || segment === "..") return false;
  if (WINDOWS_FORBIDDEN.test(segment)) return false;
  if (segment.endsWith(".") || segment.endsWith(" ")) return false;
  // Windows resolves `CON`, `con.txt`, `CON .png` … to the device: compare the
  // part before the first dot after trimming trailing spaces.
  const base = segment.split(".")[0]!.replace(/ +$/, "");
  if (WINDOWS_DEVICE.test(base)) return false;
  return true;
}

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
    if (!safeSegment(segment)) return undefined;
    clean.push(segment);
  }
  if (clean.length === 0) return undefined;
  const joined = clean.join("/");
  // Re-check after dropping `.` segments: `./C:/evil` hid the drive prefix
  // from the raw-string check above (R2-20).
  if (joined.length > MAX_MEMBER_NAME_LENGTH || joined.startsWith("/") || /^[A-Za-z]:/.test(joined)) return undefined;
  return joined;
}

/**
 * True when an already-normalized (forward-slash) path is a clean relative
 * path: non-empty, no leading slash, no backslashes, no control characters,
 * no `.`/`..`/empty segments, no Windows-unsafe segments, and no drive prefix.
 */
export function isCleanRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_MEMBER_NAME_LENGTH) return false;
  if (path.startsWith("/") || path.includes("\\")) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(path)) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  for (const segment of path.split("/")) {
    if (!safeSegment(segment)) return false;
  }
  return true;
}

/**
 * Shorten and scrub attacker text before it is copied into the conversion
 * report. Archive member names can be tens of thousands of characters of
 * control bytes, which `JSON.stringify(…, null, 2)` turns into a 6× larger
 * `\u00XX` report (R2-08); every report source/reason goes through this.
 */
export function safeReportText(text: string, max = 300): string {
  // eslint-disable-next-line no-control-regex
  let out = text.replace(/[\x00-\x1f\x7f]/g, "?");
  if (out.length > max) out = `${out.slice(0, max)}… (+${out.length - max} chars)`;
  return out;
}
