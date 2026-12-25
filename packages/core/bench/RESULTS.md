# Results

Every number below was measured on the six real packs in BASELINE.md;
every size change was checked by the lossless verifier. Scripts are in this
folder, raw numbers in `results/`.

## Default conversion, before → after (5 runs each, medians, sequential, idle machine)

| Pack | Input MB | .mcpack MB before → after | Δ size | Files | Build ms (median of 5) before → after | Peak RSS MB before → after | Byte-identical rebuilds before → after |
|---|---:|---:|---:|---:|---:|---:|---|
| CropAndKettle-v1.3.12-Resource-Pack | 7.73 | 7.65 → 7.49 | -2.2% | 1791 → 1791 | 4046 → 3965 (-2%) | 249 → 257 | no → yes |
| pack_3 | 1.22 | 1.24 → 1.21 | -2.6% | 1056 → 1056 | 1470 → 1368 (-7%) | 263 → 262 | no → yes |
| packitriedtoconvert | 6.85 | 52.90 → 52.57 | -0.6% | 15122 → 15122 | 77934 → 57329 (-26%) | 2249 → 786 | no → yes |
| resourcepack-66b2dcc | 1.93 | 1.10 → 1.01 | -8.4% | 1229 → 1229 | 2046 → 2264 (+11%) | 219 → 227 | no → yes |
| Stellarity-5.5.5-RP | 5.26 | 4.51 → 4.38 | -2.8% | 1147 → 1147 | 1307 → 1380 (+6%) | 233 → 245 | no → yes |
| UltimateRPGSurvivalTexturepack-1.21.4+ | 3.14 | 1.02 → 0.94 | -7.6% | 2122 → 2122 | 3280 → 2783 (-15%) | 270 → 270 | no → yes |

The `zip.write` stage got slower (114 → 505 ms on CropAndKettle, 1.1 → 4.2 s on
packitriedtoconvert) because every entry is now deflated to see whether it
shrinks. That is the price of the PNG-in-zip savings, and it is why the two
small sound-heavy packs build 6–11% slower at the median even though their
fastest runs barely moved (Stellarity 1,220 → 1,321 ms, resourcepack 2,039 →
1,983 ms). On the large pack the encoder work dominates: −26% time, −65% peak
memory.

"After" builds pin `--build-time`, so repeat builds are compared byte for
byte; "before" has no way to pin it.

Where the default-path gains come from:

| Change | Effect | Proof it is lossless |
|---|---|---|
| Zip: deflate every entry, keep it only where smaller (PNG/OGG were always stored, tiny text was deflated even when it grew) | PNG zip bytes −0.7% … −18.8% per pack (resourcepack −18.8%, Ultimate −12.9%, CropAndKettle −6.1%, pack_3 −5.9%, Stellarity −4.4%) | Zip-level only; Python `zipfile.testzip()` and Info-ZIP `unzip -t` pass; verifier passes |
| `alphaBleed` without a per-pixel allocation | packitriedtoconvert 79.6 s → 65.4 s | same SHA-256 output; 2000-image oracle test vs the old code |
| Indexed encoder counts colours a run at a time, caches the last index | 65.4 s → 46.8 s (`png.encode.indexed` 43.4 s → 27.7 s) | same SHA-256 output |
| geometryStage flushes encodes every 32 M queued pixels instead of once at the end | peak RSS 2,237 MB → 767 MB | same SHA-256 output |

## Max compression, before → after

Max mode (the web app's "Maximum compression" box) now
1. hands **every** PNG to the oxipng pool, not only files ≥ 4 KB, and
2. deflates each zip entry with both fflate and pako (a zlib port, already in the
   bundle via fast-png) and keeps the smaller.

Node, oxipng level 4 run in-process through the same codec the browser pool
uses (`bench/oxipngRecompressor.ts`), one run each:

| Pack | Max before | Max after | Δ | Verifier | Reproducible |
|---|---:|---:|---:|---|---|
| pack_3 | 1,208,024 | 1,151,036 | −4.7% | pass | yes |
| Stellarity | 4,466,762 | 4,259,299 | −4.6% | pass | yes |
| resourcepack-66b2dcc | 1,042,317 | 965,592 | −7.4% | pass | yes |
| UltimateRPG | 999,539 | 902,062 | −9.8% | pass | yes |
| CropAndKettle | 7,615,037 | 7,369,009 | −3.2% | pass | yes |

The extra work is real: single-threaded in Node, max mode went from 14.7 → 22.5 s
(pack_3) and 37.3 → 77.4 s (CropAndKettle). The browser spreads the oxipng
work over its worker pool.

Browser check (production build, `vite preview`, resourcepack-66b2dcc, max on):
conversion finished in 16 s on the worker pools, 735 textures recompressed,
download 965,575 B (matches Node; the 17 B difference is the manifest
timestamp), no console errors.

The levers that were measured and the choice (pack_3, PNG bytes as they land in the zip):

| Variant | PNG bytes in zip | Single-thread time | Verdict |
|---|---:|---:|---|
| default (no max) | 510,985 | – | |
| max today: oxipng L4, files ≥ 4 KB | 483,730 | 12.5 s | |
| oxipng L4, all files | 467,411 (−3.4%) | 17.9 s | **adopted** (browser pool parallelises it) |
| oxipng L6, all files | 467,134 (−3.4%) | 28.1 s | dropped: −0.06% more for +57% time |
| oxipng L4 + zopfli IDAT | 464,688 (−3.9%) | 46.5 s | dropped for the web: zopfli's wasm does not run in the browser |

| Text entries (JSON/lang) | pack_3 | CropAndKettle | packitriedtoconvert |
|---|---:|---:|---:|
| fflate level 9 | 479,899 | 340,029 | 3,183,621 |
| pako level 9 (zlib) | 462,416 (−3.6%) | 333,741 (−1.9%) | 3,036,522 (−4.6%) |
| time fflate → pako | 135 → 278 ms | 53 → 156 ms | 525 → 1,550 ms |

pako adopted for max mode. Zopfli on text entries goes further (−11.4% on
packitriedtoconvert) but takes 333 s and only runs in Node, so not adopted.

## Lossless verification

`src/verify/lossless.ts` compares an `optimizePack: false` build with an
optimized build of the same input at the same `buildTime`:

- PNGs: decoded pixels equal, compared at **16 bits per channel** with a
  decoder that is not the converter's (UPNG inflate/unfilter + colour expansion
  written from the spec; matches Pillow on 9/9 edge-case PNGs: colour keys,
  1-bit, grey+alpha, partial palette tRNS, Adam7);
- JSON: equal after sorting keys and replacing every texture path with the
  identity of the pixels it resolves to (so a merge that redirects to an
  identical texture is equal, a redirect to a different or missing one is not);
- everything else byte-identical;
- a file may only disappear if nothing could load it (unreferenced texture
  outside Bedrock's path-loaded roots, unreferenced sound, or a duplicate whose
  pixels survive); no file may appear.

It runs in CI (`test/losslessVerify.test.ts`, part of `pnpm test`) on a
fixture pack and on 25 random packs per run, and has mutation tests showing it
flags a changed pixel, a 16→8-bit quantisation, a reference redirected to the
wrong texture, a deleted path-loaded texture, changed bytes and extra files.

On the six real packs, default and max mode: **0 issues, all reproducible.**

| Pack | Reference → optimized | Duplicates merged | Dead textures / sounds removed |
|---|---:|---:|---:|
| CropAndKettle | 7,551,845 → 7,487,204 | 21 | 0 / 0 |
| pack_3 | 1,343,457 → 1,212,362 | 11 | 0 / 0 |
| packitriedtoconvert | 53,892,583 → 52,567,134 | 162 | 0 / 0 |
| resourcepack-66b2dcc | 1,095,823 → 1,010,660 | 16 | 62 / 0 |
| Stellarity | 4,598,248 → 4,382,347 | 60 | 6 / 8 |
| UltimateRPG | 1,023,509 → 938,384 | 2 | 0 / 0 |

## Reproducibility

`buildTime` (Unix seconds) pins the manifest version and zip mtimes; the CLI
reads `SOURCE_DATE_EPOCH`. Default stays "now", because a fresh manifest
version is what makes Bedrock clients re-download a re-converted pack. The zip
writer sorts entries, builds DOS time from UTC fields and writes no extra
fields. Proven by: three builds of each real pack hash identically
(`verify.mts`), CI tests for time-zone independence and insertion-order
independence (`test/zipWrite.test.ts`), and the random-pack property test.

## Bugs found, each with a test that failed before the fix

| Bug | Evidence | Test |
|---|---|---|
| tRNS colour-key transparency ignored for greyscale/RGB PNGs: background pixels came out as an opaque block of the key colour | Differential test vs Pillow: 2 of 9 cases wrong. Real files: Stellarity `ender_koi.png` (159 of 256 pixels should be transparent), one in pack_6 | `losslessVerify.test.ts`: "converter PNG decoder" ×2, "colour-keyed source texture stays transparent" |
| Optimizer re-encode dropped 16-bit precision (the 8-bit encode always won the size comparison) | 22 16-bit PNGs in one real pack; verifier flags `pixels` | fixture pipeline test + property test (fails with the fix disabled) |
| Output not reproducible: wall-clock manifest version and mtimes, local-time DOS timestamps | No pack built byte-identically at HEAD; 3/6 varied in size | `zipWrite.test.ts` (time zone, insertion order), verifier reproducibility |
| Tiny entries deflated larger than stored | 280 B of lang → 496 B in the zip | `zipWrite.test.ts` "deflates only entries that get smaller" |
| Every atlas held in memory until the end of the 3D stage | 2.26 GB peak RSS | measured (767 MB after); output SHA unchanged |

## Support matrix

Filled from conversions of real packs and from decoder tests. It does **not**
include loading packs in a Bedrock client: no client or Geyser server is
available here, so client-side cells say "untested" rather than guess.

| Input feature | Status | Evidence |
|---|---|---|
| Legacy packs (no/old `pack_format`, CMD overrides) | supported | resourcepack-66b2dcc, packitriedtoconvert convert, 0 errors |
| `pack_format` 64–107 (1.21.x – 26.x), `items/*.json` model definitions | supported | pack_3 (64), UltimateRPG (70), CropAndKettle and Stellarity (88) convert, 0 errors |
| Overlays (`pack.mcmeta` `overlays`, 1.20.2+) | supported (added after review): overlays covering the newest format the pack targets are applied, in list order; additive files merge | 8 of 16 surveyed packs use them; generated_4 has 12,267 overlay files. `test/overlays.test.ts` |
| PNG colour types 0/2/3/4/6, depths 1–16, tRNS, Adam7 | supported (colour keys fixed here) | matches Pillow 9/9 |
| 16-bit PNGs | kept bit-exact by the optimizer (fixed here) | verifier |
| Protected zips (fake sizes) | supported | packitriedtoconvert |

| Output (Bedrock client) | Status | Evidence |
|---|---|---|
| Zip methods | store + deflate only | Deflate was already used for every JSON entry, which the client reads; Python and Info-ZIP validate the new writer |
| Large packs | ≤ 65,535 entries and ≤ 4 GB (no ZIP64); the writer throws a clear error beyond that | largest real output: 15,122 entries, 53 MB |
| Non-ASCII entry names | UTF-8 flag set, as fflate did | – |
| Load on a real client / Geyser, per version | **untested** | needs a client; see decisions |

## Measured, not adopted (no number moved, or not mine to decide)

- **OGG metadata strip:** comment headers are ≤ 0.11% of OGG bytes
  (Stellarity 3,512 of 3.17 MB; CropAndKettle 0). Dropped.
- **oxipng level 6 vs 4** (shown above). Dropped.

## Overlay support (added after review)

Old code → new, default mode, one run each; verifier passes on every pack:

| Pack | Output files | Report: converted / approximated / skipped |
|---|---:|---|
| generated_4 (BetterModel + ItemsAdder overlays) | 4,008 → 5,391 | 1,328 / 1,037 / 57,557 → 1,895 / 1,384 / 57,620 |
| pack_6 | 2,218 → 2,219 | 1,521 / 634 / 515 → 1,527 / 636 / 513 |
| UltimateRPG | 2,122 → 2,122 | 1,066 / 1,139 / 45 → 1,069 / 1,140 / 44 |
| pack_2 (Nexo) | 1,029 → 1,029 | 197 / 113 / 86 → 199 / 113 / 86 |
| Stellarity (shader-only overlays) | 1,147 → 1,147 | 437 / 536 / 448 → 439 / 536 / 448 |

The extra "converted" lines include one report entry per applied overlay.
generated_4 also surfaced a verifier gap: its `pack.png` has every chunk CRC
and the zlib checksum deliberately broken (ItemsAdder protection). Java
ignores both; the verifier's decoder now does too, by recomputing only the
zlib checksum before UPNG decodes it.

## Decisions (resolved after review)

1. **Overlays: done.** Resolved for the newest Java pack format the pack
   itself targets (its `pack_format`, `min_format`, or the highest overlay
   lower bound), since Geyser servers run current Java. Matching overlays apply
   in list order; lang/sounds/atlases/fonts merge with the base; every overlay
   folder is removed afterwards. The report names what was applied and what was
   left out.
2. **Indexed PNG deflate level 9 → 8: done** (−37% deflate time, +0.024% size).
3. **pako for PNG IDATs, max mode only: measured, not added.** Once oxipng runs
   on every PNG, re-deflating IDATs with pako first saves 0 bytes on pack_3 and
   1 byte on resourcepack-66b2dcc: oxipng's own deflate already beats it.
4. **Zopfli in max mode: not added.** Over today's max mode it would take
   another ~2.0% off pack_3, ~0.45% off CropAndKettle and ~0.4% off
   packitriedtoconvert (text entries; +0.2% more from PNG IDATs), at minutes
   per pack, and only in Node: its wasm does not run in the browser.
5. **Reproducible by default: left as is.** The manifest version stays
   wall-clock unless `buildTime` / `SOURCE_DATE_EPOCH` is set.
6. **Client testing** is still open: one in-game load of a max-compression
   pack by a tester would close the last untested cell.

## Compact layout, sound recompression, wider PNG search (2026-12-24)

Where the bytes went: a zip stores 76 bytes of headers plus the file name twice
for every file, none of it compressed. On item-heavy packs that was 19–45% of
the `.mcpack`. PNG encoding has little left: searching palette orders, colour
types and filters far beyond oxipng level 4 saves 0.1–1.4% of PNG bytes.

Max compression, before (oxipng level 4, fflate/pako) → after (oxipng level 4 +
`crushPng`, compact layout, sound recompression, libdeflate 12):

| Pack | Before | After | Δ | Verifier | Reproducible |
|---|---:|---:|---:|---|---|
| UltimateRPG | 904,849 | 406,740 | −55.0% | pass | yes |
| pack_3 | 1,167,412 | 742,641 | −36.4% | pass | yes |
| resourcepack-66b2dcc | 1,076,459 | 817,365 | −24.1% | pass | yes |
| Stellarity | 4,372,987 | 3,848,096 | −12.0% | pass | yes |
| CropAndKettle | 7,423,459 | 7,069,847 | −4.8% | pass | yes |

The web app already used libdeflate, so about 1% of each gain is not new there.
Most of UltimateRPG's gain is 1,132 unused textures in `textures/items/<folder>`
that the old sweep mistook for vanilla paths. packitriedtoconvert was only
checked in default mode (49,601,377 bytes; lossless, reproducible); its
single-threaded max run takes too long.

| Change | Effect | Proof it is lossless |
|---|---|---|
| Compact layout: short names for textures and attachables, geometry / animation / render controller files merged and deduplicated | −3.8% … −33.4% | verifier resolves every reference to the pixels or definition behind it; mappings byte-identical |
| Ogg Vorbis: Huffman codebooks rebuilt for the file, pages repacked | −1.6% … −7.6% of sound bytes (0% on CropAndKettle, already optimized) | ffmpeg decodes both to identical PCM on ~320 files (`vorbis.mts`); each file is also re-parsed before it is used |
| `crushPng` after oxipng, images up to 512² | −0.1% … −1.4% of PNG bytes | decoded pixels equal, hidden colours included |

**Not tested in a Bedrock client.** Merged geometry files follow the documented
format, and vanilla ships merged animation files, but nobody has loaded one of
these packs in game yet. `compactLayout: false` turns the layout off.

### Java pack optimizer (`optimizeJavaPack`, `java.mts`)

| Pack | Before | After | Δ | `verifyJavaPack` issues |
|---|---:|---:|---:|---:|
| resourcepack-66b2dcc | 1,925,441 | 1,302,136 | −32.4% | 0 |
| packitriedtoconvert | 6,846,546 | 4,842,795 | −29.3% | 0 |
| pack_3 | 1,224,692 | 913,655 | −25.4% | 0 |
| UltimateRPG | 3,143,702 | 2,384,504 | −24.1% | 0 |
| Stellarity | 5,258,402 | 4,468,325 | −15.0% | 0 |
| CropAndKettle | 7,725,032 | 7,641,457 | −1.1% | 0 |

CropAndKettle's author already optimized its PNGs, JSON and sounds.

## Split animations, size inside the zip (2026-12-24, second pass)

`.mcpack` bytes. "Before" is the section above, at maximum compression;
packitriedtoconvert had only been measured in default mode.

| Pack | Before (max) | Web default now | Max now | Max Δ |
|---|---:|---:|---:|---:|
| packitriedtoconvert | 49,601,377 (default) | 3,606,604 | not run | −92.7% (default) |
| CropAndKettle | 7,069,847 | 5,745,466 | 5,744,795 | −18.7% |
| pack_3 | 742,641 | 663,690 | 662,512 | −10.8% |
| Stellarity | 3,848,096 | 3,735,244 | 3,732,119 | −3.0% |
| resourcepack-66b2dcc | 817,365 | 807,641 | 804,802 | −1.5% |
| UltimateRPG | 406,740 | 406,111 | 404,019 | −0.7% |

The web default now beats the old maximum on every pack.

`verify.mts --compact --libdeflate`: all six packs lossless and reproducible,
mappings unchanged. With `--oxipng` at level 4 the same holds for five;
packitriedtoconvert was not run at maximum, it takes too long in Node.

| Change | Effect | Check |
|---|---|---|
| One part per animated texture instead of an atlas per combination of frames | packitriedtoconvert −90.2%, CropAndKettle −18.4%, others 0 … −2.5% | `splitParts.mts`: 3.3 million faces, same place and pixels |
| Colour under transparent pixels cleared in model textures (entity materials sample the nearest pixel, alpha-tested ones skip these) | pack_3 −7.3%, others 0 … −0.9% | unit test; an opaque material keeps the bled colour |
| `crushPng` picks by size inside the zip, and runs at every level on images up to 64² and on mostly blank sheets | new default against old default, PNG bytes: −0.2% … −21% | decoded pixels equal, hidden colours included |
| Numbers cut to what a 32-bit float holds, similar geometries next to each other | together about −7% on packitriedtoconvert | verifier compares them as 32-bit floats |
| libdeflate level 12 for every zip, sounds included | −0.2% … −0.8%, under 0.5 s | – |

**Bug fixed on the way:** since 58c0345 (2026-07-31) face UVs were scaled by
`texture_size`, which garbled every model with an HD texture. Java UVs are
always 0–16. Baselines from before the fix are kept above as measured.

Measured and left out: blanking unused texels (nothing left after the UV fix),
UVs in 16 units (bigger), 3-character name tag, cube key and face order, faces
that are fully transparent, zopfli on text (≤ 0.08%), stored IDAT, merged files
over 4 MB (0.56%, costs phone memory), other colours for the icon ring (±0.5%).

Would need a test in a Bedrock client first: textures at the pack root,
`uv_anim` sheets for interpolated frames, leaving out translations equal to
en_US. They are switches now, see the next section.

## Own deflate, switches to test in game (2026-12-24, third pass)

### `zlibOptimal` (maximum compression only)

Size of the IDAT streams of a sample of each pack's textures against libdeflate
level 12, and milliseconds per texture. Every stream was inflated and compared.

| Raw size | Pack | zopfli, 60 iterations | `zlibOptimal`, 30 iterations |
|---|---|---:|---:|
| under 1.2 KB | UltimateRPG | −1.50%, 18 ms | −2.23%, 23 ms |
| under 1.2 KB | resourcepack-66b2dcc | −0.97%, 19 ms | −1.77%, 29 ms |
| under 1.2 KB | Stellarity | −2.29%, 75 ms | −2.38%, 36 ms |
| 1.2–5 KB | pack_3 | −0.83%, 162 ms | −1.63%, 97 ms |
| over 5 KB | pack_3 | −0.73%, 577 ms | −0.97%, 577 ms |
| over 5 KB | Stellarity | −1.13%, 587 ms | −1.37%, 467 ms |

In `crushPng` the two best encodings of images up to 64² go through it, and the
best one up to 256². `.mcpack` bytes at maximum compression:

| Pack | Before | Now | Δ |
|---|---:|---:|---:|
| UltimateRPG | 404,019 | 400,974 | −0.75% |
| pack_3 | 662,512 | 658,749 | −0.57% |
| resourcepack-66b2dcc | 804,802 | 802,279 | −0.31% |
| Stellarity | 3,732,119 | 3,724,577 | −0.20% |
| CropAndKettle | 5,744,795 | 5,740,409 | −0.08% |

It takes `crushPng` from about 12 to 95 ms per 16² texture and from 60 to 300 ms
per 64² one, so the default mode does not use it.

Java pack optimizer, which always uses the full search (`java.mts`, 0 issues):

| Pack | Before | Now | Δ against the original |
|---|---:|---:|---:|
| pack_3 | 913,655 | 911,964 | −25.5% |
| resourcepack-66b2dcc | 1,302,136 | 1,297,328 | −32.6% |
| UltimateRPG | 2,384,504 | 2,359,951 | −24.9% |
| Stellarity | 4,468,325 | 4,465,056 | −15.1% |
| packitriedtoconvert | 4,842,795 | 4,828,457 | −29.5% |
| CropAndKettle | 7,641,457 | 7,638,612 | −1.1% |

### Switches, off by default

Web default plus the switches, `.mcpack` bytes. **None of the three has been
tried in a Bedrock client.**

| Pack | Off | `animationSheets` | `rootTextures` | `dropEnglishDuplicates` | All three |
|---|---:|---:|---:|---:|---:|
| Stellarity | 3,735,244 | 3,448,525 (−7.7%) | – | 3,672,592 (−1.7%) | 3,380,938 (−9.5%) |
| packitriedtoconvert | 3,606,604 | 3,324,471 (−7.8%) | – | – | 3,295,489 (−8.6%) |
| UltimateRPG | 406,111 | – | 388,418 (−4.4%) | – | 388,418 (−4.4%) |
| CropAndKettle | 5,745,466 | 5,588,831 (−2.7%) | – | 5,731,359 (−0.2%) | 5,564,570 (−3.1%) |
| resourcepack-66b2dcc | 807,641 | – | – | – | 788,483 (−2.4%) |
| pack_3 | 663,690 | – | – | – | 656,835 (−1.0%) |

"–" was not measured on its own.

What the client has to do for each:

- `animationSheets`: apply a render controller's `uv_anim` in an attachable.
  Vanilla does it for entities, with the same `player_animated` material. That
  material draws back faces, which the default one-sided material does not.
- `rootTextures`: load a texture path without a folder.
- `dropEnglishDuplicates`: show the en_US text for a key the player's language
  lacks. Keys without one of the pack's own namespaces are always kept.

Checks: `splitParts.mts --sheets` compares 3.3 million faces, same place and
pixels; `verify.mts` with all three on is lossless for all six packs, five of
them at maximum compression.

## Review pass (2026-12-25)

Losslessness fixes, each with a test:

- The draw order of overlapping faces in one plane now survives splitting an
  animated model. Three crossbows and a greatsword in packitriedtoconvert were
  affected. The parts are drawn in an order that follows the overlaps, compared
  after rotation and rescaling, so all 603 models stay split; it costs 32 bytes.
  Checked on the emitted geometry against 1,200 random models with rotated
  elements (none reversed; before, about a fifth of the split ones were).
- `maxAnimationFrames: 1` no longer loses the animated parts of 3D items.
- The Java optimizer keeps files whose names differ only in case, and of two
  entries with one name the last, which is the one Java's `ZipFile` returns.

Speed, CPU time per texture for `crushPng` with the slow deflate (average of a
sample from the packs, old and new code run side by side):

| Texture | Before | Now |
|---|---:|---:|
| 16² | 82 ms | 51 ms |
| 32² | 174 ms | 137 ms |
| 64² | 344 ms | 256 ms |
| 128² | 891 ms | 483 ms |
| 256² | 4066 ms | 3174 ms |

It skips candidates with the same bytes as an earlier one (38% of them), and the
deflate itself does the same work with fewer allocations. Part of the time saved
goes into a third finalist for the slow deflate. `.mcpack` bytes at maximum
compression: pack_3 658,718, UltimateRPG 400,813, resourcepack-66b2dcc 802,214,
Stellarity 3,724,494, CropAndKettle 5,740,192.

Unzipping small entries in one step instead of as a stream cuts the CPU time to
read a pack of many small files by half or more (UltimateRPG 265 → 47 ms,
resourcepack-66b2dcc 156 → 46 ms), with the same bytes out.

In the browser, a texture that runs into the time limit keeps oxipng's result, and
when workers cannot start at all the pass gives up at once (23 s → 0.8 s on
pack_3). Tried in Chrome with replies held back, libdeflate blocked and the
worker file missing.

Checks: `verify.mts` with web defaults and `java.mts --fast` on all six packs;
`verify.mts` at maximum compression on all six (packitriedtoconvert, 3,584,302
bytes, just before the last change to the draw order);
`splitParts.mts --sheets` on all six. No differences. Reading as the Java
optimizer does gives what Java's `ZipFile` gives on 300 random zips with
duplicate and case-variant names.
