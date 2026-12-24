export function ProgressView({
  stage,
  done,
  total,
  fileName,
  action = "Converting",
  onCancel,
}: {
  stage: string;
  done: number;
  total: number;
  fileName: string;
  /** What is being done to the file, e.g. "Optimizing". */
  action?: string;
  onCancel?: () => void;
}) {
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div
      style={{
        background: "var(--panel)",
        border: "1px solid var(--border)",
        borderRadius: 16,
        padding: 32,
      }}
    >
      <div style={{ fontWeight: 600, marginBottom: 4 }}>{action} {fileName}…</div>
      <div style={{ color: "var(--muted)", marginBottom: 16 }}>
        Stage: {stage} ({done}/{total})
      </div>
      <div style={{ background: "var(--bg)", borderRadius: 6, height: 10, overflow: "hidden" }}>
        <div
          style={{
            width: `${pct}%`,
            height: "100%",
            background: "var(--accent)",
            transition: "width 0.1s ease",
          }}
        />
      </div>
      {onCancel && (
        <button
          onClick={onCancel}
          style={{
            marginTop: 16,
            background: "transparent",
            color: "var(--muted)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: "8px 16px",
            fontSize: 13,
            cursor: "pointer",
          }}
        >
          Cancel
        </button>
      )}
    </div>
  );
}
