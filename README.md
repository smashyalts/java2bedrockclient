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
| Custom blocks (vanilla mechanic blockstates — `variants` and `multipart`) | ✅ Geyser block mappings v1 for the supported host blocks (`note_block`, `tripwire`, mushroom blocks, `cave_vines`, `chorus_plant`, `sugar_cane`); other hosts reported skipped |
| Furniture / display-entity items (Oraxen/Nexo/ItemsAdder configs) | ✅ GeyserDisplayEntity mappings + config YAML |
| ModelEngine / MythicMobs `.bbmodel` blueprints | ✅ `modelengine_input.zip` for the GeyserModelEngine extension |
| Legacy custom items (`custom_model_data` overrides, 1.14+) | ✅ v2 `legacy` mappings |
| Modern item definitions (`assets/<ns>/items/*.json`, 1.21.4+) | ✅ v2 `definition` mappings incl. condition/range_dispatch/select predicates |
| 2D sprites (generated/handheld, multi-layer) | ✅ composited icons + `item_texture.json` |
| 3D models | ✅ geometry + texture atlas + attachable + display-transform animations |
| Custom armor (modern `equipment/` assets + legacy layer textures) | ✅ first layer per humanoid/leggings/wings slot; extra layers, dyeable masks and non-humanoid kinds reported approximated |
| Elytra wings layers | ✅ elytra attachable |
| Animated textures (`.png.mcmeta` flipbooks) | ✅ block textures via `flipbook_textures.json` (custom blocks keep their full strip); item icons, armor and bow textures cropped to first frame (Bedrock limit, reported approximated) |
| Custom sounds (`sounds.json` + ogg) | ✅ `sound_definitions.json` (`weight` carried; `subtitle`, `replace`, `type:event`, `voice`→`ui` remap reported approximated) |
| Languages | ✅ `texts/*.lang`; Java vanilla keys are also written under their verified Bedrock key (`item.*.name`, `tile.*.name`) |
| Bitmap fonts (PUA glyphs) | ✅ `font/glyph_XX.png` sheets; vanilla font-sheet overrides without a provider and non-BMP glyphs reported skipped/approximated |
| Paintings | ✅ stitched `kz.png` atlas |
| Core shaders, OptiFine/CTM (`.properties`), custom GUI, TTF fonts, `builtin/entity` items | ❌ reported as skipped (no Bedrock equivalent) |
| Vanilla `textures/particle/*` retextures | ❌ reported as skipped — Bedrock's particles.png uses a different atlas layout; shipping a correct partial atlas would require embedding Mojang's base atlas, so this stays unsupported rather than approximated |

## Java pack optimizer

The web UI's second tab, **Optimize a Java pack**, shrinks a Java resource pack without converting it: same files, same names, same pixels, audio and JSON values, smaller download. Textures are re-encoded, JSON loses its whitespace and comments, sounds get a better entropy coding (the audio is not re-encoded), operating system leftovers such as `.DS_Store` are dropped, and the zip is rebuilt. The six packs we test with came out 1–32% smaller. The result page shows the new SHA-1 for `resource-pack-sha1`. From code: `optimizeJavaPack(bytes)` in `packages/core`.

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

Response is a zip containing `<packName>.mcpack` and `report.json`, plus whichever of `geyser_mappings.json`, `geyser_blocks.json`, `geyser_displayentity_mappings.yml`, `geyserdisplayentity_config.yml`, `modelengine_input.zip` the conversion produced. Query params: `packName`, `attachableMaterial`, `modernBaseItem`, `maxAnimationFrames` (integer 0–2000), `optimizePack`, `compactLayout` (default on; `false` keeps one readable file per item in the pack), `maxCompression`, `animate2dHeldItems`. Three more make packs smaller but are off by default, because nobody has tested them in a Bedrock client yet: `animationSheets` (all frames of an animated 3D item on one texture), `rootTextures` (textures in the pack's root folder, needs `compactLayout`) and `dropEnglishDuplicates` (leaves out translations equal to the English text). `menuBackgrounds` (beta) is off by default for the same reason: it draws menu-sized glyphs in chest titles as images behind the slots, through `ui/chest_screen.json`. Note: the hosted GitHub Pages site is browser-only — the API must be run on your own machine/server.

**Isolation, queue and limits:** conversions run in a bounded pool of long-lived child processes (`CONVERT_CONCURRENCY`, default 1) so work never blocks the API event loop and idle workers are reused; excess jobs queue up to `CONVERT_QUEUE_MAX` (default 8 → `503`), each job has a wall-clock timeout (`CONVERT_TIMEOUT_MS`, default 180000 → `504` and the child is killed), a per-worker V8 heap cap (`CONVERT_MEMORY_MB`, default 1536; this caps V8 old-space, not raw ArrayBuffer RSS) and upload/buffer byte accounting (`CONVERT_MAX_INFLIGHT_BYTES`, default 2 GiB across buffered uploads plus queued/running jobs). Env: `PORT`, `HOST` (default `127.0.0.1`), `PUBLIC_HOST` (comma-separated extra hostnames allowed in the `Host` header when binding `0.0.0.0`), `MAX_UPLOAD_BYTES` (default 512 MB, total across all multipart parts), `CORS_ORIGIN` (unset = no CORS headers; set to one exact origin to allow browser tools). Requests whose `Host` is not loopback (or `HOST`/`PUBLIC_HOST`) are rejected with `403`; a POST carrying an `Origin` other than `CORS_ORIGIN` is rejected with `403`; `/convert` accepts only `application/zip` (also `application/x-zip-compressed`, `application/octet-stream`) or `multipart/form-data` (`415` otherwise). Multipart accepts exactly one `pack` plus up to 16 `config` zips (a duplicate `pack` part is rejected); oversized bodies return `413`. Hosted GitHub Pages cannot reach the API — run it locally.

**Resource limits enforced in the converter (browser and API):** archive members must be clean relative paths (`..`, absolute/drive paths, Windows-unsafe names, trailing dots/spaces and control characters are rejected and reported as `ingest` errors); decompression is bounded (128 MB per zip entry, 512 MB per archive — shared across all plugin config zips — 200k entries, 256 MB for `.tar.gz`, 16 MB per embedded `.bbmodel` texture, 256 textures and 64 MB per model, 16k ModelEngine output files); PNGs are capped at 16384 px per side / 32 Mpx with the first chunk required to be IHDR, IDAT streams validated (zlib only, bounded to the scanline size) and compressed ancillary chunks (iCCP/zTXt/iTXt) bound-inflated to 4 MB before decoding; decoded textures are cached within a 64 Mpx LRU budget; generated atlases are capped at 4096×4096 and downscale (with an `approximated` report note) when a model's textures exceed it; the browser accepts up to 16 config zips of ≤ 256 MB each with a 512 MB aggregate cap. Output zip writing stores already-compressed entries (OGG/ZIP/JPEG, tiny files). The web UI optimizes every PNG with oxipng (level 2 by default; 4–6 with maxCompression, followed by a wider palette and colour-type search and a slower deflate of our own) and compresses the zip with `libdeflate-wasm` (level 6 default; 12 with maxCompression); the API/CLI fall back to fflate/pako unless a pool/deflater is injected. See `docs/benchmarks.md` for measured results.

## Repo layout

- `packages/core` — conversion engine (environment-agnostic TypeScript; usable from Node or browser)
  - `src/java` — Java pack parsing (models, item definitions, mcmeta) and the Java pack optimizer
  - `src/resolve` — model parent-chain resolution and variant flattening
  - `src/bedrock` — Bedrock emitters (geometry, attachables, animations, armor, manifest)
  - `src/convert` — pipeline stages
  - `src/audio` — lossless Ogg Vorbis recompression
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

## Limitations

- **Shaders / OptiFine / CTM:** core shaders, OptiFine/CTM `.properties`, emissive/ sky overrides have no Bedrock resource-pack equivalent; they are reported skipped, not converted.
- **Block tints:** Java `tintindex` faces render untinted on Bedrock (no biome/team color context in block geometry); occurrences are reported approximated. Fixed plugin color hints still tint 2D icons.
- **Blockstate fidelity:** only the supported mechanic host blocks are mapped; weighted/random variant arrays use the first variant and `uvlock` is ignored (both reported approximated); multipart states matching several parts render only the first matching pack model; non-mechanic host blockstates are reported skipped. Custom block models parented to vanilla templates outside the built-in library are still skipped with a skip entry.
- **Animation:** Bedrock item icons, armor layers and bow textures cannot flipbook-animate, so they are cropped to the first frame (reported approximated). On 3D items every animated texture is drawn as its own part with its own frames, so strips of different lengths each loop at their own pace; a strip is bounded at 2000 frames, and subsampled timelines are reported approximated.
- **Equipment:** only the first `humanoid`, `humanoid_leggings` and `wings` layer is converted; extra layers, `dyeable` masks and non-humanoid equipment kinds are reported approximated.
- **Fonts:** non-BMP code points and duplicate glyph definitions are reported approximated; vanilla font-sheet overrides without a pack font JSON provider are reported skipped.
- **Losslessness scope:** `verifyLosslessPacks` compares optimizer-on vs optimizer-off conversions of the same input at a fixed build time (pixels, decoded sound packets, JSON values with texture, geometry, animation and render controller references resolved, bytes, removals); it is not a Java-vs-Bedrock feature-equivalence proof. Optimizer-only dead-file/duplicate sweeps are the only removals allowed, and entries the archive reader could not extract fail verification.
- **Browser memory:** conversion runs in a Web Worker; large packs are limited by browser/worker memory rather than a fixed per-conversion cap, and the API's V8 heap cap does not bound raw `ArrayBuffer` RSS.

## Notes

- Modern item-model assets don't declare their host item in the pack (servers apply them via the `minecraft:item_model` component). Those map under a configurable fallback base item (default `minecraft:paper`) — see Advanced options.
- 3D icon fallback: a model texture is used as inventory icon. Provide a `sprites.json` at pack root (`{"<model id>": "<texture id>"}`) to override.
- Coordinate/animation math follows [java2bedrock.sh](https://github.com/Kas-tle/java2bedrock.sh) conventions; mappings follow the [Geyser custom items v2 format](https://geysermc.org/wiki/geyser/custom-items/).
