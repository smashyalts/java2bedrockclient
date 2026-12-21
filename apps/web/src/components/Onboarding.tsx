/**
 * Onboarding helpers shown BEFORE a conversion: how the tool works, where to
 * find the pack / config folders users usually can't locate, and where each
 * produced file goes on the Geyser server.
 *
 * Kept as plain data + small components so App and ResultView show the same
 * destination strings.
 */

export const OUTPUT_DESTINATIONS = {
  mcpack: "Geyser's packs/ folder",
  mappings: "Geyser's custom_mappings/ folder",
  blocks: "Geyser's custom_mappings/ folder",
  furnitureMappings: "extensions/geyserdisplayentity/Mappings/",
  furnitureConfig: "extensions/geyserdisplayentity/config.yml",
  modelEngine: "unzip into extensions/geysermodelengineextension/input/",
  report: "keep locally for troubleshooting",
} as const;

const cardStyle: React.CSSProperties = {
  background: "var(--panel)",
  border: "1px solid var(--border)",
  borderRadius: 16,
  padding: 20,
  marginBottom: 16,
};

const stepGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
  gap: 12,
  marginTop: 12,
};

const stepCardStyle: React.CSSProperties = {
  background: "var(--bg)",
  border: "1px solid var(--border)",
  borderRadius: 12,
  padding: 14,
};

const codeStyle: React.CSSProperties = {
  background: "var(--bg)",
  border: "1px solid var(--border)",
  borderRadius: 4,
  padding: "1px 5px",
  fontSize: 12,
  whiteSpace: "nowrap",
};

const detailsStyle: React.CSSProperties = {
  marginTop: 12,
  borderTop: "1px solid var(--border)",
  paddingTop: 12,
};

const summaryStyle: React.CSSProperties = {
  cursor: "pointer",
  color: "var(--accent)",
  fontSize: 13,
  fontWeight: 600,
  userSelect: "none",
};

const tableStyle: React.CSSProperties = {
  width: "100%",
  borderCollapse: "collapse",
  marginTop: 10,
  fontSize: 13,
};

const thStyle: React.CSSProperties = {
  textAlign: "left",
  padding: "6px 8px",
  color: "var(--muted)",
  fontWeight: 600,
  borderBottom: "1px solid var(--border)",
  whiteSpace: "nowrap",
};

const tdStyle: React.CSSProperties = {
  padding: "6px 8px",
  borderBottom: "1px solid var(--border)",
  verticalAlign: "top",
};

const noteStyle: React.CSSProperties = {
  color: "var(--muted)",
  fontSize: 12,
  margin: "10px 0 0",
  lineHeight: 1.5,
};

const WHERE_FIND_ROWS: [string, string, string][] = [
  ["Oraxen resource pack", "plugins/Oraxen/pack/", "Zip its contents (assets/ and pack.mcmeta at the zip root)"],
  ["Oraxen item configs", "plugins/Oraxen/items/", "Zip the folder (or the whole plugin folder)"],
  ["Nexo resource pack", "plugins/Nexo/pack/", "Zip its contents (assets/ and pack.mcmeta at the zip root)"],
  ["Nexo item configs", "plugins/Nexo/items/", "Zip the folder (or the whole plugin folder)"],
  ["ItemsAdder resource pack", "plugins/ItemsAdder/output/", "Upload the generated pack .zip, or zip the generated folder"],
  ["ItemsAdder configs", "plugins/ItemsAdder/contents/", "Zip the contents folder"],
  ["CraftEngine configs", "plugins/CraftEngine/resources/", "Zip the resources folder"],
  ["HMCCosmetics configs", "plugins/HMCCosmetics/cosmetics/", "Zip the cosmetics folder"],
  ["Datapack (item_model bindings)", "world/datapacks/<name>/", "Zip the datapack folder (data/ at the zip root)"],
  ["A pack you downloaded", "wherever you saved the .zip", "Upload the .zip itself"],
];

const WHERE_PUT_ROWS: [string, string][] = [
  ["<pack>.mcpack", "Geyser's packs/ folder — this is the resource pack itself"],
  ["geyser_mappings.json", "Geyser's custom_mappings/ folder — custom items"],
  ["geyser_blocks.json", "Geyser's custom_mappings/ folder — also set enable-custom-content: true in Geyser's config.yml"],
  ["geyser_displayentity_mappings.yml", "extensions/geyserdisplayentity/Mappings/ (needs the GeyserDisplayEntity extension)"],
  ["geyserdisplayentity_config.yml", "extensions/geyserdisplayentity/config.yml (back up your own first)"],
  ["modelengine_input.zip", "unzip into extensions/geysermodelengineextension/input/ (needs the GeyserModelEngine extension + plugin)"],
  ["conversion_report.json", "Keep it for troubleshooting — it does not go on the server"],
];

const GEYSER_FOLDERS: [string, string][] = [
  ["Spigot / Paper", "plugins/Geyser-Spigot/"],
  ["Velocity", "plugins/Geyser-Velocity/"],
  ["BungeeCord", "plugins/Geyser-BungeeCord/"],
  ["Standalone Geyser", "the Geyser folder you started it from"],
];

/**
 * First-run guide for the idle screen: the three steps, where to find the
 * inputs on a server, and where the outputs belong.
 */
export function HowItWorks() {
  return (
    <div style={cardStyle}>
      <details open>
        <summary style={summaryStyle}>
          New here? How it works — 3 steps
        </summary>
        <div style={stepGridStyle}>
          <div style={stepCardStyle}>
            <div style={{ fontSize: 12, color: "var(--accent)", fontWeight: 700, marginBottom: 4 }}>
              STEP 1 · Upload your Java pack
            </div>
            <div style={{ fontSize: 13, lineHeight: 1.5 }}>
              Drop the resource pack: a <code style={codeStyle}>.zip</code> (or{" "}
              <code style={codeStyle}>.tar.gz</code>) with <code style={codeStyle}>assets/</code> and{" "}
              <code style={codeStyle}>pack.mcmeta</code> inside. On a server this is the pack your
              item plugin generated. <b>Not the plugin .jar.</b>
            </div>
          </div>
          <div style={stepCardStyle}>
            <div style={{ fontSize: 12, color: "var(--accent)", fontWeight: 700, marginBottom: 4 }}>
              STEP 2 · Add plugin configs (optional)
            </div>
            <div style={{ fontSize: 13, lineHeight: 1.5 }}>
              Add zips of the plugin's config folders or a datapack so custom items map to their
              real base items, display names, armour and furniture. Without them modern items fall
              back to <code style={codeStyle}>minecraft:paper</code>.
            </div>
          </div>
          <div style={stepCardStyle}>
            <div style={{ fontSize: 12, color: "var(--accent)", fontWeight: 700, marginBottom: 4 }}>
              STEP 3 · Convert &amp; install
            </div>
            <div style={{ fontSize: 13, lineHeight: 1.5 }}>
              Download the files and drop each one into the Geyser folder shown on its button. The
              setup guide after conversion lists the exact destination for every file produced.
            </div>
          </div>
        </div>

        <details style={detailsStyle}>
          <summary style={summaryStyle}>Where do I find my pack and plugin configs?</summary>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>What</th>
                <th style={thStyle}>Usually here</th>
                <th style={thStyle}>What to upload</th>
              </tr>
            </thead>
            <tbody>
              {WHERE_FIND_ROWS.map(([what, where, upload]) => (
                <tr key={what}>
                  <td style={tdStyle}>{what}</td>
                  <td style={{ ...tdStyle, whiteSpace: "nowrap" }}>
                    <code style={codeStyle}>{where}</code>
                  </td>
                  <td style={{ ...tdStyle, color: "var(--muted)" }}>{upload}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p style={noteStyle}>
            Zipping the whole plugin folder works too — the converter searches every{" "}
            <code style={codeStyle}>.yml</code>/<code style={codeStyle}>.yaml</code> inside, and a
            pack is found by its <code style={codeStyle}>assets/</code> tree even if it sits one
            folder deep. Have several packs? Add them in step 1 in priority order: #1 wins any file
            two packs both define.
          </p>
        </details>

        <details style={detailsStyle}>
          <summary style={summaryStyle}>Where do the converted files go?</summary>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>File</th>
                <th style={thStyle}>Destination</th>
              </tr>
            </thead>
            <tbody>
              {WHERE_PUT_ROWS.map(([file, dest]) => (
                <tr key={file}>
                  <td style={{ ...tdStyle, whiteSpace: "nowrap" }}>
                    <code style={codeStyle}>{file}</code>
                  </td>
                  <td style={{ ...tdStyle, color: "var(--muted)" }}>{dest}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <details style={{ marginTop: 10 }}>
            <summary style={{ ...summaryStyle, fontWeight: 500 }}>Can&apos;t find Geyser&apos;s folder?</summary>
            <table style={tableStyle}>
              <tbody>
                {GEYSER_FOLDERS.map(([platform, path]) => (
                  <tr key={platform}>
                    <td style={tdStyle}>{platform}</td>
                    <td style={tdStyle}>
                      <code style={codeStyle}>{path}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p style={noteStyle}>
              Copy the files in, then restart Geyser (or run <code style={codeStyle}>/geyser reload</code>).
            </p>
          </details>
        </details>
      </details>
    </div>
  );
}

/** Compact "where these go" legend for the result screen. */
export function GeyserFolderHelp() {
  return (
    <details style={{ marginTop: 10 }}>
      <summary style={{ ...summaryStyle, fontWeight: 500 }}>Can&apos;t find these folders?</summary>
      <table style={tableStyle}>
        <tbody>
          {GEYSER_FOLDERS.map(([platform, path]) => (
            <tr key={platform}>
              <td style={tdStyle}>{platform}</td>
              <td style={tdStyle}>
                <code style={codeStyle}>{path}</code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={noteStyle}>
        <code style={codeStyle}>packs/</code>, <code style={codeStyle}>custom_mappings/</code> and{" "}
        <code style={codeStyle}>extensions/</code> live inside that folder. Restart Geyser (or run{" "}
        <code style={codeStyle}>/geyser reload</code>) after copying.
      </p>
    </details>
  );
}
