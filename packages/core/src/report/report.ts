import { safeReportText } from "../io/pathSafe.js";

export type ConversionStatus = "converted" | "approximated" | "skipped" | "error";

export interface ReportEntry {
  /** Pipeline stage that produced this entry, e.g. "textures", "items-2d". */
  stage: string;
  /** Source path or logical identifier in the Java pack. */
  source: string;
  status: ConversionStatus;
  /** Output path(s) in the Bedrock pack, when applicable. */
  outputs?: string[];
  /** Human-readable explanation, mandatory for approximated/skipped/error. */
  detail?: string;
}

/** Default per-stage entry cap; a hostile pack cannot blow up the report. */
export const MAX_REPORT_ENTRIES_PER_STAGE = 5000;

/**
 * Conversion report. Sanitises every source/detail/output at the sink
 * (architecture R5) so a pack path containing control characters or a multi-MB
 * string cannot corrupt the report or amplify memory, and caps entries per
 * stage with a trailing summary entry.
 */
export class ConversionReport {
  readonly entries: ReportEntry[] = [];
  private readonly perStage = new Map<string, number>();
  private readonly truncated = new Map<string, number>();

  add(entry: ReportEntry): void {
    const stage = safeReportText(entry.stage, 64);
    const count = this.perStage.get(stage) ?? 0;
    if (count >= MAX_REPORT_ENTRIES_PER_STAGE) {
      this.truncated.set(stage, (this.truncated.get(stage) ?? 0) + 1);
      return;
    }
    this.perStage.set(stage, count + 1);
    const clean: ReportEntry = {
      stage,
      source: safeReportText(entry.source, 300),
      status: entry.status,
    };
    if (entry.outputs !== undefined) clean.outputs = entry.outputs.map((o) => safeReportText(o, 300));
    if (entry.detail !== undefined) clean.detail = safeReportText(entry.detail, 1000);
    this.entries.push(clean);
  }

  converted(stage: string, source: string, outputs?: string[]): void {
    this.add({ stage, source, status: "converted", outputs });
  }

  approximated(stage: string, source: string, detail: string, outputs?: string[]): void {
    this.add({ stage, source, status: "approximated", detail, outputs });
  }

  skipped(stage: string, source: string, detail: string): void {
    this.add({ stage, source, status: "skipped", detail });
  }

  error(stage: string, source: string, detail: string): void {
    this.add({ stage, source, status: "error", detail });
  }

  /** Append the per-stage truncation summaries (called by toJSON). */
  private finalizeTruncated(): void {
    for (const [stage, dropped] of this.truncated) {
      this.entries.push({
        stage,
        source: `${dropped} more entr${dropped === 1 ? "y" : "ies"}`,
        status: "approximated",
        detail: `per-stage report cap of ${MAX_REPORT_ENTRIES_PER_STAGE} entries reached — remaining entries omitted`,
      });
    }
    this.truncated.clear();
  }

  toJSON(): {
    ok: boolean;
    summary: Record<ConversionStatus, number>;
    entries: ReportEntry[];
  } {
    this.finalizeTruncated();
    const summary: Record<ConversionStatus, number> = {
      converted: 0,
      approximated: 0,
      skipped: 0,
      error: 0,
    };
    for (const e of this.entries) summary[e.status]++;
    return { ok: summary.error === 0, summary, entries: this.entries };
  }
}
