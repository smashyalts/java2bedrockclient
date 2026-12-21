import type { ConversionContext, PipelineStage } from "../context.js";
import { createImage, decodeCached, encodePng, type RgbaImage } from "../../image/png.js";
import { parseResourceLocation } from "../../java/javaPack.js";

interface FontProvider {
  type: string;
  file?: string;
  height?: number;
  ascent?: number;
  chars?: string[];
}

interface FontAsset {
  providers?: FontProvider[];
}

interface GlyphPlacement {
  page: number;
  index: number;
  image: RgbaImage;
  sx: number;
  sy: number;
  w: number;
  h: number;
  /** Java bitmap-provider ascent — higher means drawn higher up the line. */
  ascent: number;
  /**
   * Java bitmap-provider `height`: how tall the glyph renders, in the same
   * units as the 8px text line, *regardless* of its source resolution. This is
   * the only size that matters — two glyphs sharing a height render the same
   * size in Java even if one ships an 8px texture and the other a 96px one.
   */
  height: number;
}

/**
 * Ascents beyond this are positioning tricks, not glyph metrics: packs push a
 * glyph far off-screen (e.g. ascent -42069) to hide it. Bedrock cannot offset
 * that far, so rendering such a glyph normally would make a deliberately hidden
 * element visible — drop it instead.
 */
const MAX_SANE_ASCENT = 64;

/**
 * Sheet size ceiling. Bedrock clients cap resource-pack textures at 4096 on
 * desktop and lower on mobile; a sheet over the cap fails to load and takes
 * every glyph on that page with it. 2048 (128px cells) is comfortably inside
 * every platform's limit and still far finer than vanilla's 16px cells.
 */
const MAX_CELL = 128;

/**
 * Cell fraction the page's typical glyph is drawn at.
 *
 * Bedrock has no per-glyph height metric: a glyph's rendered size is set by how
 * much of its cell the art covers. So Java's `height` has to become a coverage
 * fraction, and something has to anchor it. The page's median height renders at
 * this much of its cell, everything else in proportion, clamped to a full cell
 * — a glyph can't be drawn larger than the cell holding it, which is why Java
 * heights well above the median (banners meant to tower over the text) come out
 * smaller than they do in Java.
 *
 * 0.75 matches the coverage of glyphs that were already rendering at a sensible
 * size before heights were honoured at all.
 */
const MEDIAN_COVERAGE = 0.75;

/**
 * Codepoint pages we must never emit a sheet for.
 *
 * A `font/glyph_XX.png` *replaces* Bedrock's own sheet for that page — the 256
 * cells we leave transparent are not "unset", they're blank characters. Page 00
 * is Basic Latin + Latin-1: every letter, digit and punctuation mark in ordinary
 * text. Packs routinely override two or three ASCII codepoints for decoration
 * (ItemsAdder skins `A`, `!` and `@` for its GUI titles), and honouring that
 * would erase the entire alphabet to gain three ornaments.
 */
const RESERVED_PAGES = new Set([0x00]);

/** Maximum `chars` rows accepted from one bitmap provider. */
const MAX_CHARS_ROWS = 256;
/** Maximum code points accepted per `chars` row. */
const MAX_CHARS_ROW_CODE_POINTS = 256;
/** Maximum glyph sheets emitted from one conversion. */
const MAX_FONT_PAGES = 32;

/** Count code points without spreading the string into an array. */
function codePointCount(text: string, stopAt = Infinity): number {
  let n = 0;
  for (const _ of text) {
    n++;
    if (n >= stopAt) break;
  }
  return n;
}

/**
 * Take at most `max` code points from a string without first materialising all
 * of them (`[...row]` on a 100 MB row allocated ~1 GB of array slots, R2-19).
 */
function limitCodePoints(text: string, max: number): { text: string; truncated: boolean } {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    if (count >= max) return { text: text.slice(0, i), truncated: true };
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    count++;
  }
  return { text, truncated: false };
}

/**
 * Converts bitmap font providers into Bedrock glyph page sheets
 * (font/glyph_XX.png — a 16×16 grid of the 256 codepoints in page XX).
 *
 * Bedrock renders glyph cells at their native pixel data (advance from the
 * opaque width), so — matching known-working converters — glyphs are drawn at
 * NATIVE resolution anchored top-left, and a page's cell is sized to the
 * glyphs on it, bounded by {@link MAX_CELL} and ignoring outliers
 * ({@link OUTSIZED_RATIO}). Java's per-provider `height` has no Bedrock
 * equivalent; `ascent` is baked into the glyph's position within its cell.
 *
 * Note what a sheet means: writing `font/glyph_XX.png` replaces Bedrock's whole
 * sheet for that page, so a page we emit must be one we can fill — see
 * {@link RESERVED_PAGES}.
 */
export const fontsStage: PipelineStage = {
  name: "fonts",
  run(ctx: ConversionContext): void {
    // Pass 1: collect all glyphs with their source regions.
    const placements: GlyphPlacement[] = [];
    const taken = new Set<number>(); // page<<8 | index — first definition wins
    const consumedFontTextures = new Set<string>();
    let hiddenGlyphs = 0;
    let placementCapHit = false;

    for (const ns of ctx.java.namespaces()) {
      const prefix = `assets/${ns}/font/`;
      for (const path of ctx.java.list({ prefix, suffix: ".json" })) {
        const asset = ctx.java.readJson<FontAsset>(path);
        if (!Array.isArray(asset?.providers)) continue;
        let glyphs = 0;
        for (const provider of asset.providers) {
          // Per-provider isolation (R-27): a malformed provider (null, chars
          // rows that are not strings, non-array chars) used to throw out of
          // the stage and discard every glyph collected so far.
          try {
          if (provider === null || typeof provider !== "object") {
            ctx.report.error("fonts", path, "font provider is not an object — skipped");
            continue;
          }
          if (provider.type !== "bitmap") {
            ctx.report.skipped("fonts", path, `font provider type "${provider.type}" has no Bedrock equivalent`);
            continue;
          }
          const rawChars: unknown = provider.chars;
          if (
            provider.file === undefined ||
            !Array.isArray(rawChars) ||
            rawChars.length === 0 ||
            rawChars.length > MAX_CHARS_ROWS ||
            !rawChars.every((row) => typeof row === "string")
          ) {
            ctx.report.error(
              "fonts",
              path,
              Array.isArray(rawChars) && rawChars.length > MAX_CHARS_ROWS
                ? `bitmap provider has ${rawChars.length} chars rows (max ${MAX_CHARS_ROWS}) — skipped`
                : 'bitmap provider has a malformed "chars" table — skipped',
            );
            continue;
          }
          const chars = rawChars as string[];

          const loc = parseResourceLocation(provider.file.replace(/\.png$/, ""));
          const texPath = `assets/${loc.namespace}/textures/${loc.path}.png`;
          consumedFontTextures.add(texPath);
          const image = decodeCached(ctx.java.read.bind(ctx.java), texPath, ctx.textureCache);
          if (image === undefined) {
            ctx.report.skipped("fonts", path, `bitmap font texture ${provider.file} missing`);
            continue;
          }

          const ascent =
            typeof provider.ascent === "number" && Number.isFinite(provider.ascent) ? provider.ascent : 0;
          if (Math.abs(ascent) > MAX_SANE_ASCENT) {
            for (const row of chars) hiddenGlyphs += codePointCount(row);
            continue;
          }
          const glyphHeight =
            typeof provider.height === "number" && Number.isFinite(provider.height) && provider.height > 0
              ? provider.height
              : 8;

          const rows = chars.length;
          const cols = codePointCount(limitCodePoints(chars[0]!, MAX_CHARS_ROW_CODE_POINTS).text);
          if (cols === 0) continue;
          const cellW = Math.floor(image.width / cols);
          const cellH = Math.floor(image.height / rows);
          if (cellW < 1 || cellH < 1) {
            ctx.report.approximated(
              "fonts",
              path,
              `bitmap provider grid ${cols}x${rows} exceeds its ${image.width}x${image.height} texture — provider skipped (zero-size cells)`,
            );
            continue;
          }
          let truncatedGlyphs = 0;
          let duplicateGlyphs = 0;
          let nonBmpGlyphs = 0;

          for (let row = 0; row < chars.length && placements.length < 0x10000; row++) {
            const limited = limitCodePoints(chars[row]!, MAX_CHARS_ROW_CODE_POINTS);
            if (limited.truncated) truncatedGlyphs++;
            let col = 0;
            for (const ch of limited.text) {
              if (placements.length >= 0x10000) {
                placementCapHit = true;
                break;
              }
              const cp = ch.codePointAt(0)!;
              col++;
              if (cp === 0 || cp === 32) continue; // padding chars
              if (cp > 0xffff) {
                nonBmpGlyphs++;
                continue; // outside glyph page range
              }
              const key = cp;
              if (taken.has(key)) {
                duplicateGlyphs++;
                continue;
              }
              taken.add(key);
              placements.push({
                page: cp >> 8,
                index: cp & 0xff,
                image,
                sx: (col - 1) * cellW,
                sy: row * cellH,
                w: cellW,
                h: cellH,
                ascent,
                height: glyphHeight,
              });
              glyphs++;
            }
          }
          if (truncatedGlyphs > 0) {
            ctx.report.approximated(
              "fonts",
              path,
              `${truncatedGlyphs} chars row(s) longer than ${MAX_CHARS_ROW_CODE_POINTS} code points were truncated`,
            );
          }
          if (duplicateGlyphs > 0) {
            ctx.report.approximated(
              "fonts",
              path,
              `${duplicateGlyphs} duplicate glyph codepoint(s) — the first provider definition wins (R3 LG-19)`,
            );
          }
          if (nonBmpGlyphs > 0) {
            ctx.report.approximated(
              "fonts",
              path,
              `${nonBmpGlyphs} non-BMP glyph(s) (above U+FFFF) cannot be placed on a Bedrock 16×16 glyph page (R3 LG-19)`,
            );
          }
          } catch (err) {
            ctx.report.error("fonts", path, err instanceof Error ? err.message : String(err));
          }
        }
        if (glyphs > 0) {
          ctx.report.approximated(
            "fonts",
            path,
            `${glyphs} glyph(s) placed at native resolution with the Java ascent baked into the cell — height scaling and space-provider offsets have no Bedrock equivalent`,
          );
        }
        if (hiddenGlyphs > 0) {
          ctx.report.skipped(
            "fonts",
            path,
            `${hiddenGlyphs} glyph(s) hidden in Java by an off-screen ascent (|ascent| > ${MAX_SANE_ASCENT}) — Bedrock cannot offset that far, so they are dropped rather than shown`,
          );
          hiddenGlyphs = 0;
        }
      }
    }
    // Vanilla font sheet overrides that no provider referenced were silently
    // dropped before (R3 LG-05): report them honestly.
    for (const path of ctx.java.list({ prefix: "assets/", suffix: ".png" })) {
      if (!/\/textures\/font\/[^/]+\.png$/i.test(path)) continue;
      if (consumedFontTextures.has(path)) continue;
      ctx.report.skipped(
        "fonts",
        path,
        "vanilla font texture override without a pack font JSON provider — no Bedrock glyph-sheet mapping",
      );
    }
    if (placementCapHit) {
      ctx.report.approximated(
        "fonts",
        "glyph placements",
        `glyph count reached the ${0x10000} placement limit — remaining glyphs were dropped`,
      );
    }
    if (placements.length === 0) return;

    // Pass 2: per page, size the cell to the largest glyph and draw natively.
    const byPage = new Map<number, GlyphPlacement[]>();
    for (const p of placements) {
      const list = byPage.get(p.page) ?? [];
      list.push(p);
      byPage.set(p.page, list);
    }

    let emittedPages = 0;
    let skippedPages = 0;
    for (const [page, all] of byPage) {
      const hexPage = page.toString(16).toUpperCase().padStart(2, "0");
      if (RESERVED_PAGES.has(page)) {
        ctx.report.skipped(
          "fonts",
          `glyph page U+${hexPage}xx`,
          `${all.length} glyph(s) override ordinary text characters — emitting this page would replace Bedrock's own sheet and blank every character the pack doesn't define`,
        );
        continue;
      }
      // Each sheet is up to 2048²; a font that defines glyphs across all 255
      // PUA pages would otherwise emit hundreds of them (R2-19).
      if (emittedPages >= MAX_FONT_PAGES) {
        skippedPages++;
        continue;
      }
      emittedPages++;

      // Everything below is in Java line units (the same units as `height` and
      // `ascent`), converted to cell pixels once via `perUnit`. Source
      // resolution is deliberately not part of it: Java scales a provider's
      // texture to its `height`, so an 8px and a 96px source with the same
      // height must come out the same size.
      const heights = all.map((g) => g.height).sort((a, b) => a - b);
      const medianHeight = Math.max(1, heights[heights.length >> 1]!);
      const cell = Math.min(MAX_CELL, Math.max(16, ...all.map((g) => Math.max(g.w, g.h))));
      const perUnit = (cell * MEDIAN_COVERAGE) / medianHeight;

      // Vertical alignment: a glyph whose ascent sits below the page's highest
      // is drawn that much further down its cell, preserving how the pack
      // stacked rank tags against inline icons.
      const topAscent = Math.max(...all.map((g) => g.ascent));

      const sheet = createImage(cell * 16, cell * 16);
      let widthBound = 0;
      for (const g of all) {
        // Fit the glyph's Java height into the cell — but a Bedrock cell is
        // square and a glyph can't spill into its neighbour, so a wide glyph
        // (a 256x64 server banner, a rank pill) is bounded by the cell's width
        // long before its height. Take whichever bound binds first and scale
        // both axes by it: clamping them separately would keep the full height
        // while squashing the width, which is how a 4:1 banner ended up drawn
        // into a square. Wide art therefore renders shorter than its Java
        // `height` asks for — that height is unreachable in a square cell.
        const wanted = Math.min(g.height * perUnit, cell) / g.h;
        const scale = Math.min(wanted, cell / g.w);
        if (scale < wanted * 0.9) widthBound++;
        const drawW = Math.max(1, Math.round(g.w * scale));
        const drawH = Math.max(1, Math.round(g.h * scale));
        const dyOff = Math.max(0, Math.min(Math.round((topAscent - g.ascent) * perUnit), cell - drawH));
        const dx = (g.index % 16) * cell;
        const dy = Math.floor(g.index / 16) * cell + dyOff;
        scaledBlit(sheet, g.image, g.sx, g.sy, g.w, g.h, dx, dy, drawW, drawH);
      }
      if (widthBound > 0) {
        ctx.report.approximated(
          "fonts",
          `glyph page U+${hexPage}xx`,
          `${widthBound} wide glyph(s) (banners, rank pills) render shorter than their Java height — a Bedrock glyph is confined to one square cell, so width runs out first and scaling to the declared height would squash them`,
        );
      }
      ctx.bedrock.write(`font/glyph_${hexPage}.png`, encodePng(sheet));
    }
    if (skippedPages > 0) {
      ctx.report.approximated(
        "fonts",
        "glyph pages",
        `${skippedPages} glyph page(s) skipped — per-pack limit of ${MAX_FONT_PAGES} sheets reached`,
      );
    }
  },
};

/**
 * Copy a `w`x`h` region of `src` into a `drawW`x`drawH` box in `dst`, sampling
 * nearest-neighbour. Nearest, not bilinear: these are pixel-art glyphs, and
 * smoothing them turns crisp 8px icons into blur when scaled up to a cell.
 */
function scaledBlit(
  dst: RgbaImage,
  src: RgbaImage,
  sx: number,
  sy: number,
  w: number,
  h: number,
  dx: number,
  dy: number,
  drawW: number,
  drawH: number,
): void {
  for (let y = 0; y < drawH; y++) {
    if (dy + y >= dst.height) break;
    const srcY = sy + Math.min(h - 1, Math.floor((y * h) / drawH));
    if (srcY >= src.height) break;
    for (let x = 0; x < drawW; x++) {
      if (dx + x >= dst.width) break;
      const srcX = sx + Math.min(w - 1, Math.floor((x * w) / drawW));
      if (srcX >= src.width) break;
      const si = (srcY * src.width + srcX) * 4;
      const di = ((dy + y) * dst.width + (dx + x)) * 4;
      dst.data[di] = src.data[si]!;
      dst.data[di + 1] = src.data[si + 1]!;
      dst.data[di + 2] = src.data[si + 2]!;
      dst.data[di + 3] = src.data[si + 3]!;
    }
  }
}

