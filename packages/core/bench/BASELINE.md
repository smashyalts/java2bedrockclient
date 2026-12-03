# Baseline (HEAD 8ef5699, before any change)

Measured on Windows 11, Node 24.13, one conversion per process (`bench/build.mts`),
5 runs per pack, medians. Six real packs, chosen to cover legacy and modern
formats, a protected zip, sounds, fonts and a large animated pack.

Reproduce: `node --no-warnings --experimental-transform-types --import ./ts-resolve.mjs baseline.mts 5 <label> <packs...>`
from `packages/core/bench`. Raw numbers: `results/before-clean.json`.

## Size, time, memory, determinism

| Pack | Input bytes | .mcpack bytes | Files | Build ms median (min–max) | Peak RSS MB | Identical across 5 runs |
|---|---:|---:|---:|---:|---:|---|
| CropAndKettle-v1.3.12-Resource-Pack | 7,725,032 | 7,652,875 | 1791 | 4,046 (3,700–5,033) | 249 | no |
| pack_3 | 1,224,692 | 1,244,462 | 1056 | 1,470 (1,329–1,821) | 263 | no (size varies too) |
| packitriedtoconvert | 6,846,546 | 52,902,112 | 15122 | 77,934 (75,329–78,929) | 2249 | no |
| resourcepack-66b2dcc | 1,925,441 | 1,103,674 | 1229 | 2,046 (2,039–2,312) | 219 | no |
| Stellarity-5.5.5-RP | 5,258,402 | 4,509,987 | 1147 | 1,307 (1,220–1,389) | 233 | no |
| UltimateRPGSurvivalTexturepack-1.21.4+ | 3,143,702 | 1,015,655 | 2122 | 3,280 (2,842–3,328) | 270 | no |

**No pack converted to the same bytes twice.** The manifest version and every
zip entry's mtime come from the wall clock, and fflate builds the DOS
timestamp from *local* time fields, so the same build also differed between
time zones. pack_3 even changed *size* between runs (the manifest version's
digit count varies); in an earlier, noisier run three of the six did.

## Output by file type (zip bytes)

| Pack | PNG files / zip bytes | JSON files / zip bytes | OGG files / zip bytes | lang |
|---|---:|---:|---:|---:|
| CropAndKettle | 1253 / 2,002,744 (stored) | 465 / 216,766 | 61 / 4,968,068 (stored) | 12 / 123,263 |
| pack_3 | 256 / 543,085 (stored) | 800 / 479,899 | – | – |
| packitriedtoconvert | 12120 / 46,808,858 (stored) | 2875 / 3,183,375 | 1 / 2,525 | 126 / 496 from 280 raw |
| resourcepack-66b2dcc | 781 / 433,170 (stored) | 434 / 173,506 | 8 / 236,925 | 6 / 1,956 |
| Stellarity | 705 / 709,818 (stored) | 289 / 118,041 | 138 / 3,009,752 | 15 / 432,356 |
| UltimateRPG | 2120 / 598,642 (stored) | 2 / 10,754 | – | – |

Two things stand out: PNGs were always stored, never deflated, and the 126
tiny `.lang` files of packitriedtoconvert came out *larger* deflated than raw
(496 B vs 280 B).

## Profile (packitriedtoconvert, `node --cpu-prof`, self time)

| Self time | Share | Function |
|---:|---:|---|
| 23.4 s | 31.4% | fflate deflate (`dflt`) — the indexed PNG encoder's level-9 IDAT |
| 17.1 s | 22.9% | `alphaBleed` (png.ts) — a tuple array + iterator allocated per transparent pixel |
| 7.6 s | 10.2% | `encodeIndexedPng` — three Map operations per pixel |
| 6.0 s | 8.0% | garbage collector |
| 4.3 s | 5.8% | `fastHash` (atlas dedup keys) |
| 3.2 s | 4.2% | `encodePng` |
| 1.6 s | 2.1% | geometryStage `run` |
| 1.1 s | 1.5% | png.ts anonymous (timeOp wrapper) |
| 0.9 s | 1.2% | pako `longest_match` (UPNG RGBA encode) |
| 0.9 s | 1.2% | fflate `hTree` |

Stage view: items-3d 74.6 s of 79.6 s; `png.encode.indexed` 46.4 s.
Peak RSS 2.26 GB: geometryStage queued every atlas's RGBA (414 M pixels
on this pack) and encoded them all in one flush at the end.

## Not measurable here

- **"Last shipped pack" diff.** The converter has no shipped artifact of its
  own; every pack is a user's conversion. The comparison that stands in for it
  is optimized vs unoptimized output of the same input (the lossless verifier).
- **Client load logs.** No Bedrock client or Geyser server is available in this
  environment, so there is no `latest.log` baseline. See the support matrix in
  RESULTS.md for what was established instead.
