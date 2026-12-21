# GeyserConverter

This was made almost entirely with claude fable 5, if you dont want to use a ai generated tool, refrain from further use

Java Edition → Bedrock Edition resource pack converter with a web UI. Upload a Java `.zip` pack in your browser and get back:

- **`<pack>.mcpack`** — a Bedrock resource pack
- **`geyser_mappings.json`** — Geyser Custom Item API **v2** mappings
- **`conversion_report.json`** — per-asset status: converted / approximated / skipped, with reasons

Everything runs client-side (Web Worker) — files never leave your PC. Static-hostable.

## What it converts

| Feature | Status |
| --- | --- |
| Vanilla texture retextures (blocks/items/entity/armor/environment) | ✅ rename table + parity-name passthrough |
| Custom blocks (vanilla mechanic blockstates — `variants` and `multipart`) | ✅ Geyser block mappings v1 with full state overrides |
| Furniture / display-entity items (Oraxen/Nexo/ItemsAdder configs) | ✅ GeyserDisplayEntity mappings + config YAML |
| ModelEngine / MythicMobs `.bbmodel` blueprints | ✅ `modelengine_input.zip` for the GeyserModelEngine extension |
| Legacy custom items (`custom_model_data` overrides, 1.14+) | ✅ v2 `legacy` mappings |
| Modern item definitions (`assets/<ns>/items/*.json`, 1.21.4+) | ✅ v2 `definition` mappings incl. condition/range_dispatch/select predicates |
| 2D sprites (generated/handheld, multi-layer) | ✅ composited icons + `item_texture.json` |
| 3D models | ✅ geometry + texture atlas + attachable + display-transform animations |
| Custom armor (modern `equipment/` assets + legacy layer textures) | ✅ armor attachables on vanilla armor geometry, equippable components |
| Elytra wings layers | ✅ elytra attachable |
| Animated textures (`.png.mcmeta` flipbooks) | ✅ blocks via `flipbook_textures.json`; item icons cropped to first frame (Bedrock limit) |
| Custom sounds (`sounds.json` + ogg) | ✅ `sound_definitions.json` |
| Languages | ✅ `texts/*.lang`; Java vanilla keys are also written under their verified Bedrock key (`item.*.name`, `tile.*.name`) |
| Bitmap fonts (PUA glyphs) | ✅ `font/glyph_XX.png` sheets |
| Paintings | ✅ stitched `kz.png` atlas |
| Core shaders, custom GUI, TTF fonts, `builtin/entity` items | ❌ reported as skipped (no Bedrock equivalent) |
| Vanilla `textures/particle/*` retextures | ❌ reported as skipped — Bedrock's particles.png uses a different atlas layout; shipping a correct partial atlas would require embedding Mojang's base atlas, so this stays unsupported rather than approximated |

## Usage

```bash
pnpm install
pnpm dev        # web UI on http://localhost:5173
pnpm test       # core conversion tests
pnpm build      # production build (apps/web/dist — deployable to any static host)
```

Server setup: drop the `.mcpack` into Geyser's `packs/` folder and `geyser_mappings.json` (plus `geyser_blocks.json` if present) into `custom_mappings/`, then restart. Furniture also needs the GeyserDisplayEntity extension: its jar in `extensions/`, the generated `geyserdisplayentity_config.yml` as `extensions/geyserdisplayentity/config.yml`, and `geyser_displayentity_mappings.yml` in `extensions/geyserdisplayentity/Mappings/`. The UI's setup guide and the Onboarding card show all of these paths.

## HTTP API (self-hosted, no GUI)

The same engine is available as a small HTTP server for automation:

```bash
pnpm --filter @geyser-converter/api start   # PORT=3000 by default
```

```bash
# multipart: pack + optional plugin config zip
curl -X POST "http://localhost:3000/convert?packName=mypack" \
  -F "pack=@MyJavaPack.zip" \
  -F "config=@oraxen-items.zip" \
  -o mypack_bedrock.zip

# or raw body
curl -X POST "http://localhost:3000/convert?packName=mypack" \
  --data-binary @MyJavaPack.zip -H "Content-Type: application/zip" \
  -o mypack_bedrock.zip
```

Response is a zip containing `<packName>.mcpack`, `geyser_mappings.json`, `geyser_blocks.json`, `geyser_displayentity_mappings.yml`, `geyserdisplayentity_config.yml`, `modelengine_input.zip` (when applicable) and `report.json`. Query params: `packName`, `attachableMaterial`, `modernBaseItem`, `maxAnimationFrames`, `optimizePack`, `maxCompression`, `animate2dHeldItems`. Note: the hosted GitHub Pages site is browser-only — the API must be run on your own machine/server.

**Isolation, queue and limits:** each conversion runs in a separate child process (never on the API event loop), with a bounded queue (`CONVERT_QUEUE_MAX`, default 8 → `503` when full), a wall-clock timeout (`CONVERT_TIMEOUT_MS`, default 180000 → `504`, the child is killed), a per-worker V8 heap cap (`CONVERT_MEMORY_MB`, default 1536) and up to `CONVERT_CONCURRENCY` (default 1) workers. Env: `PORT`, `HOST` (default `127.0.0.1`), `MAX_UPLOAD_BYTES` (default 512 MB), `CORS_ORIGIN` (unset = no CORS headers; set to one exact origin to allow browser tools). Multipart accepts one `pack` plus up to 16 `config` zips; oversized bodies return `413`. Hosted GitHub Pages cannot reach the API — run it locally.

**Resource limits enforced in the converter (browser and API):** archive members must be clean relative paths (`..`, absolute/drive paths and control characters are rejected and reported as `ingest` errors); decompression is bounded (256 MB per zip entry, 1 GiB per archive, 200k entries, 1 GiB for `.tar.gz`, 16 MB per embedded `.bbmodel` texture); PNGs are capped at 16384 px per side / 32 Mpx with IDAT streams validated against their scanline size before decoding; generated atlases are capped at 4096×4096 and downscale (with an `approximated` report note) when a model's textures exceed it.

## Repo layout

- `packages/core` — conversion engine (environment-agnostic TypeScript; usable from Node or browser)
  - `src/java` — Java pack parsing (models, item definitions, mcmeta)
  - `src/resolve` — model parent-chain resolution and variant flattening
  - `src/bedrock` — Bedrock emitters (geometry, attachables, animations, armor, manifest)
  - `src/convert` — pipeline stages
  - `src/data` — Java→Bedrock vanilla texture rename tables
- `apps/web` — Vite + React UI, conversion in a Web Worker

## Credits & attribution

This converter stands on the shoulders of the projects and documentation below. Thank you to all of them:

- **[java2bedrock.sh](https://github.com/Kas-tle/java2bedrock.sh)** by Kas-tle — the Java→Bedrock element/cube coordinate math, attachable bone structure (`geysercmd` chain), and per-slot display-transform constants follow the conventions this project established and proved in the wild.
- **[GeyserMC](https://geysermc.org/)** — the whole reason this converter can exist: the [Custom Items API v2](https://geysermc.org/wiki/geyser/custom-items/) and [Custom Blocks](https://geysermc.org/wiki/geyser/custom-blocks/) mapping formats this tool emits, plus their wiki documentation.
- **[GeyserMC Rainbow](https://github.com/GeyserMC/Rainbow)** — inspiration for the overall approach and the target output format (Bedrock pack + Geyser mappings).
- **[GeyserMC PackConverter](https://github.com/GeyserMC/PackConverter)** and **[ConvertJavaTextureToBedrock](https://github.com/ModifiedCommand/ConvertJavaTextureToBedrock)** — prior art for the vanilla Java→Bedrock texture path mappings.
- **[wiki.bedrock.dev](https://wiki.bedrock.dev/)** — Bedrock render controllers (texture arrays powering the flipbook animation technique), attachables, glyph/emoji sheet documentation.
- **[GeyserDisplayEntity](https://github.com/GeyserExtensionists/GeyserDisplayEntity)** — the extension that renders furniture / display-entity items on Bedrock; this tool emits its mappings and config format.
- **[GeyserModelEngine](https://github.com/GeyserExtensionists/GeyserModelEngine)** and **[GeyserUtils](https://github.com/GeyserExtensionists/GeyserUtils)** — render ModelEngine/MythicMobs mobs on Bedrock; the `input/` folder layout (geometry + animations + `config.json`) this tool builds is theirs.
- **[ModelEngine](https://mythiccraft.io/index.php?resources/model-engine%E2%80%94ultimate-entity-model-manager.2energy/)** and **[MythicMobs](https://mythiccraft.io/)** — the `.bbmodel` blueprint and mob-binding formats read for mob conversion.
- **[Blockbench](https://www.blockbench.net/)** — the `.bbmodel` model format (outliner/animator structure) converted into Bedrock geometry and animations.
- **[Oraxen](https://github.com/oraxen/oraxen)**, **[Nexo](https://docs.nexomc.com/)**, **[ItemsAdder](https://itemsadder.devs.beer/)**, **[CraftEngine](https://github.com/Xiao-MoMi/craft-engine)**, **[HMCCosmetics](https://github.com/Hibiscus-MC/HMCCosmetics)** — config formats parsed for base items, display names, furniture and cosmetics.
- Libraries: [fflate](https://github.com/101arrowz/fflate), [fast-png](https://github.com/image-js/fast-png), [UPNG.js](https://github.com/photopea/UPNG.js), [oxipng](https://github.com/shssoichiro/oxipng) via [@jsquash/oxipng](https://github.com/jamsinclair/jSquash), [Zopfli](https://github.com/google/zopfli) via [@gfx/zopfli](https://github.com/gfx/universal-zopfli-js), [js-yaml](https://github.com/nodeca/js-yaml), [jsonc-parser](https://github.com/microsoft/node-jsonc-parser), [@noble/hashes](https://github.com/paulmillr/noble-hashes), [React](https://react.dev/), [Vite](https://vitejs.dev/), [comlink](https://github.com/GoogleChromeLabs/comlink), [Vitest](https://vitest.dev/).

## License

[GPL-3.0](LICENSE). Free software: use, study, share, improve — derivatives stay free.

## Notes

- Modern item-model assets don't declare their host item in the pack (servers apply them via the `minecraft:item_model` component). Those map under a configurable fallback base item (default `minecraft:paper`) — see Advanced options.
- 3D icon fallback: a model texture is used as inventory icon. Provide a `sprites.json` at pack root (`{"<model id>": "<texture id>"}`) to override.
- Coordinate/animation math follows [java2bedrock.sh](https://github.com/Kas-tle/java2bedrock.sh) conventions; mappings follow the [Geyser custom items v2 format](https://geysermc.org/wiki/geyser/custom-items/).
