import { useRef, useState } from "react";
import { proxy, transfer } from "comlink";
import type { OptimizeCount, OptimizeJavaResult } from "@geyser-converter/core";
import { buttonStyle } from "../App.js";
import { useConverterWorker } from "../useConverterWorker.js";
import { DropZone } from "./DropZone.js";
import { ProgressView } from "./ProgressView.js";
import { download } from "./ResultView.js";

type Phase =
  | { kind: "idle"; error?: string }
  | { kind: "running"; stage: string; done: number; total: number }
  | { kind: "done"; result: OptimizeJavaResult; sha1: string | undefined };

/** Shrinks a Java resource pack without changing what players see or hear. */
export function JavaOptimizer() {
  const [files, setFiles] = useState<File[]>([]);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const { run, cancel } = useConverterWorker();
  /** Bumped on cancel so a run the user dismissed cannot update the screen. */
  const runId = useRef(0);
  const file = files[0];

  const start = async (pack: File): Promise<void> => {
    const myRun = runId.current;
    const update = (next: Phase): void => {
      if (runId.current === myRun) setPhase(next);
    };
    update({ kind: "running", stage: "reading file", done: 0, total: 1 });
    try {
      const bytes = new Uint8Array(await pack.arrayBuffer());
      if (runId.current !== myRun) return;
      const result = await run((api) =>
        api.optimizeJava(
          transfer(bytes, [bytes.buffer]),
          proxy((stage: string, done: number, total: number) => update({ kind: "running", stage, done, total })),
        ),
      );
      update({ kind: "done", result, sha1: await sha1Hex(result.zip) });
    } catch (err) {
      update({ kind: "idle", error: err instanceof Error ? err.message : String(err) });
    }
  };

  if (phase.kind === "running") {
    return (
      <ProgressView
        action="Optimizing"
        stage={phase.stage}
        done={phase.done}
        total={phase.total}
        fileName={file?.name ?? "pack"}
        onCancel={() => {
          runId.current++;
          cancel();
          setPhase({ kind: "idle" });
        }}
      />
    );
  }

  if (phase.kind === "done") {
    return (
      <OptimizeResult
        result={phase.result}
        sha1={phase.sha1}
        name={`${(file?.name ?? "pack").replace(/\.zip$/i, "")}-optimized.zip`}
        onReset={() => {
          setFiles([]);
          setPhase({ kind: "idle" });
        }}
      />
    );
  }

  return (
    <>
      <p style={{ color: "var(--muted)", fontSize: 14, lineHeight: 1.6, margin: "0 0 16px" }}>
        Makes a Java pack smaller for the players who download it. Every pixel, sound and JSON value stays the
        same, and no file is renamed, so it is a drop-in replacement for the pack you upload here.
      </p>
      <DropZone onFiles={setFiles} selected={files} single />
      {phase.error !== undefined && (
        <p style={{ color: "var(--err)", fontSize: 13 }}>Could not optimize this pack: {phase.error}</p>
      )}
      <div style={{ textAlign: "center", marginTop: 20 }}>
        <button
          onClick={() => {
            if (file !== undefined) void start(file);
          }}
          disabled={file === undefined}
          style={{
            ...buttonStyle,
            padding: "14px 36px",
            fontSize: 17,
            opacity: file === undefined ? 0.45 : 1,
            cursor: file === undefined ? "not-allowed" : "pointer",
          }}
        >
          Optimize pack
        </button>
      </div>
    </>
  );
}

function OptimizeResult({
  result,
  sha1,
  name,
  onReset,
}: {
  result: OptimizeJavaResult;
  sha1: string | undefined;
  name: string;
  onReset: () => void;
}) {
  const { report } = result;
  const { bytesBefore, bytesAfter, unreadable, removed } = report;
  const rows: [string, OptimizeCount][] = [
    ["Textures", report.images],
    ["JSON", report.json],
    ["Sounds", report.sounds],
  ];
  const smaller = bytesAfter < bytesBefore;
  return (
    <div style={{ background: "var(--panel)", border: "1px solid var(--border)", borderRadius: 16, padding: 24 }}>
      <h2 style={{ marginTop: 0 }}>
        {smaller ? `${percentSaved(bytesBefore, bytesAfter)} smaller` : "Already as small as we can make it"}
      </h2>
      <p style={{ color: "var(--muted)", marginTop: -6 }}>
        {formatSize(bytesBefore)} → {formatSize(bytesAfter)}
        {!smaller && ". Keep using your original file."}
      </p>

      {unreadable.length > 0 && (
        <div style={{ border: "1px solid var(--warn)", borderRadius: 12, padding: 16, marginBottom: 16, fontSize: 13 }}>
          <strong style={{ color: "var(--warn)" }}>
            {unreadable.length} {unreadable.length === 1 ? "file" : "files"} could not be read and{" "}
            {unreadable.length === 1 ? "is" : "are"} missing from the optimized pack
          </strong>
          <p style={{ color: "var(--muted)", margin: "6px 0 0" }}>
            This happens with packs that were protected against extraction. Run the optimizer on the pack from before
            that step instead. First affected: {unreadable.slice(0, 3).map((f) => f.name).join(", ")}
          </p>
        </div>
      )}

      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13, marginBottom: 16 }}>
        <thead>
          <tr style={{ textAlign: "left", color: "var(--muted)" }}>
            <th style={cellStyle}>Files</th>
            <th style={cellStyle}>Made smaller</th>
            <th style={cellStyle}>Before zipping</th>
          </tr>
        </thead>
        <tbody>
          {rows
            .filter(([, count]) => count.files > 0)
            .map(([label, count]) => (
              <tr key={label} style={{ borderTop: "1px solid var(--border)" }}>
                <td style={cellStyle}>{label}</td>
                <td style={cellStyle}>
                  {count.changed} of {count.files}
                </td>
                <td style={cellStyle}>
                  {formatSize(count.before)} → {formatSize(count.after)}
                </td>
              </tr>
            ))}
        </tbody>
      </table>

      {removed.length > 0 && (
        <p style={{ color: "var(--muted)", fontSize: 13 }}>
          Dropped {removed.length} leftover operating system {removed.length === 1 ? "file" : "files"} (such as{" "}
          {removed[0]}).
        </p>
      )}
      {sha1 !== undefined && smaller && (
        <p style={{ color: "var(--muted)", fontSize: 13, wordBreak: "break-all" }}>
          If your server.properties sets <code>resource-pack-sha1</code>, change it to <code>{sha1}</code>
        </p>
      )}

      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        <button onClick={() => download(name, result.zip, "application/zip")} style={buttonStyle}>
          ⬇ {name}
        </button>
        <button
          onClick={onReset}
          style={{ ...buttonStyle, background: "transparent", color: "var(--muted)", border: "1px solid var(--border)" }}
        >
          Optimize another
        </button>
      </div>
    </div>
  );
}

const cellStyle: React.CSSProperties = { padding: "6px 10px 6px 0" };

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${(bytes / 1024).toFixed(0)} KB`;
}

function percentSaved(before: number, after: number): string {
  return `${((1 - after / before) * 100).toFixed(1)}%`;
}

/** Undefined on pages served without HTTPS, where browsers hide the crypto API. */
async function sha1Hex(bytes: Uint8Array): Promise<string | undefined> {
  if (globalThis.crypto?.subtle === undefined) return undefined;
  const digest = await crypto.subtle.digest("SHA-1", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
