import { createScanner } from "jsonc-parser";
import { parseLenientJson } from "./json.js";

/** SyntaxKind values of jsonc-parser (a const enum, so not importable here). */
const UNKNOWN = 16;
const EOF = 17;
const LINE_COMMENT = 12;
const BLOCK_COMMENT = 13;
const LINE_BREAK = 14;
const WHITESPACE = 15;

/**
 * JSON without whitespace and comments, every other token copied as written.
 *
 * Parsing and re-stringifying would be shorter code, but it is not lossless:
 * it rounds long numbers, moves integer-like keys to the front and drops
 * repeated keys. Returns undefined for text that is not JSON.
 */
export function minifyJsonText(text: string): string | undefined {
  const source = text.replace(/^\uFEFF/, "");
  if (parseLenientJson(source) === undefined) return undefined;
  const scanner = createScanner(source, false);
  let out = "";
  for (;;) {
    const kind = scanner.scan() as number;
    if (kind === EOF) return out;
    if (scanner.getTokenError() !== 0 || kind === UNKNOWN) return undefined;
    if (kind === LINE_COMMENT || kind === BLOCK_COMMENT || kind === LINE_BREAK || kind === WHITESPACE) continue;
    out += source.substr(scanner.getTokenOffset(), scanner.getTokenLength());
  }
}
