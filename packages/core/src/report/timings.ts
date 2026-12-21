/**
 * Lightweight performance instrumentation. Per-stage durations come from the
 * pipeline loop; hot low-level ops (PNG encode/decode, atlas stitch, icon
 * render) report into a module-global sink so pure helpers don't have to
 * thread a context through every call.
 *
 * Per-stage timing is always exact (measured in the pipeline loop). The hot-op
 * sink assumes a single conversion in flight: it is accurate for the web worker
 * and CLI (one at a time). If a host runs several convertPack calls that
 * overlap at await points (e.g. concurrent API requests), hot-op costs may be
 * misattributed between them — output is never affected, only these metrics.
 * `begin()`/`finish()` bracket one conversion.
 */

// Resolve the clock once — timeOp runs thousands of times per conversion.
const now: () => number =
  typeof globalThis.performance?.now === "function"
    ? () => globalThis.performance.now()
    : () => Date.now();

export interface OpStat {
  count: number;
  totalMs: number;
}

export class Timings {
  readonly stages: { name: string; ms: number }[] = [];
  readonly ops = new Map<string, OpStat>();

  stage(name: string, ms: number): void {
    this.stages.push({ name, ms: Math.round(ms) });
  }

  record(category: string, ms: number): void {
    const stat = this.ops.get(category) ?? { count: 0, totalMs: 0 };
    stat.count++;
    stat.totalMs += ms;
    this.ops.set(category, stat);
  }

  toJSON(): {
    totalMs: number;
    stages: { name: string; ms: number }[];
    ops: { category: string; count: number; totalMs: number }[];
  } {
    return {
      totalMs: Math.round(this.stages.reduce((n, s) => n + s.ms, 0)),
      stages: this.stages,
      ops: [...this.ops.entries()]
        .map(([category, s]) => ({ category, count: s.count, totalMs: Math.round(s.totalMs) }))
        .sort((a, b) => b.totalMs - a.totalMs),
    };
  }
}

/** Active sink for the conversion in flight (see file header for the safety argument). */
let active: Timings | undefined;

export function beginTimings(timings: Timings): void {
  active = timings;
}

export function finishTimings(owner?: Timings): void {
  if (owner === undefined || active === owner) active = undefined;
}

/** Time a synchronous hot op into the active sink (no-op when instrumentation is off). */
export function timeOp<T>(category: string, fn: () => T): T {
  const sink = active;
  if (sink === undefined) return fn();
  const start = now();
  try {
    return fn();
  } finally {
    sink.record(category, now() - start);
  }
}

/** Time an async hot op into the active sink. */
export async function timeOpAsync<T>(category: string, fn: () => Promise<T>): Promise<T> {
  // Capture the sink before awaiting: another conversion can finish in the
  // meantime and clear the module global, and re-reading it in `finally`
  // turned a successful encode into a TypeError after the await.
  const sink = active;
  if (sink === undefined) return fn();
  const start = now();
  try {
    return await fn();
  } finally {
    sink.record(category, now() - start);
  }
}
