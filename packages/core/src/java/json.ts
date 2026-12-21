import { parseTree, type Node, type ParseError } from "jsonc-parser";

/**
 * Parse JSON the fast, spec-compliant way first: native `JSON.parse` preserves
 * a literal `"__proto__"` key as an own data property and is several times
 * faster on the large files packs ship. Only text native JSON rejects
 * (comments, trailing commas) falls through to jsonc-parser.
 */
function parseNative(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Maximum nesting accepted by the JSONC tree converter. */
const MAX_JSONC_DEPTH = 512;

/**
 * Convert a jsonc-parser syntax tree to a value, defining properties with
 * `Object.defineProperty`. jsonc-parser's own `parse` assigns object keys with
 * `obj[key] = value`, so a literal `"__proto__"` in JSONC (comments / trailing
 * commas) became the object's prototype and vanished from output (R3-F13).
 */
function treeValue(node: Node, depth: number): unknown {
  if (depth > MAX_JSONC_DEPTH) throw new RangeError("JSON nesting too deep");
  switch (node.type) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const prop of node.children ?? []) {
        if (prop.type !== "property" || prop.children === undefined || prop.children.length < 2) continue;
        const keyNode = prop.children[0]!;
        if (typeof keyNode.value !== "string") continue;
        Object.defineProperty(out, keyNode.value, {
          value: treeValue(prop.children[1]!, depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    case "array":
      return (node.children ?? []).map((child) => treeValue(child, depth + 1));
    case "null":
      return null;
    case "string":
    case "number":
    case "boolean":
      return node.value;
    default:
      return undefined;
  }
}

function parseJsonc<T>(text: string, strict: boolean): T | undefined {
  const errors: ParseError[] = [];
  let root: Node | undefined;
  try {
    root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false }) as Node | undefined;
  } catch {
    // ~100k nested brackets can overflow the stack: unparseable, not fatal.
    return undefined;
  }
  if (root === undefined) return undefined;
  if (strict && errors.length > 0) return undefined;
  try {
    return treeValue(root, 0) as T;
  } catch {
    return undefined;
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
  return parseJsonc<T>(clean, false);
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
  return parseJsonc<T>(clean, true);
}
