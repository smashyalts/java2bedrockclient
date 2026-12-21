import type { ConversionContext, PipelineStage } from "../context.js";
import { parseLenientJson } from "../../java/json.js";
import { VANILLA_LANG_KEYS } from "../../data/vanillaLangKeys.js";

/**
 * Converts Java lang JSON files into Bedrock .lang files.
 * Java locale codes are lowercase (en_us); Bedrock uses xx_XX.
 * Custom translation keys pass through 1:1 (Geyser sends them verbatim).
 * Vanilla keys are kept and also emitted under their Bedrock key when a
 * verified rename exists (Bedrock's `item.diamond_sword.name` /
 * `tile.log.oak.name` vs Java's `item.minecraft.diamond_sword` /
 * `block.minecraft.oak_log`).
 */
export const langStage: PipelineStage = {
  name: "lang",
  run(ctx: ConversionContext): void {
    // locale → merged key/value map (across namespaces).
    const locales = new Map<string, Map<string, string>>();

    for (const ns of ctx.java.namespaces()) {
      const prefix = `assets/${ns}/lang/`;
      for (const path of ctx.java.list({ prefix, suffix: ".json" })) {
        const code = path.slice(prefix.length, -".json".length);
        const entries = parseLenientJson<Record<string, string>>(ctx.java.readText(path) ?? "");
        if (entries === undefined) {
          ctx.report.error("lang", path, "could not parse lang file");
          continue;
        }
        const bedrockCode = toBedrockLocale(code);
        const map = locales.get(bedrockCode) ?? new Map<string, string>();
        let remapped = 0;
        let skippedKeys = 0;
        for (const [key, value] of Object.entries(entries)) {
          if (typeof value !== "string") continue;
          // A .lang entry is `key=value` per line: a key containing control
          // characters or `=` would end the line and inject fabricated entries
          // (R2-18). Drop it and say so.
          // eslint-disable-next-line no-control-regex
          if (/[\x00-\x1f\x7f=]/.test(key)) {
            skippedKeys++;
            continue;
          }
          map.set(key, value);
          if (Object.hasOwn(VANILLA_LANG_KEYS, key)) {
            const target = VANILLA_LANG_KEYS[key]!;
            if (!map.has(target)) {
              map.set(target, value);
              remapped++;
            }
          }
        }
        locales.set(bedrockCode, map);
        ctx.report.converted("lang", path, [
          `texts/${bedrockCode}.lang`,
          ...(remapped > 0 ? [`${remapped} vanilla key(s) also written under their Bedrock key`] : []),
        ]);
        if (skippedKeys > 0) {
          ctx.report.approximated(
            "lang",
            path,
            `${skippedKeys} translation key(s) containing control characters or "=" skipped — they cannot be represented in .lang format`,
          );
        }
      }
    }

    if (locales.size === 0) return;

    for (const [code, entries] of locales) {
      const lines: string[] = [];
      for (const [key, value] of entries) {
        // Java positional args (%1$s, %2$d, %3$f, …) → Bedrock's %1 / %2 syntax;
        // .lang format: key=value, newlines escaped.
        const converted = value
          .replace(/%(\d+)\$[sdefgxXcboh]/g, "%$1")
          // A .lang entry is one line, so a real newline becomes the escape
          // sequence \n. NOT "%1": that is a positional parameter reference, so
          // the client would substitute an argument in place of the line break
          // (and reuse the same one when a converted %1$s is already present).
          .replace(/\r?\n/g, "\\n")
          // A lone CR is a line break to some parsers; escape it too.
          .replace(/\r/g, "\\n");
        lines.push(`${key}=${converted}`);
      }
      ctx.bedrock.writeText(`texts/${code}.lang`, lines.join("\n") + "\n");
    }
    ctx.bedrock.writeJson("texts/languages.json", [...locales.keys()].sort());
  },
};

function toBedrockLocale(code: string): string {
  const parts = code.toLowerCase().split("_");
  if (parts.length === 2) return `${parts[0]}_${parts[1]!.toUpperCase()}`;
  return code;
}
