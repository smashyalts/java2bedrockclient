/**
 * Frame durations are whole ticks in both Java and Bedrock, but packs in the
 * wild declare fractional ones (ItemsAdder writes `"frametime": 2.1`). A
 * fractional value flows straight into frame-count arithmetic and produces
 * non-integer array lengths, so normalize it once at every read site.
 */
export function frameTicks(value: unknown): number {
  // Accept a numeric string too ("frametime": "3"). Number.isFinite does not
  // coerce, so those used to fall through to 1 and play the whole animation at
  // 20 fps regardless of the pack's intent — the same class of non-conforming
  // value this helper exists for.
  const n = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) return 1;
  // Clamp absurd per-frame durations (a 10^9-tick frame is 1.5 years, and the
  // interpolated timeline expands one entry per tick — a crafted mcmeta could
  // otherwise request unbounded work from a tiny file).
  return Math.min(MAX_FRAME_TICKS, Math.max(1, Math.round(n)));
}

/** Upper bound for one frame's duration in ticks (50 s at 20 tps). */
export const MAX_FRAME_TICKS = 1000;
