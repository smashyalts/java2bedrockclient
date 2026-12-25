import { useCallback, useRef, useState } from "react";
import { proxy, transfer } from "comlink";
import type { ConvertResult } from "@geyser-converter/core";
import { useConverterWorker } from "./useConverterWorker.js";
import { DropZone } from "./components/DropZone.js";
import { ProgressView } from "./components/ProgressView.js";
import { ResultView } from "./components/ResultView.js";
import { HowItWorks } from "./components/Onboarding.js";
import { JavaOptimizer } from "./components/JavaOptimizer.js";

type Phase =
  | { kind: "idle" }
  | { kind: "converting"; stage: string; done: number; total: number; fileName: string }
  | { kind: "done"; result: ConvertResult; fileName: string; packName: string }
  | { kind: "error"; message: string };

/** Plugin config / datapack zip limits (mirrors the API multipart limits). */
const MAX_CONFIG_FILES = 16;
const MAX_CONFIG_FILE_SIZE = 256 * 1024 * 1024;
/** Aggregate config payload cap (mirrors the API's 512 MB aggregate upload cap). */
const MAX_CONFIG_TOTAL_SIZE = 512 * 1024 * 1024;

export function App() {
  const [mode, setMode] = useState<"convert" | "optimize">("convert");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [attachableMaterial, setAttachableMaterial] = useState("entity_alphatest_one_sided");
  const [modernBaseItem, setModernBaseItem] = useState("minecraft:paper");
  const [maxAnimationFrames, setMaxAnimationFrames] = useState(0);
  const [optimizePack, setOptimizePack] = useState(true);
  const [compactLayout, setCompactLayout] = useState(true);
  const [animationSheets, setAnimationSheets] = useState(false);
  const [rootTextures, setRootTextures] = useState(false);
  const [dropEnglishDuplicates, setDropEnglishDuplicates] = useState(false);
  const [menuBackgrounds, setMenuBackgrounds] = useState(false);
  const [maxCompression, setMaxCompression] = useState(false);
  const [animate2dHeldItems, setAnimate2dHeldItems] = useState(false);
  const [oxipngLevel, setOxipngLevel] = useState(4);
  const [showOptions, setShowOptions] = useState(false);
  const [configZips, setConfigZips] = useState<{ name: string; bytes: Uint8Array }[]>([]);
  const [configError, setConfigError] = useState<string | null>(null);
  // The pack is staged on drop, not converted — the user adds config zips and
  // tweaks options first, then presses Convert.
  const [packFiles, setPackFiles] = useState<File[]>([]);
  const { run, cancel } = useConverterWorker();
  /**
   * Incremented on every cancel. Reading the staged files happens before the
   * worker exists, so Cancel during that window terminated nothing and the
   * in-flight run went on to spawn a worker and overwrite the idle screen with
   * a result the user had already dismissed. Each run captures the value and
   * drops its own updates once it no longer matches.
   */
  const runId = useRef(0);

  const startConvert = useCallback(
    async (files: File[]) => {
      const myRun = runId.current;
      const stale = (): boolean => runId.current !== myRun;
      const first = files[0]!;
      // Name a merged pack after its inputs, not a constant. packagingStage
      // derives both manifest UUIDs from packName, so a fixed "Merged Pack"
      // gave every merged pack anyone ever produced the same identity —
      // Bedrock keys installed packs by UUID, so two different merged packs
      // would overwrite each other on the client and a server could not ship
      // both.
      const strip = (n: string): string => n.replace(/\.(zip|mcpack|tgz|tar\.gz)$/i, "");
      const packName =
        files.length === 1
          ? strip(first.name)
          : `Merged ${files.map((f) => strip(f.name)).join(" + ")}`;
      const label = files.length === 1 ? first.name : `${files.length} packs`;
      setPhase({ kind: "converting", stage: "reading files", done: 0, total: 1, fileName: label });
      try {
        // Read concurrently — order is merge priority, and Promise.all keeps it.
        // Sequential reads left the UI pinned at 0% for seconds on a big stack.
        const packs = await Promise.all(
          files.map(async (f) => new Uint8Array(await f.arrayBuffer())),
        );
        if (stale()) return;
        const result = await run((api) => api.convert(
          transfer(packs, packs.map((p) => p.buffer)),
          {
            packName,
            packNames: files.map((f) => f.name),
            attachableMaterial, modernBaseItem, maxAnimationFrames, optimizePack, compactLayout, maxCompression, animate2dHeldItems,
            animationSheets, rootTextures, dropEnglishDuplicates, menuBackgrounds,
          },
          proxy((stage: string, done: number, total: number) => {
            if (stale()) return;
            setPhase({ kind: "converting", stage, done, total, fileName: label });
          }),
          // Pass plain copies through structured clone: the worker reads them
          // directly. The old slice()+transfer()+worker slice() made three
          // resident copies (up to 8 GiB transiently) (R3 apps #5).
          configZips.map((c) => c.bytes),
          oxipngLevel,
        ));
        if (stale()) return;
        setPhase({ kind: "done", result, fileName: label, packName });
      } catch (err) {
        if (stale()) return;
        setPhase({ kind: "error", message: err instanceof Error ? err.message : String(err) });
      }
    },
    [run, attachableMaterial, modernBaseItem, maxAnimationFrames, optimizePack, compactLayout, maxCompression, animate2dHeldItems, animationSheets, rootTextures, dropEnglishDuplicates, menuBackgrounds, oxipngLevel, configZips],
  );

  const cancelConversion = useCallback(() => {
    runId.current++;
    cancel();
    setPhase({ kind: "idle" });
  }, [cancel]);

  return (
    <div style={{ maxWidth: 900, margin: "0 auto", padding: "40px 20px" }}>
      <header style={{ textAlign: "center", marginBottom: 24 }}>
        <h1 style={{ margin: 0, fontSize: 32 }}>
          Geyser<span style={{ color: "var(--accent)" }}>Converter</span>
        </h1>
        <p style={{ color: "var(--muted)", marginTop: 8 }}>
          {mode === "convert"
            ? "Java Edition resource pack → Bedrock pack + Geyser mappings."
            : "Java Edition resource pack → the same pack, smaller."}{" "}
          Everything runs in your browser — files never leave your PC.
        </p>
        <div style={{ display: "inline-flex", gap: 8, marginTop: 4 }}>
          <ModeButton active={mode === "convert"} onClick={() => setMode("convert")}>
            Convert to Bedrock
          </ModeButton>
          <ModeButton active={mode === "optimize"} onClick={() => setMode("optimize")}>
            Optimize a Java pack
          </ModeButton>
        </div>
      </header>

      {/* Both stay mounted, so switching tabs never drops a run or a result. */}
      <div hidden={mode !== "optimize"}>
        <JavaOptimizer />
      </div>
      <div hidden={mode !== "convert"}>
      {phase.kind === "idle" && (
        <>
          <HowItWorks />

          <StepHeading n={1} title="Choose your Java resource pack" hint="Or several to merge — #1 wins conflicts" />
          <DropZone onFiles={setPackFiles} selected={packFiles} />

          {/* Plugin config zips — always visible since they're critical for accuracy. */}
          <StepHeading n={2} title="Plugin configs & datapacks" hint="Optional — makes custom items map to the right base item" />
          <div
            style={{
              background: "var(--panel)",
              border: "1px solid var(--border)",
              borderRadius: 12,
              padding: 16,
              display: "grid",
              gap: 12,
            }}
          >
            <div style={{ fontSize: 13, color: "var(--muted)", lineHeight: 1.55 }}>
              Zip the plugin&apos;s config folder (or a datapack) and add it here. The converter reads
              base items, display names, armour sets, furniture and ModelEngine models from it —
              without it, modern items fall back to <code style={codeStyle}>minecraft:paper</code>.
              Multiple zips allowed.
            </div>
            <details>
              <summary style={{ cursor: "pointer", color: "var(--accent)", fontSize: 13, fontWeight: 600 }}>
                Where do I find these on my server?
              </summary>
              <ul style={{ margin: "10px 0 0", paddingLeft: 18, color: "var(--muted)", fontSize: 13, lineHeight: 1.7 }}>
                <li>Oraxen: <code style={codeStyle}>plugins/Oraxen/items/</code> (and the generated pack at <code style={codeStyle}>plugins/Oraxen/pack/</code> for step 1)</li>
                <li>Nexo: <code style={codeStyle}>plugins/Nexo/items/</code> (pack at <code style={codeStyle}>plugins/Nexo/pack/</code>)</li>
                <li>ItemsAdder: <code style={codeStyle}>plugins/ItemsAdder/contents/</code> (pack in <code style={codeStyle}>plugins/ItemsAdder/output/</code>)</li>
                <li>CraftEngine: <code style={codeStyle}>plugins/CraftEngine/resources/</code></li>
                <li>HMCCosmetics: <code style={codeStyle}>plugins/HMCCosmetics/cosmetics/</code></li>
                <li>Datapack: <code style={codeStyle}>world/datapacks/&lt;name&gt;/</code> — zip the folder so <code style={codeStyle}>data/</code> is at the root</li>
              </ul>
              <p style={{ margin: "8px 0 0", color: "var(--muted)", fontSize: 12 }}>
                Zipping the whole plugin folder also works — every <code style={codeStyle}>.yml</code>{" "}
                inside is searched.
              </p>
            </details>
            <label style={{ display: "grid", gap: 6, fontSize: 13 }}>
              <span style={{ color: "var(--muted)" }}>Config / datapack zips</span>
              <input
                type="file"
                accept=".zip"
                multiple
                style={{ ...inputStyle, padding: 6 }}
                onChange={async (e) => {
                  const rawFiles = [...(e.target.files ?? [])];
                  // Cap count, per-file size AND aggregate size BEFORE reading
                  // into memory: 16×256 MB otherwise buffered up to 4 GiB.
                  const withinPerFile = rawFiles.filter((f) => f.size <= MAX_CONFIG_FILE_SIZE);
                  const tooMany = withinPerFile.slice(MAX_CONFIG_FILES);
                  const capped = withinPerFile.slice(0, MAX_CONFIG_FILES);
                  const accepted: File[] = [];
                  let total = 0;
                  let overAggregate = 0;
                  for (const f of capped) {
                    if (total + f.size > MAX_CONFIG_TOTAL_SIZE) {
                      overAggregate++;
                      continue;
                    }
                    total += f.size;
                    accepted.push(f);
                  }
                  const tooBig = rawFiles.length - withinPerFile.length;
                  const skipped = rawFiles.length - accepted.length;
                  setConfigError(
                    skipped > 0
                      ? `Skipped ${skipped} file(s) — limits: ${MAX_CONFIG_FILES} zips, ${MAX_CONFIG_FILE_SIZE / (1024 * 1024)} MB each, ${MAX_CONFIG_TOTAL_SIZE / (1024 * 1024)} MB total${overAggregate > 0 ? ` (${overAggregate} over aggregate limit)` : ""}${tooMany.length > 0 ? ` (${tooMany.length} over count limit)` : ""}`
                      : null,
                  );
                  const loaded = await Promise.all(
                    accepted.map(async (file) => ({
                      name: file.name,
                      bytes: new Uint8Array(await file.arrayBuffer()),
                    })),
                  );
                  setConfigZips(loaded);
                }}
              />
            </label>
            {configZips.length > 0 && (
              <span style={{ color: "var(--accent)", fontSize: 13 }}>
                ✓ {configZips.map((c) => c.name).join(", ")} loaded
              </span>
            )}
            {configError !== null && (
              <span style={{ color: "var(--danger, #c0392b)", fontSize: 13 }}>⚠ {configError}</span>
            )}
          </div>

          <StepHeading n={3} title="Conversion options" hint="Defaults are right for most packs" />
          <div
            style={{
              background: "var(--panel)",
              border: "1px solid var(--border)",
              borderRadius: 12,
              padding: 16,
              display: "grid",
              gap: 12,
            }}
          >
            <label style={{ ...labelStyle, display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={optimizePack}
                onChange={(e) => setOptimizePack(e.target.checked)}
              />
              <span>
                <b style={{ color: "var(--text)" }}>Lossless pack optimization</b> — minify JSON, merge
                duplicate + drop unused textures, optimize every PNG with oxipng, recompress sounds without
                touching the audio, compress the zip with libdeflate (never changes what players see)
              </span>
            </label>
            <label style={{ ...labelStyle, display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={compactLayout}
                disabled={!optimizePack}
                onChange={(e) => setCompactLayout(e.target.checked)}
              />
              <span>
                <b style={{ color: "var(--text)" }}>Compact file layout</b> — short file names inside the pack and
                small JSON files merged; saves the most on packs with many items. Turn it off if you want to edit the
                Bedrock pack by hand afterwards.
              </span>
            </label>
            <label style={{ ...labelStyle, display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={maxCompression}
                disabled={!optimizePack}
                onChange={(e) => setMaxCompression(e.target.checked)}
              />
              <span>
                <b style={{ color: "var(--text)" }}>Maximum compression</b> — raises oxipng from the
                default level 2 to the level below, and searches palette orders and color formats on bigger textures too; also runs a slower, stronger compressor on small ones; usually up to 1% smaller
                packs at the cost of noticeably more time on big packs.
              </span>
            </label>
            {optimizePack && maxCompression && (
              <label style={{ ...labelStyle, paddingLeft: 24 }}>
                Compression effort — level {oxipngLevel}{" "}
                {oxipngLevel === 4 ? "(fastest)" : oxipngLevel === 6 ? "(smallest, slowest)" : "(balanced)"}
                <input
                  type="range"
                  min={4}
                  max={6}
                  step={1}
                  value={oxipngLevel}
                  onChange={(e) => setOxipngLevel(Number(e.target.value))}
                  style={{ width: "100%", maxWidth: 280 }}
                />
                <span style={{ fontSize: 12 }}>
                  Higher levels trade minutes for a few % more; the gain past 4 is usually small.
                </span>
              </label>
            )}
            <label style={{ ...labelStyle, display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={animate2dHeldItems}
                onChange={(e) => setAnimate2dHeldItems(e.target.checked)}
              />
              <span>
                <b style={{ color: "var(--text)" }}>Animate held 2D items</b> — plays an animated sprite&apos;s
                frames while the item is held. Bedrock can&apos;t animate item icons, so the inventory
                picture stays on the first frame, and held items render as a flat card instead of
                Bedrock&apos;s extruded sprite.
              </span>
            </label>
            <label style={{ ...labelStyle, display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
              <input
                type="checkbox"
                checked={menuBackgrounds}
                onChange={(e) => setMenuBackgrounds(e.target.checked)}
              />
              <span>
                <b style={{ color: "var(--text)" }}>Beta: Menu backgrounds</b> — draws custom chest menus made with
                big font glyphs as full images behind the slots, centred on the chest. Makes the pack larger. Not
                tested in game yet, so check the pack before you use it.
              </span>
            </label>
          </div>

          <div style={{ marginTop: 12 }}>
            <button
              onClick={() => setShowOptions((v) => !v)}
              style={{
                background: "transparent",
                color: "var(--muted)",
                border: "none",
                cursor: "pointer",
                fontSize: 13,
              }}
            >
              {showOptions ? "▾" : "▸"} Advanced options
            </button>
            {showOptions && (
              <div
                style={{
                  background: "var(--panel)",
                  border: "1px solid var(--border)",
                  borderRadius: 12,
                  padding: 16,
                  marginTop: 8,
                  display: "grid",
                  gap: 12,
                }}
              >
                <label style={labelStyle}>
                  Attachable material (3D items)
                  <select
                    value={attachableMaterial}
                    onChange={(e) => setAttachableMaterial(e.target.value)}
                    style={inputStyle}
                  >
                    <option value="entity_alphatest_one_sided">entity_alphatest_one_sided (default)</option>
                    <option value="entity_alphatest">entity_alphatest</option>
                    <option value="entity">entity (opaque)</option>
                    <option value="entity_alphablend">entity_alphablend</option>
                  </select>
                </label>
                {(
                  [
                    [animationSheets, setAnimationSheets, true, "Animation sheets", "all frames of an animated 3D item on one texture; up to 8% smaller packs with many animations. Needs an alphatest material above"],
                    [rootTextures, setRootTextures, optimizePack && compactLayout, "Textures in the root folder", "shorter paths; about 4% smaller packs with many icons"],
                    [dropEnglishDuplicates, setDropEnglishDuplicates, optimizePack, "Skip untranslated texts", "leaves out translations equal to the English text; saves 1–2% on packs with many languages"],
                  ] as const
                ).map(([checked, set, available, title, text]) => (
                  <label key={title} style={{ ...labelStyle, display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={checked && available}
                      disabled={!available}
                      onChange={(e) => set(e.target.checked)}
                    />
                    <span>
                      <b style={{ color: "var(--text)" }}>Experimental: {title}</b> — {text}. Not tested in game yet, so
                      check the pack before you use it.
                    </span>
                  </label>
                ))}
                <label style={labelStyle}>
                  Fallback base item for modern item-model assets
                  <input
                    value={modernBaseItem}
                    onChange={(e) => setModernBaseItem(e.target.value)}
                    style={inputStyle}
                    placeholder="minecraft:paper"
                  />
                </label>
                <label style={labelStyle}>
                  Animation quality (max flipbook frames) — lower = smaller pack, faster downloads
                  <select
                    value={maxAnimationFrames}
                    onChange={(e) => setMaxAnimationFrames(Number(e.target.value))}
                    style={inputStyle}
                  >
                    <option value={0}>Full animation (default)</option>
                    <option value={20}>20 frames</option>
                    <option value={10}>10 frames (balanced)</option>
                    <option value={5}>5 frames (small pack)</option>
                    <option value={1}>1 frame (no animation, smallest)</option>
                  </select>
                </label>
              </div>
            )}
          </div>

          {/* Conversion only starts here — dropping a pack just stages it, so
              config zips and options can be set before the (long) run. */}
          <StepHeading n={4} title="Convert" hint="You'll get the .mcpack + mapping files to download" />
          <div style={{ textAlign: "center", marginTop: 12 }}>
            <button
              onClick={() => {
                if (packFiles.length > 0) void startConvert(packFiles);
              }}
              disabled={packFiles.length === 0}
              style={{
                ...buttonStyle,
                padding: "14px 36px",
                fontSize: 17,
                opacity: packFiles.length === 0 ? 0.45 : 1,
                cursor: packFiles.length === 0 ? "not-allowed" : "pointer",
              }}
            >
              Convert pack
            </button>
            <div style={{ color: "var(--muted)", fontSize: 12, marginTop: 8 }}>
              {packFiles.length === 0
                ? "Add a resource pack in step 1 to get started."
                : "Add any plugin config zips and set your options first — then convert."}
            </div>
          </div>
        </>
      )}
      {phase.kind === "converting" && (
        <ProgressView stage={phase.stage} done={phase.done} total={phase.total} fileName={phase.fileName} onCancel={cancelConversion} />
      )}
      {phase.kind === "done" && (
        <ResultView
          result={phase.result}
          packName={phase.packName}
          onReset={() => setPhase({ kind: "idle" })}
        />
      )}
      {phase.kind === "error" && (
        <div
          style={{
            background: "var(--panel)",
            border: "1px solid var(--err)",
            borderRadius: 12,
            padding: 24,
          }}
        >
          <strong style={{ color: "var(--err)" }}>Conversion failed</strong>
          <p style={{ color: "var(--muted)" }}>{phase.message}</p>
          <button onClick={() => setPhase({ kind: "idle" })} style={buttonStyle}>
            Try again
          </button>
        </div>
      )}
      </div>

      <footer
        style={{
          textAlign: "center",
          marginTop: 48,
          paddingTop: 24,
          borderTop: "1px solid var(--border)",
          color: "var(--muted)",
          fontSize: 13,
        }}
      >
        Free &amp; open source. If it saved you time, you can{" "}
        <a
          href="https://ko-fi.com/progamingdk"
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: "var(--accent)", fontWeight: 600 }}
        >
          support development on Ko-fi ☕
        </a>{" "}
        to help cover dev costs.
        <div style={{ marginTop: 8 }}>
          <a
            href="https://github.com/smashyalts/java2bedrockclient"
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "var(--accent)", fontWeight: 600 }}
          >
            Source on GitHub
          </a>{" "}
          — issues, contributions and credits for the projects this builds on.
        </div>
        <div style={{ marginTop: 10, fontSize: 12 }}>
          Free &amp; open source. Everything runs in your browser — no files are uploaded.
        </div>
      </footer>
    </div>
  );
}

function ModeButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      style={{
        background: active ? "var(--accent-dim)" : "transparent",
        color: active ? "var(--accent)" : "var(--muted)",
        border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
        borderRadius: 20,
        padding: "6px 18px",
        fontSize: 14,
        fontWeight: 600,
        cursor: "pointer",
      }}
    >
      {children}
    </button>
  );
}

/** Numbered section heading used to walk the user through the 4 steps. */
function StepHeading({ n, title, hint }: { n: number; title: string; hint?: string }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "24px 0 10px" }}>
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 24,
          height: 24,
          borderRadius: 999,
          background: "var(--accent-dim)",
          border: "1px solid var(--accent)",
          color: "var(--accent)",
          fontSize: 12,
          fontWeight: 700,
          flex: "none",
        }}
      >
        {n}
      </span>
      <span style={{ fontSize: 16, fontWeight: 650 }}>{title}</span>
      {hint !== undefined && (
        <span style={{ fontSize: 12, color: "var(--muted)", marginLeft: "auto", textAlign: "right" }}>
          {hint}
        </span>
      )}
    </div>
  );
}

const labelStyle: React.CSSProperties = {
  display: "grid",
  gap: 4,
  fontSize: 13,
  color: "var(--muted)",
};

const inputStyle: React.CSSProperties = {
  background: "var(--bg)",
  color: "var(--text)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  padding: "8px 10px",
  fontSize: 14,
};

const codeStyle: React.CSSProperties = {
  background: "var(--bg)",
  border: "1px solid var(--border)",
  borderRadius: 4,
  padding: "1px 5px",
  fontSize: 12,
};

export const buttonStyle: React.CSSProperties = {
  background: "var(--accent)",
  color: "#0f1115",
  border: "none",
  borderRadius: 8,
  padding: "10px 20px",
  fontSize: 15,
  fontWeight: 600,
  cursor: "pointer",
};
