import { parse, type ParseError } from "jsonc-parser";

/**
 * Parse JSON the fast, spec-compliant way first: native `JSON.parse` preserves
 * a literal `"__proto__"` key as an own data property (jsonc-parser assigned it
 * through the prototype setter and silently dropped it — R2-25) and is several
 * times faster on the large files packs ship. Only text native JSON rejects
 * (comments, trailing commas) falls through to jsonc-parser.
 */
function parseNative(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * Lenient JSON parse: tolerates comments, trailing commas, and BOM — all of
 * which appear in real-world resource packs. Returns undefined on fatal errors.
 */
export function parseLenientJson<T = unknown>(text: string): T | undefined {
  const clean = text.replace(/^﻿/, "");
  const native = parseNative(clean);
  if (native.ok) return native.value as T;
  const errors: ParseError[] = [];
  let result: T | undefined;
  try {
    result = parse(clean, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    }) as T | undefined;
  } catch {
    // jsonc-parser is recursive: ~100k nested brackets overflow the stack and
    // throw RangeError. A malformed upload must read as "unparseable", never
    // as an exception escaping a pre-stage parser (R2-28).
    return undefined;
  }
  // jsonc-parser recovers from most errors; only bail if nothing was parsed.
  if (result === undefined && errors.length > 0) return undefined;
  return result;
}

/**
 * Strict variant: returns undefined if the document needed *any* recovery.
 *
 * {@link parseLenientJson} deliberately salvages what it can, which is right
 * when a stage only wants to read a file. It is wrong when the parsed value is
 * about to be re-serialised over the original, because the salvage silently
 * becomes the new content — a truncated `{"a.hit":{"sounds":[` is "recovered"
 * to `{"a.hit":{"sounds":[]}}`, turning a broken file into a valid file that
 * has lost its data. Comments and trailing commas are still accepted: those are
 * normal in hand-written pack JSON and are not damage.
 */
export function parseStrictJson<T = unknown>(text: string): T | undefined {
  const clean = text.replace(/^﻿/, "");
  const native = parseNative(clean);
  if (native.ok) return native.value as T;
  const errors: ParseError[] = [];
  let result: T | undefined;
  try {
    result = parse(clean, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    }) as T | undefined;
  } catch {
    return undefined; // stack-overflowing nesting is unparseable, not fatal (R2-28)
  }
  if (errors.length > 0) return undefined;
  return result;
}
