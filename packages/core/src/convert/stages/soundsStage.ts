import type { ConversionContext, PipelineStage } from "../context.js";
import { parseResourceLocation } from "../../java/javaPack.js";

interface JavaSoundEvent {
  category?: string;
  subtitle?: string;
  replace?: boolean;
  sounds?: (string | { name: string; volume?: number; pitch?: number; stream?: boolean })[];
}

/**
 * Converts sounds.json → sound_definitions.json and copies .ogg files.
 * Sound event identifiers keep their Java namespace, so server-side
 * playsound commands pass through Geyser unchanged.
 */
export const soundsStage: PipelineStage = {
  name: "sounds",
  run(ctx: ConversionContext): void {
    // Null prototype + defineProperty: an event literally named "__proto__"
    // used to vanish (or replace the map's prototype) on assignment.
    const definitions: Record<string, object> = Object.create(null) as Record<string, object>;

    for (const ns of ctx.java.namespaces()) {
      // Copy sound files.
      const soundPrefix = `assets/${ns}/sounds/`;
      for (const path of ctx.java.list({ prefix: soundPrefix, suffix: ".ogg" })) {
        const rel = path.slice(soundPrefix.length);
        const out = `sounds/${ns}/${rel}`;
        const data = ctx.java.read(path);
        if (data !== undefined) {
          ctx.bedrock.write(out, data);
          ctx.report.converted("sounds", path, [out]);
        }
      }

      const soundsJson = ctx.java.readJson<Record<string, JavaSoundEvent>>(`assets/${ns}/sounds.json`);
      if (soundsJson === undefined) continue;

      for (const [event, def] of Object.entries(soundsJson)) {
        // Per-record isolation: one malformed event (null def, non-array
        // sounds, non-string entry name) used to throw out of the stage and
        // discard every already-collected sound definition (R-27).
        try {
          if (def === null || typeof def !== "object") {
            ctx.report.error("sounds", `assets/${ns}/sounds.json → ${event}`, "sound event is not an object — skipped");
            continue;
          }
          const rawSounds = def.sounds ?? [];
          if (!Array.isArray(rawSounds)) {
            ctx.report.error("sounds", `assets/${ns}/sounds.json → ${event}`, "\"sounds\" is not a list — skipped");
            continue;
          }
          const eventId = ns === "minecraft" ? event : `${ns}:${event}`;
          const sounds = rawSounds.map((s) => {
            const entry = typeof s === "string" ? { name: s } : s;
            if (entry === null || typeof entry !== "object" || typeof entry.name !== "string") {
              ctx.report.approximated("sounds", `assets/${ns}/sounds.json → ${eventId}`, "sound entry without a name — skipped");
              return undefined;
            }
            const loc = parseResourceLocation(entry.name, ns);
            if (!ctx.java.has(`assets/${loc.namespace}/sounds/${loc.path}.ogg`)) {
              ctx.report.approximated(
                "sounds",
                `assets/${ns}/sounds.json → ${eventId}`,
                `references ${loc.namespace}:${loc.path} which is not in the pack (vanilla Java sound?) — will be silent on Bedrock`,
              );
            }
            return {
              name: `sounds/${loc.namespace}/${loc.path}`,
              ...(entry.volume !== undefined ? { volume: entry.volume } : {}),
              ...(entry.pitch !== undefined ? { pitch: entry.pitch } : {}),
              ...(entry.stream !== undefined ? { stream: entry.stream } : {}),
            };
          }).filter((s): s is NonNullable<typeof s> => s !== undefined);
          if (sounds.length === 0) continue;
          Object.defineProperty(definitions, eventId, {
            value: {
              category: mapCategory(def.category),
              sounds,
            },
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } catch (err) {
          ctx.report.error("sounds", `assets/${ns}/sounds.json → ${event}`, err instanceof Error ? err.message : String(err));
        }
      }
      ctx.report.converted("sounds", `assets/${ns}/sounds.json`, ["sounds/sound_definitions.json"]);
    }

    if (Object.keys(definitions).length > 0) {
      ctx.bedrock.writeJson("sounds/sound_definitions.json", {
        format_version: "1.14.0",
        sound_definitions: definitions,
      });
    }
  },
};

function mapCategory(category: string | undefined): string {
  switch (category) {
    case "master": return "master";
    case "music": return "music";
    case "record": return "record";
    case "weather": return "weather";
    case "hostile": return "hostile";
    case "neutral": return "neutral";
    case "player": return "player";
    case "block": return "block";
    case "ambient": return "ambient";
    case "voice": return "ui"; // closest Bedrock category
    default: return "neutral";
  }
}
