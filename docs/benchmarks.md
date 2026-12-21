# Browser codec & compression benchmark (2026-12-21)

Primary deployment is the **client-side Web UI on GitHub Pages**: static hosting,
no COOP/COEP headers, so only single-threaded WebAssembly without
`SharedArrayBuffer` is deployable. The bake-off below used only browser-runnable
packages (executed in Node 22 for repeatability; no native addons).

## Candidates

| Area | Baseline | Tested alternatives |
| --- | --- | --- |
| ZIP deflate | `fflate` level 9 (built into `writeZip`) | `libdeflate-wasm` 1.0.0 raw DEFLATE levels 6/9/12 (64 KB wasm, sync after `init()`, MIT) |
| PNG optimize | custom `encodePng` (filter + indexed/RGBA) | `@jsquash/oxipng` 2.3.0 WASM (already shipped in web app) levels 2/4/6 |
| PNG codec | `fast-png` decode + custom encode | `@blazediff/codec-png-wasm` 6.1.3 (spng/fdeflate Rust+WASM SIMD) |

## Results

### 1. ZIP deflate — synthetic pack corpus (292 files, 1.49 MB raw; generated textures, noisy/passthrough textures, 200 geometry JSONs, manifest)

| Compressor | Time | Total deflated size | vs baseline |
| --- | ---: | ---: | ---: |
| fflate level 9 (baseline) | 67 ms | 229.6 KB | — |
| libdeflate-wasm level 6 | **12 ms** | 211.9 KB | **−7.72%** |
| libdeflate-wasm level 9 | 24 ms | 211.0 KB | −8.11% |
| libdeflate-wasm level 12 | 424 ms | 207.1 KB | −9.81% |
| `writeZip` full baseline | 80 ms | 269.6 KB | — |

Per-entry policy unchanged (already-compressed extensions and <64 B entries are
stored). **Default level 6** is ~5× faster and 7.7% smaller than the baseline;
optional `maxCompression` uses level 12.

### 2. PNG encode/optimize (same image, current encoder vs blazediff vs oxipng)

| Image | Current `encodePng` | blazediff WASM encode | oxipng level 2 | oxipng level 4 | oxipng level 6 |
| --- | --- | --- | --- | --- | --- |
| gradient 128² (cutout alpha) | 12.5 ms / 1.5 KB | 0.4 ms / 19.6 KB | 17 ms / **0.9 KB** | 89 ms / 0.9 KB | 187 ms / 0.9 KB |
| noise 128² | 1.1 ms / 1.2 KB | 0.3 ms / 7.0 KB | 13 ms / **0.9 KB** | 57 ms / 0.9 KB | 98 ms / 0.9 KB |
| gradient 512² | 86 ms / 39.7 KB | 4.1 ms / 310 KB | 175 ms / 7.5 KB | 739 ms / **7.1 KB** | 1867 ms / 7.1 KB |
| noise 256² | 3.2 ms / 1.4 KB | 0.8 ms / 1.7 KB | 33 ms / 1.2 KB | 224 ms / **1.1 KB** | 513 ms / 1.1 KB |

Decode-only (no precheck): current `decodePng` 1.5 ms / 12.0 ms on the 128²/512²
gradient; blazediff decode 0.26 ms / 0.93 ms. blazediff is ~5–8× faster at
decoding, but its encoder produces far larger files (no palette/indexed search)
and adds ~150 KB wasm. **Not adopted**: decode is not the bottleneck after the
oxipng/deflate wins, and swap risk (protected-PNG repair, palette/16-bit
semantics) outweighs the gain.

### 3. Rich fixture end-to-end (rich-pack-java.zip + rich-config.zip, 22 files)

| Mode | Wall time (in-process pool sim) | `.mcpack` size | Optimizer note |
| --- | ---: | ---: | --- |
| Baseline (fflate, no oxipng) | 69 ms | 7242 B | 29 B saved |
| oxipng level 2 (sequential sim) | 60 ms | 7131 B | 74 B saved, 2 PNGs optimized |
| oxipng level 4 (sequential sim) | 97 ms | 7135 B | 84 B saved, 6 PNGs optimized |
| oxipng level 2 + libdeflate 6 | **35 ms** | **7127 B** | 74 B saved, 2 PNGs optimized |

Real browser pools run oxipng across cores; the sequential simulation is an
upper bound on wall time. The rich fixture is tiny (no large textures), so the
large-file PNG table above is the better indicator of compression wins.

## Implemented

- **`libdeflate-wasm` for ZIP compression in the browser** (`apps/web` dependency;
  `apps/web/src/worker/convert.worker.ts` initializes it and passes `zipDeflater`
  to `convertPack`; core's `writeZip` accepts an injected raw-DEFLATE function;
  falls back to fflate if wasm init fails). Default level 6, `maxCompression`
  level 12. Vite emits the 64 KB wasm as a separate `dist/assets/libdeflate-*.wasm`.
- **oxipng lossless PNG pass enabled by default in the browser** at level 2
  (parallel worker pool; maxCompression raises to selected level 4–6). Core
  `optimizeStage` now runs the recompressor whenever one is injected, not only
  when `maxCompression` is set; CLI/API without a pool keep the opt-in gate.
- Bundle impact: conversion worker 505.3 KB → 508.6 KB (+3.3 KB gzip negligible),
  plus separate `libdeflate-*.wasm` 64.2 KB (loaded once per conversion worker);
  oxipng wasm assets were already shipped for maxCompression (now used by
  default).
- Verified in the real production build served by `vite preview`: upload rich
  pack + config via the UI → “Conversion complete”, all expected download
  cards present.

## Rejected / deferred

- **blazediff WASM PNG encoder**: much larger output, incompatible with our
  indexed/palette/tiny-texture goal; decode-only swap deferred.
- **Multiple pako/fflate candidates**: pako is slower than fflate; libdeflate
  beats both on size and speed.
- **WASM threads / SharedArrayBuffer**: cannot be enabled on GitHub Pages without
  COOP/COEP headers; oxipng single-thread pool across Web Workers is retained.
- **Native libraries / streaming server/API optimizations**: not relevant to the
  primary client-side deployment.
