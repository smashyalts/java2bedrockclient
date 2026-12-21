import type { ConversionContext, PipelineStage } from "../context.js";
import { parseResourceLocation } from "../../java/javaPack.js";

interface JavaSoundEntry {
  name: string;
  volume?: number;
  pitch?: number;
  stream?: boolean;
  weight?: number;
  type?: string;
  preload?: boolean;
  attenuation_distance?: number;
}

interface JavaSoundEvent {
  category?: string;
  subtitle?: string;
  replace?: boolean;
  sounds?: (string | JavaSoundEntry)[];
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
    /** Sound files referenced by at least one event (the optimizer drops the rest). */
    const referenced = new Set<string>();
    const copied: { from: string; to: string }[] = [];

    for (const ns of ctx.java.namespaces()) {
      // Copy sound files.
      const soundPrefix = `assets/${ns}/sounds/`;
      for (const path of ctx.java.list({ prefix: soundPrefix, suffix: ".ogg" })) {
        const rel = path.slice(soundPrefix.length);
        const out = `sounds/${ns}/${rel}`;
        const data = ctx.java.read(path);
        if (data !== undefined) {
          ctx.bedrock.write(out, data);
          copied.push({ from: path, to: out });
        }
      }

      const soundsJson = ctx.java.readJson<Record<string, JavaSoundEvent>>(`assets/${ns}/sounds.json`);
      if (soundsJson === undefined) continue;
      let definitionsAdded = 0;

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
          if (typeof def.subtitle === "string") {
            ctx.report.approximated("sounds", `assets/${ns}/sounds.json → ${eventId}`, "event subtitle has no Bedrock sound_definitions field — dropped");
          }
          if (def.replace === true) {
            ctx.report.approximated("sounds", `assets/${ns}/sounds.json → ${eventId}`, "replace:true merge semantics are not representable in Bedrock — event emitted standalone");
          }
          if (def.category === "voice") {
            ctx.report.approximated("sounds", `assets/${ns}/sounds.json → ${eventId}`, 'Java sound category "voice" mapped to closest Bedrock category "ui"');
          } else if (def.category !== undefined && def.category !== "" && !KNOWN_CATEGORIES.has(def.category)) {
            ctx.report.approximated("sounds", `assets/${ns}/sounds.json → ${eventId}`, `unknown Java sound category "${String(def.category).slice(0, 40)}" mapped to "neutral"`);
          }
          let droppedSoundFields = 0;
          const sounds = rawSounds.map((s) => {
            const entry = typeof s === "string" ? { name: s } : s;
            if (entry === null || typeof entry !== "object" || typeof entry.name !== "string") {
              ctx.report.approximated("sounds", `assets/${ns}/sounds.json → ${eventId}`, "sound entry without a name — skipped");
              return undefined;
            }
            const loc = parseResourceLocation(entry.name, ns);
            const outName = `sounds/${loc.namespace}/${loc.path}`;
            referenced.add(outName + ".ogg");
            if (entry.type === "event") {
              ctx.report.approximated("sounds", `assets/${ns}/sounds.json → ${eventId}`, `sound entry ${entry.name} is an event reference (type:event) — Bedrock only plays sound files`);
              return undefined;
            }
            if (entry.preload !== undefined || entry.attenuation_distance !== undefined) droppedSoundFields++;
            if (!ctx.java.has(`assets/${loc.namespace}/sounds/${loc.path}.ogg`)) {
              ctx.report.approximated(
                "sounds",
                `assets/${ns}/sounds.json → ${eventId}`,
                `references ${loc.namespace}:${loc.path} which is not in the pack (vanilla Java sound?) — will be silent on Bedrock`,
              );
            }
            return {
              name: outName,
              ...(entry.volume !== undefined ? { volume: entry.volume } : {}),
              ...(entry.pitch !== undefined ? { pitch: entry.pitch } : {}),
              ...(entry.stream !== undefined ? { stream: entry.stream } : {}),
              ...(typeof entry.weight === "number" ? { weight: entry.weight } : {}),
            };
          }).filter((s): s is NonNullable<typeof s> => s !== undefined);
          if (sounds.length === 0) continue;
          if (droppedSoundFields > 0) {
            ctx.report.approximated(
              "sounds",
              `assets/${ns}/sounds.json → ${eventId}`,
              `${droppedSoundFields} sound entry field(s) (preload / attenuation_distance) have no Bedrock sound_definitions equivalent — dropped`,
            );
          }
          Object.defineProperty(definitions, eventId, {
            value: {
              category: mapCategory(def.category),
              sounds,
            },
            enumerable: true,
            writable: true,
            configurable: true,
          });
          definitionsAdded++;
        } catch (err) {
          ctx.report.error("sounds", `assets/${ns}/sounds.json → ${event}`, err instanceof Error ? err.message : String(err));
        }
      }
      if (definitionsAdded > 0) {
        ctx.report.converted("sounds", `assets/${ns}/sounds.json`, ["sounds/sound_definitions.json"]);
      } else {
        ctx.report.skipped("sounds", `assets/${ns}/sounds.json`, "no convertible sound events");
      }
    }

    // Report file copies accurately: the optimizer deletes .ogg files no event
    // references, so claiming those converted was false (R3 stages F3-06).
    for (const file of copied) {
      if (referenced.has(file.to)) {
        ctx.report.converted("sounds", file.from, [file.to]);
      } else {
        ctx.report.skipped("sounds", file.from, "not referenced by any sounds.json event — omitted by the optimizer");
      }
    }

    if (Object.keys(definitions).length > 0) {
      ctx.bedrock.writeJson("sounds/sound_definitions.json", {
        format_version: "1.14.0",
        sound_definitions: definitions,
      });
    }
  },
};

const KNOWN_CATEGORIES = new Set(["master", "music", "record", "weather", "hostile", "neutral", "player", "block", "ambient", "voice"]);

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
