# Architecture & Design — GeyserConverter

Status: implemented after the round-3 review (`audit/review3/architecture.md`).
This document is the current architecture contract: module boundaries, resource
policy, naming, pipeline ownership, report contract, host seams and the roadmap
items that remain deliberately unimplemented.

## 1. Shape

```
packages/core (pure: no node:, no process, one public entry src/index.ts)
  io/        archive readers, path guard, deterministic zip writer, VFS
  java/      JavaPack view, lenient/typed JSON, models, variants, config parsers, merge/overlays
  resolve/   parent-chain resolution and sprite layers
  image/     PNG codec + fail-closed precheck, LRU texture cache, atlas, icon renderer, encode queue
  bedrock/   pure emitters: geometry, attachables, animations, armor, manifest, display-entity YAML
  data/      static tables: vanilla texture map, lang keys, built-in model parents
  naming/    one sanitiser, path templates, path budgets
  modelengine/ .bbmodel → GeyserModelEngine input bundle
  report/    sanitised report sink, timings
  policy.ts  DEFAULT_LIMITS / Limits / resolveLimits
  convert/   context, pipeline orchestration, 15 stages
  verify/    lossless verifier (oracle for the optimizer)
apps/web     React + Vite; conversion in a Web Worker; encode/zopfli worker pools
apps/api     Node HTTP adapter; bounded pool of long-lived forked converter children
```

Dependency rules (enforced by review, not lint): `data`, `bedrock`, `policy`,
`naming`, and `io` are leaves or near-leaves; `resolve` never imports stages;
stages must not import each other (shared helpers live in `naming`, `image`,
`policy`, `util`); `core` never imports apps; hosts only import
`@geyser-converter/core`.

## 2. Resource policy (R1 — implemented)

`packages/core/src/policy.ts` owns the numeric caps. `Limits` is a plain,
serialisable object; `DEFAULT_LIMITS` keeps the audited values; `resolveLimits`
merges positive overrides. `ConvertOptions.limits` lets a host or test shrink
caps, and `ConversionContext.limits` carries the resolved policy to stages.

Current wiring:

| Limit | Value | Consumer |
| --- | --- | --- |
| `zipEntryBytes` / `zipArchiveBytes` / `zipEntries` | 128 MB / 512 MB / 200k | `io/zipReader.ts` (re-exported for compatibility) |
| `tarBytes` / `tarEntries` / `tarMetadataBytes` | 256 MB / 200k / 16 KB | `io/tar.ts` |
| `pngDim` / `pngPixels` / `pngRawBytes` / `pngAncillaryBytes` | 16384 / 32 Mpx / ~288 MB / 4 MB | `image/png.ts` fail-closed precheck |
| `textureCachePixels` | 64 Mpx | `TextureCache` constructed from `ctx.limits` in pipeline |
| `atlasDim` / `atlasPixels` | 4096 / 16.7 Mpx | `image/atlas.ts` |
| `encodeFlushPixels` / `encodePoolThreshold` | 32 Mpx / 24 | `image/encodeQueue.ts` via `ctx.limits` in items and geometry stages |
| `configZipsMax` / `configZipBytes` | 16 / 512 MB shared | `java/oraxen.ts` |
| `maxAnimationFrames` | 2000 hard ceiling | `geometryStage.ts` (applied even when caller asks for more) |

Remaining work (tracked in §8): move the few stage-local constants
(`MAX_MCMA_FRAMES`, fonts, blocks, paintings, ModelEngine caps) onto `ctx.limits`
so a host can define one worst-case memory sum.

## 3. Naming & path construction (R2 — implemented)

`packages/core/src/naming/packNaming.ts` is the single naming module:

- `safeName(id)` — lowercase, non-alphanumerics folded to `_`, trimmed.
- `sanitizeIdentifier(id)` — `safeName` + `avoidWindowsDeviceName`.
- `PATH_TEMPLATES` — functions from name to the longest emitted path for icons,
  tinted icons, held-animation frames, armor layers, block textures, bow stages,
  atlases and ModelEngine files. Stage code derives reserved budgets from the
  same constants instead of counting literals in each file.
- `terrainTextureKey(textureId)` — shared by blocks and flipbooks.

`util/generatedName.ts` allocates unique names per namespace (`icon`, `model`,
`block`, `armor`) with a seed→name memo and O(N) suffix search, and applies
Windows device-name avoidance. `itemsStage` re-exports `safeName` only for
backward compatibility; stages import `naming/` directly (the former stage→stage
import cycle is gone).

## 4. Encoding and memory ownership (R3 — implemented)

`packages/core/src/image/encodeQueue.ts` is the one deferred PNG encode queue:

- accumulates `{ path, image }` jobs, tracks queued RGBA pixels;
- `enqueue` awaits a flush when the pixel budget is crossed, so a long model or
  variant list cannot queue gigabytes;
- `flush` batches pool-sized work, catches encoder rejection, validates the
  returned array and falls back to in-process `encodePng` per job;
- errors are reported through the caller's `onError` callback.

Items and geometry stages both use it, with per-stage report labels. Stage-local
caches remain bounded (`TextureCache` 64 Mpx LRU; geometry strip cache 32 Mpx).
`cleanup()` hooks on `PipelineStage` (releasing stage caches explicitly after a
stage) are the next increment in §8.

## 5. Report contract (R5 — implemented)

`ConversionReport.add` sanitises stage/source/output/detail through
`safeReportText` and caps entries per stage (5000) with a trailing approximated
summary entry. `toJSON()` emits:

```json
{ "ok": true, "summary": { "converted": 0, "approximated": 0, "skipped": 0, "error": 0 }, "entries": [] }
```

`ok` is `summary.error === 0`. Hosts may use it without changing the
downloadable zip contract.

## 6. Pipeline decomposition (R6 — partially implemented)

`bedrock/displayEntity.ts` now owns the GeyserDisplayEntity mappings and config
YAML emitters (previously private functions at the bottom of `pipeline.ts`).
`pipeline.ts` remains the composition root for ingest, merge accounting,
ModelEngine post-step, result assembly and zip writing. Planned extractions:
`convert/reportMerge.ts`, `modelengine/postStep.ts`, `convert/result.ts`.

## 7. Host isolation

- **Web:** conversion runs in a module Web Worker through Comlink; encode and
  oxipng pools spawn lazily, replace dead workers, and bound every job with a
  timeout. Lossless optimization is on by default: oxipng level 2 over every PNG
  plus `crushPng` on small images and glyph sheets (maxCompression raises oxipng to
  level 4–6, crushes images up to 512² and runs the best encodings of images
  up to 256² through `image/deflateOptimal.ts`) and `libdeflate-wasm` raw DEFLATE for
  the zip (level 12), both single-threaded/WASM and
  GitHub-Pages compatible (see `docs/benchmarks.md`). Config zips are capped at
  16 files / 256 MB each / 512 MB aggregate before reading, passed by structured
  clone and used directly (no triple copy). Cancel rejects the pending
  conversion promise and terminates the worker.
- **API:** `ConvertPool` keeps up to `CONVERT_CONCURRENCY` long-lived forked
  children, queues up to `CONVERT_QUEUE_MAX` jobs, enforces
  `CONVERT_TIMEOUT_MS` (clamped to the `setTimeout` maximum) and
  `CONVERT_MEMORY_MB`, and tracks buffered upload bytes plus queued/running job
  bytes against `CONVERT_MAX_INFLIGHT_BYTES`. Upload bodies reserve bytes
  before reading (declared `Content-Length` upfront, chunk overage as it
  arrives), reject duplicate `pack` parts, enforce the media-type allowlist,
  and map oversize to 413 / busy to 503 / timeout to 504. Spawn errors detach
  and replace the slot; stale child events and send callbacks cannot settle a
  newer job.

## 8. Roadmap (remaining review recommendations)

Ordered by leverage; each is independently shippable:

1. **Finish R1:** move remaining stage-local caps into `policy.ts`/`ctx.limits`
   and document the worst-case worker memory sum alongside `CONVERT_MEMORY_MB`.
2. **Finish R3:** optional `PipelineStage.cleanup(ctx)` called in `finally` by
   the stage loop; release per-stage caches deterministically.
3. **R4 request seam:** introduce `ConvertRequest` (user input + `configZips`),
   `ResolvedConfig` (frozen options + parsed hints/sources/stats) and
   `HostCapabilities` (encoder/recompressor); delete dead `namespaces`,
   duplicated `configZipProvided`/`hintCount` plumbing; validate inputs once.
5. **R8 provenance (foundation implemented):** `VirtualFs.write`/`writeText`/`writeJson`
   accept `{ origin, stage }`, `originOf(path)` reports it, and generated icon/atlas
   writes from items/geometry and block textures are tagged; `optimizeStage` skips
   re-encoding `origin === "generated"` files even without a path prefix. Next:
   tag every generated emitter and drive the dead-file sweep from declarations
   instead of the JSON reference scan.
6. **R9 test harness (partially implemented):** `test/review3.test.ts` covers the
   round-3 regressions and a path/report invariant (clean paths ≤ 79 chars, report
   `ok`). Next: shared `test/helpers`, full invariant suite (report caps, texture
   reference resolution, encoder batch caps, overlapping conversions), API HTTP
   tests, golden snapshot, `tsconfig.tools.json` for scripts/bench.
7. **R10 typed boundaries:** per-file validators for `readJson`/model/variant/
   mcmeta shapes so malformed input produces report entries rather than
   exceptions; delete duplicated `McmetaAnimation` interfaces.
8. **R11 typed stage channels:** `StageId`, declarative `consumes`/`produces`,
   no cross-stage mutation of definitions (armor attaches extras through a
   returned map applied by packaging).
9. **R12 plugin parser registry:** explicit phases for Oraxen/Nexo/ItemsAdder/
   CraftEngine/HMCCosmetics/datapack parsers.
10. **R4 request seam:** introduce `ConvertRequest` (user input + `configZips`),
    `ResolvedConfig` (frozen options + parsed hints/sources/stats) and
    `HostCapabilities` (encoder/recompressor); delete dead `namespaces`,
    duplicated `configZipProvided`/`hintCount` plumbing; validate inputs once.
11. **R7 shared protocol:** one `ConvertRequest`/`ConvertResponse` type shared by
    core, API worker, web worker and tests; API integration tests with an
    injectable child factory.
12. **R13 API artifact + CI:** bundle the API/worker so production does not need
    `tsx` at runtime; CI runs typecheck, tests, web build, API smoke.

## 9. Invariants to preserve

- Core stays environment-agnostic; no Node/browser globals beyond
  `globalThis.performance`/`TextEncoder`/`TextDecoder`.
- Deterministic output: sorted paths, fixed UTC zip timestamps and build time.
- Fail-closed on untrusted bytes: archive budgets, path guard, PNG IHDR/zlib/
  ancillary prechecks, size caps; only explicit bomb errors may retain budget.
- Never silently drop a category: unsupported/approximated assets produce a
  report entry (see README Limitations).
- Optimizer changes only what the client cannot see; `verify/lossless.ts`
  compares optimizer-on vs optimizer-off and fails closed on unverifiable input.
- Animated 3D items are split into parts: one geometry and render controller for
  everything still, one per animated texture (`geometryStage.ts`). Still textures that
  overlap an animated face in the same plane and come later in the model get a part
  drawn last, so what is on top does not change. `bench/splitParts.mts`
  checks that this draws the same faces and pixels as a whole atlas per frame.
- Face `uv`s are always 0–16. `texture_size` is Blockbench metadata; never scale by it.
- `compactStage` runs last. It renames and merges files inside the pack only: ids
  that the Geyser mappings mention, vanilla texture paths and public item
  identifiers keep their names. Names start with a tag derived from the pack
  name, because equal paths override each other when a client stacks two packs.
- `java/optimizeJavaPack.ts` never renames or merges: Java finds assets by path.
  `verifyJavaPack` checks its output.
