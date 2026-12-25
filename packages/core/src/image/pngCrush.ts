import { fastHash } from "../util/hash.js";
import { zlibOptimal } from "./deflateOptimal.js";
import { decodePng, pngChunk, readPngHeader, assemblePng, type RgbaImage } from "./png.js";

/**
 * Exhaustive-ish PNG re-encoder for the recompression pass.
 *
 * oxipng searches filters well but settles on one palette order and one colour
 * type. On pack textures (16–64 px pixel art, a few dozen colours) the choice
 * of palette order and representation matters more than the filter, so this
 * tries them all: grey, grey+alpha, RGB, RGBA, and an indexed encode per
 * palette order and bit depth, each under several filters. Colour-key
 * transparency is left out on purpose: older Java versions ignore it.
 * Candidates are ranked with a quicker deflate and only the best few are
 * deflated at full effort.
 *
 * What counts is the size inside the zip, not the size of the PNG. The zip
 * deflates every file once more, and on a small sprite that takes a tenth off
 * the headers and palette, by an amount that differs between candidates.
 *
 * Every 8-bit RGBA sample is preserved, including the colour of fully
 * transparent pixels (shaders and bilinear filtering can both see it).
 */

/** zlib-format compressor, e.g. libdeflate-wasm's `zlib`; levels 1–12. */
export type ZlibCompressor = (data: Uint8Array, level: number) => Uint8Array;

/** Lowest oxipng level at which callers run the search on images of any size, not `quick`. */
export const FULL_CRUSH_LEVEL = 4;
/** Above this many pixels only the candidates that usually win are tried. */
export const FULL_SEARCH_PIXELS = 256 * 256;
/** Beyond this the search gains about 0.1% over oxipng for seconds per file. */
const MAX_PIXELS = 512 * 512;
/** Up to this size the search takes milliseconds. */
const QUICK_PIXELS = 64 * 64;
/** Largest mostly blank sheet to encode, 2048². */
const MAX_SHEET_PIXELS = 2048 * 2048;
/** Lowest level with libdeflate's near-optimal parser; ranking with a faster one picks worse finalists. */
const RANK_LEVEL = 10;
const FINAL_LEVEL = 12;
const FINALISTS = 6;
/** Instead of a level: our own slow deflate (deflateOptimal.ts). */
const OPTIMAL = -1;
/** Finalists that also get the slow deflate; more of them add under 0.2%. */
const DEEP_FINALISTS = 3;

interface Layout {
  colorType: number;
  depth: number;
  /** Filter distance in bytes. */
  bpp: number;
  rowBytes: number;
  rows: Uint8Array;
  /** PLTE / tRNS chunks. */
  chunks: Uint8Array[];
}

type Filter = 0 | 1 | 2 | 3 | 4 | "sum" | "entropy";
const FILTER_TYPES = [0, 1, 2, 3, 4];
const ALL_FILTERS: readonly Filter[] = [0, 1, 2, 4, "sum", "entropy"];
const COMMON_FILTERS: readonly Filter[] = [0, "sum"];

/** Bytes a file takes inside a zip, which stores it when deflating does not help. */
export function zippedSize(bytes: Uint8Array, zlib: ZlibCompressor): number {
  // The zip holds the raw stream, without zlib's 2-byte header and checksum.
  return Math.min(bytes.length, zlib(bytes, FINAL_LEVEL).length - 6);
}

/** The encoding that takes the least room inside a zip; the first one on a tie. */
export function smallestInZip(encodings: Uint8Array[], zlib: ZlibCompressor): Uint8Array {
  const sizes = encodings.map((bytes) => zippedSize(bytes, zlib));
  return encodings[sizes.indexOf(Math.min(...sizes))]!;
}

/**
 * PNG with the same pixels that zips smaller, or undefined when there is none.
 * `quick` searches only small images and mostly blank sheets, which is where
 * oxipng's fast levels leave the most behind, and skips the slow deflate.
 */
export function crushPng(bytes: Uint8Array, zlib: ZlibCompressor, quick = false): Uint8Array | undefined {
  const header = readPngHeader(bytes);
  // 16-bit samples do not survive the 8-bit decode.
  if (header === undefined || header.bitDepth > 8) return undefined;
  const pixels = header.width * header.height;
  if (pixels > MAX_SHEET_PIXELS) return undefined;
  const image = decodePng(bytes);
  let candidate: Uint8Array;
  if (pixels <= (quick ? QUICK_PIXELS : MAX_PIXELS)) candidate = crushImage(image, zlib, !quick);
  else if (isMostlyBlank(image)) candidate = encodeSheet(image, zlib);
  else return undefined;
  const best = smallestInZip([bytes, candidate], zlib);
  return best === bytes ? undefined : best;
}

function isMostlyBlank(image: RgbaImage): boolean {
  let blank = 0;
  for (let i = 3; i < image.data.length; i += 4) if (image.data[i] === 0) blank++;
  return blank * 4 > image.width * image.height * 3;
}

/**
 * Glyph sheets: a few sprites on a big transparent canvas. Without a filter the
 * sprites' repeated rows and the blank rows stay byte-identical, which a strong
 * deflate exploits better than any filter, so there is little to search.
 */
function encodeSheet(image: RgbaImage, zlib: ZlibCompressor): Uint8Array {
  const found = [...layouts(image, false)];
  const indexed = found.filter((l) => l.colorType === 3);
  return smallestInZip(
    (indexed.length > 0 ? indexed : found).map((layout) =>
      encode(image, layout, filterRows(layout, image.height, 0), zlib, FINAL_LEVEL),
    ),
    zlib,
  );
}

/** `raw` is the layout's scanlines with their filter bytes. */
function encode(image: RgbaImage, layout: Layout, raw: Uint8Array, zlib: ZlibCompressor, level: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, image.width);
  view.setUint32(4, image.height);
  ihdr[8] = layout.depth;
  ihdr[9] = layout.colorType;
  return assemblePng([
    pngChunk("IHDR", ihdr),
    ...layout.chunks,
    pngChunk("IDAT", level === OPTIMAL ? zlibOptimal(raw) : zlib(raw, level)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** `deep` runs the best encodings of images up to 256² through our slow deflate as well. */
export function crushImage(image: RgbaImage, zlib: ZlibCompressor, deep = false): Uint8Array {
  const full = image.width * image.height <= FULL_SEARCH_PIXELS;
  let finalists: { layout: Layout; raw: Uint8Array; size: number }[] = [];
  // On small palettes several orders and filters come out the same.
  const seen = new Set<string>();
  for (const layout of layouts(image, full)) {
    const palette = layout.chunks.map(fastHash).join();
    const planes = FILTER_TYPES.map((type) => filterRows(layout, image.height, type));
    for (const filter of full ? ALL_FILTERS : COMMON_FILTERS) {
      const raw = typeof filter === "number" ? planes[filter]! : pickRows(planes, layout.rowBytes + 1, filter);
      const key = `${layout.colorType} ${layout.depth} ${palette} ${fastHash(raw)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      finalists.push({ layout, raw, size: zippedSize(encode(image, layout, raw, zlib, RANK_LEVEL), zlib) });
    }
    finalists = finalists.sort((a, b) => a.size - b.size).slice(0, FINALISTS);
  }
  const encoded = finalists
    .map((f) => {
      const png = encode(image, f.layout, f.raw, zlib, FINAL_LEVEL);
      return { ...f, png, size: zippedSize(png, zlib) };
    })
    .sort((a, b) => a.size - b.size);
  if (!deep || !full) return encoded[0]!.png;
  const small = image.width * image.height <= QUICK_PIXELS;
  const slow = encoded
    .slice(0, small ? DEEP_FINALISTS : 1)
    .map(({ layout, raw }) => encode(image, layout, raw, zlib, OPTIMAL));
  return smallestInZip([encoded[0]!.png, ...slow], zlib);
}

const red = (c: number): number => c >>> 24;
const green = (c: number): number => (c >>> 16) & 0xff;
const blue = (c: number): number => (c >>> 8) & 0xff;
const alpha = (c: number): number => c & 0xff;

function* layouts(image: RgbaImage, full: boolean): Generator<Layout> {
  const { width, height, data } = image;
  const pixels = new Uint32Array(width * height);
  const counts = new Map<number, number>();
  let opaque = true;
  let grey = true;
  for (let i = 0, p = 0; i < pixels.length; i++, p += 4) {
    const c = ((data[p]! << 24) | (data[p + 1]! << 16) | (data[p + 2]! << 8) | data[p + 3]!) >>> 0;
    pixels[i] = c;
    if (alpha(c) !== 255) opaque = false;
    if (red(c) !== green(c) || green(c) !== blue(c)) grey = false;
    // Past 256 colours there is no palette and the counts no longer matter.
    if (counts.size <= 256) counts.set(c, (counts.get(c) ?? 0) + 1);
  }

  const samples = (colorType: number, channels: ((c: number) => number)[]): Layout => {
    const n = channels.length;
    const rows = new Uint8Array(pixels.length * n);
    for (let i = 0; i < pixels.length; i++) for (let j = 0; j < n; j++) rows[i * n + j] = channels[j]!(pixels[i]!);
    return { colorType, depth: 8, bpp: n, rowBytes: width * n, rows, chunks: [] };
  };
  const packed = (colorType: number, depth: number, value: (c: number) => number, chunks: Uint8Array[]): Layout => {
    const rowBytes = Math.ceil((width * depth) / 8);
    const rows = new Uint8Array(rowBytes * height);
    for (let y = 0, i = 0; y < height; y++) {
      for (let x = 0; x < width; x++, i++) {
        const bit = x * depth;
        rows[y * rowBytes + (bit >> 3)]! |= value(pixels[i]!) << (8 - depth - (bit & 7));
      }
    }
    return { colorType, depth, bpp: 1, rowBytes, rows, chunks };
  };

  const colours = [...counts.keys()];
  if (grey && opaque) {
    for (const [depth, step] of [[8, 1], [4, 17], [2, 85], [1, 255]] as const) {
      if (!colours.every((c) => red(c) % step === 0)) break;
      yield packed(0, depth, (c) => red(c) / step, []);
    }
  } else if (grey) {
    yield samples(4, [red, alpha]);
  } else if (opaque) {
    yield samples(2, [red, green, blue]);
  }
  if (!opaque && !grey) yield samples(6, [red, green, blue, alpha]);

  if (colours.length > 256) return;
  const minDepth = colours.length <= 2 ? 1 : colours.length <= 4 ? 2 : colours.length <= 16 ? 4 : 8;
  const luma = (c: number): number => red(c) * 299 + green(c) * 587 + blue(c) * 114;
  const orders = [
    [...colours].sort((a, b) => a - b),
    [...colours].sort((a, b) => luma(a) - luma(b) || a - b),
  ];
  if (full) {
    orders.push(
      colours, // first appearance
      [...colours].sort((a, b) => counts.get(b)! - counts.get(a)! || a - b),
      neighbourOrder(pixels, width, colours),
    );
  }
  for (const order of orders) {
    // Translucent entries first, so tRNS can stop at the last of them.
    const palette = [...order.filter((c) => alpha(c) !== 255), ...order.filter((c) => alpha(c) === 255)];
    const translucent = palette.filter((c) => alpha(c) !== 255);
    const chunks = [pngChunk("PLTE", new Uint8Array(palette.flatMap((c) => [red(c), green(c), blue(c)])))];
    if (translucent.length > 0) chunks.push(pngChunk("tRNS", new Uint8Array(translucent.map(alpha))));
    const index = new Map(palette.map((c, i) => [c, i]));
    yield packed(3, minDepth, (c) => index.get(c)!, chunks);
    // Whole-byte indices are larger raw but give deflate cleaner repeats.
    if (minDepth < 8) yield packed(3, 8, (c) => index.get(c)!, chunks);
  }
}

/** Greedy chain that puts colours often next to each other in the image at close indices. */
function neighbourOrder(pixels: Uint32Array, width: number, colours: number[]): number[] {
  const n = colours.length;
  if (n < 3) return colours;
  const id = new Map(colours.map((c, i) => [c, i]));
  const weight = new Uint32Array(n * n);
  const link = (a: number, b: number): void => {
    if (a === b) return;
    weight[a * n + b]!++;
    weight[b * n + a]!++;
  };
  for (let i = 0; i < pixels.length; i++) {
    const c = id.get(pixels[i]!)!;
    if (i % width > 0) link(c, id.get(pixels[i - 1]!)!);
    if (i >= width) link(c, id.get(pixels[i - width]!)!);
  }
  let start = 0;
  for (let i = 1; i < weight.length; i++) if (weight[i]! > weight[start]!) start = i;
  if (weight[start] === 0) return colours;
  const chain = [Math.floor(start / n), start % n];
  const left = new Set(colours.keys());
  for (const i of chain) left.delete(i);
  while (left.size > 0) {
    let best = -1;
    let score = -1;
    let atEnd = true;
    for (const c of left) {
      const head = weight[c * n + chain[0]!]!;
      const tail = weight[c * n + chain[chain.length - 1]!]!;
      if (Math.max(head, tail) > score) {
        score = Math.max(head, tail);
        best = c;
        atEnd = tail >= head;
      }
    }
    left.delete(best);
    if (atEnd) chain.push(best);
    else chain.unshift(best);
  }
  return chain.map((i) => colours[i]!);
}

/** Scanlines with their filter bytes, every row under the same filter type. */
function filterRows(layout: Layout, height: number, type: number): Uint8Array {
  const { rows, rowBytes, bpp } = layout;
  const out = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0, i = 0, o = 0; y < height; y++) {
    out[o++] = type;
    for (let x = 0; x < rowBytes; x++, i++) {
      const left = x >= bpp ? rows[i - bpp]! : 0;
      const up = y > 0 ? rows[i - rowBytes]! : 0;
      const predicted =
        type === 0 ? 0
        : type === 1 ? left
        : type === 2 ? up
        : type === 3 ? (left + up) >> 1
        : paeth(left, up, x >= bpp && y > 0 ? rows[i - rowBytes - bpp]! : 0);
      out[o++] = rows[i]! - predicted;
    }
  }
  return out;
}

/** The best filter type per row: smallest sum of absolute values, or smallest entropy. */
function pickRows(planes: Uint8Array[], stride: number, by: "sum" | "entropy"): Uint8Array {
  const out = new Uint8Array(planes[0]!.length);
  const histogram = new Uint32Array(256);
  for (let at = 0; at < out.length; at += stride) {
    let best = planes[0]!;
    let bestScore = Infinity;
    for (const plane of planes) {
      let score = 0;
      if (by === "sum") {
        for (let i = at + 1; i < at + stride; i++) score += plane[i]! < 128 ? plane[i]! : 256 - plane[i]!;
      } else {
        histogram.fill(0);
        for (let i = at + 1; i < at + stride; i++) histogram[plane[i]!]!++;
        for (const n of histogram) if (n > 0) score -= n * Math.log2(n);
      }
      if (score < bestScore) {
        bestScore = score;
        best = plane;
      }
    }
    out.set(best.subarray(at, at + stride), at);
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
