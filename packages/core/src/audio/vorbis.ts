/**
 * Lossless Ogg Vorbis recompression.
 *
 * Vorbis entropy-codes audio with Huffman codebooks stored in the file's setup
 * header. Encoders ship generic codebooks trained on a big corpus; rebuilding
 * them from how often each entry really occurs in this file makes every packet
 * shorter, and drops the unused entries from the header (a large share of a
 * short sound effect). The decoded symbols, and so the audio, are identical.
 * Pages are also refilled to their maximum size, which saves page headers.
 *
 * Written from the Vorbis I specification. Anything unusual (floor type 0,
 * several streams, damaged pages, packets that end inside a codeword) makes
 * {@link optimizeOgg} give up and leave the file alone, and the result is
 * decoded again and compared before it is returned.
 */

class Unsupported extends Error {}

/** Longest codeword to produce; every decoder handles this many bits. */
const MAX_CODE_LENGTH = 24;
const MAX_PAGE_SEGMENTS = 255;
/**
 * Codebook entries of a whole file. Encoders stay well under 100,000, but an
 * ordered codebook can claim millions in a few bytes of header.
 */
const MAX_ENTRIES = 1 << 20;

/** Smaller file that decodes to the same audio, or undefined when there is none. */
export function optimizeOgg(bytes: Uint8Array): Uint8Array | undefined {
  try {
    const stream = readOgg(bytes);
    const source = new VorbisStream(stream.packets);
    const counts = source.setup.codebooks.map((b) => new Float64Array(b.entries));
    const before = identity(stream, source, (book, entry) => counts[book]![entry]!++);
    const codebooks = source.setup.codebooks.map((book, i) => rebuildCodebook(book, counts[i]!));
    const packets = source.rewrite(codebooks);
    const out = writeOgg(stream, packets, source);
    if (out.length >= bytes.length) return undefined;

    return vorbisIdentity(out) === before ? out : undefined;
  } catch (err) {
    // RangeError: a malformed header sent an index or an array size out of range.
    if (err instanceof Unsupported || err instanceof RangeError || err instanceof TypeError) return undefined;
    throw err;
  }
}

/**
 * Hash of everything that determines the decoded audio: headers, every codebook
 * entry and raw value of every packet, and the start and end positions. Equal
 * for two files exactly when they differ only in codeword choice and paging.
 * Undefined when the file is not one this module can read.
 */
export function vorbisIdentity(bytes: Uint8Array): string | undefined {
  try {
    const stream = readOgg(bytes);
    return identity(stream, new VorbisStream(stream.packets));
  } catch (err) {
    if (err instanceof Unsupported || err instanceof RangeError || err instanceof TypeError) return undefined;
    throw err;
  }
}

function identity(stream: OggStream, vorbis: VorbisStream, onSymbol?: (book: number, entry: number) => void): string {
  const { positions } = stream;
  const start = positions.find((p) => p.packets > 3);
  return [
    vorbis.digest(onSymbol),
    stream.packets.length,
    `${start?.packets}@${start?.granule}`,
    positions[positions.length - 1]!.granule,
  ].join("/");
}

/* ---------- bit I/O (LSB first, as Vorbis packs) ---------- */

class BitReader {
  position = 0;
  readonly length: number;
  constructor(private readonly data: Uint8Array) {
    this.length = data.length * 8;
  }

  /** Up to 32 bits. */
  read(count: number): number {
    if (this.position + count > this.length) throw new Unsupported("packet ended early");
    let value = 0;
    let got = 0;
    while (got < count) {
      const bit = this.position & 7;
      const take = Math.min(8 - bit, count - got);
      const part = (this.data[this.position >> 3]! >> bit) & ((1 << take) - 1);
      value += part * 2 ** got;
      got += take;
      this.position += take;
    }
    return value;
  }
}

class BitWriter {
  private data = new Uint8Array(4096);
  private position = 0;

  write(value: number, count: number): void {
    if ((this.position + count + 7) >> 3 > this.data.length) {
      const grown = new Uint8Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    let left = count;
    while (left > 0) {
      const bit = this.position & 7;
      const take = Math.min(8 - bit, left);
      const mask = (1 << take) - 1;
      this.data[this.position >> 3]! |= (value & mask) << bit;
      value = take === 32 ? 0 : Math.floor(value / 2 ** take);
      left -= take;
      this.position += take;
    }
  }

  finish(): Uint8Array {
    return this.data.slice(0, (this.position + 7) >> 3);
  }
}

/** Bits needed to hold `value` (the spec's ilog). */
function ilog(value: number): number {
  return value <= 0 ? 0 : 32 - Math.clz32(value);
}

/* ---------- codebooks ---------- */

const FAST_BITS = 9;

interface Codebook {
  dimensions: number;
  entries: number;
  /** Codeword length per entry, 0 = unused. */
  lengths: Uint8Array;
  /** Codewords bit-reversed, ready for an LSB-first writer. */
  codes: Uint32Array;
  decode(reader: BitReader): number;
}

function makeCodebook(dimensions: number, lengths: Uint8Array): Codebook {
  const codes = assignCodewords(lengths);
  // Binary tree for long codes (children[node * 2 + bit]: > 0 node, < 0 ~entry)
  // plus a table that resolves codes up to FAST_BITS in one step.
  const children: number[] = [0, 0];
  const fast = new Int32Array(1 << FAST_BITS).fill(-1);
  for (let entry = 0; entry < lengths.length; entry++) {
    const length = lengths[entry]!;
    if (length === 0) continue;
    const code = codes[entry]!;
    let node = 0;
    for (let i = 0; i < length; i++) {
      const slot = node * 2 + ((code >>> i) & 1);
      if (i === length - 1) {
        children[slot] = ~entry;
      } else {
        if (children[slot] === 0) {
          children[slot] = children.length / 2;
          children.push(0, 0);
        }
        node = children[slot]!;
      }
    }
    if (length <= FAST_BITS) {
      for (let i = code; i < fast.length; i += 1 << length) fast[i] = entry;
    }
  }
  const decode = (reader: BitReader): number => {
    if (reader.position + FAST_BITS <= reader.length) {
      const entry = fast[reader.read(FAST_BITS)]!;
      reader.position -= FAST_BITS;
      if (entry >= 0) {
        reader.position += lengths[entry]!;
        return entry;
      }
    }
    let node = 0;
    for (;;) {
      const next = children[node * 2 + reader.read(1)]!;
      if (next < 0) return ~next;
      if (next === 0) throw new Unsupported("codeword not in the codebook");
      node = next;
    }
  };
  return { dimensions, entries: lengths.length, lengths, codes, decode };
}

/** Each entry in order takes the lowest free codeword of its length (spec 3.2.1). */
function assignCodewords(lengths: Uint8Array): Uint32Array {
  const codes = new Uint32Array(lengths.length);
  // free[n]: next free codeword of length n, left-aligned to 32 bits; 0 = none.
  const free = new Float64Array(33);
  let first = true;
  for (let entry = 0; entry < lengths.length; entry++) {
    const length = lengths[entry]!;
    if (length === 0) continue;
    let code: number;
    if (first) {
      first = false;
      code = 0;
      for (let n = 1; n <= length; n++) free[n] = 2 ** (32 - n);
    } else {
      let from = length;
      while (from > 0 && free[from] === 0) from--;
      if (from === 0) throw new Unsupported("overfull codebook");
      code = free[from]!;
      free[from] = 0;
      for (let n = from + 1; n <= length; n++) free[n] = code + 2 ** (32 - n);
    }
    codes[entry] = reverseBits(code);
  }
  return codes;
}

function reverseBits(value: number): number {
  let v = value >>> 0;
  v = ((v >>> 1) & 0x55555555) | ((v & 0x55555555) << 1);
  v = ((v >>> 2) & 0x33333333) | ((v & 0x33333333) << 2);
  v = ((v >>> 4) & 0x0f0f0f0f) | ((v & 0x0f0f0f0f) << 4);
  v = ((v >>> 8) & 0x00ff00ff) | ((v & 0x00ff00ff) << 8);
  return ((v >>> 16) | (v << 16)) >>> 0;
}

function rebuildCodebook(book: Codebook, counts: Float64Array): Codebook {
  // A one-entry book has no tree to improve.
  if (book.entries < 2) return book;
  const weights = counts.slice();
  // Decoders disagree about codebooks with no or one codeword, so always leave
  // a complete tree of at least two.
  for (let i = 0, used = weights.filter((c) => c > 0).length; used < 2; i++) {
    if (weights[i] === 0) {
      weights[i] = 1;
      used++;
    }
  }
  for (;;) {
    const lengths = huffmanLengths(weights);
    if (lengths.every((n) => n <= MAX_CODE_LENGTH)) return makeCodebook(book.dimensions, lengths);
    // Flatten the distribution until the deepest leaf fits.
    for (let i = 0; i < weights.length; i++) if (weights[i]! > 0) weights[i] = Math.ceil(weights[i]! / 2);
  }
}

function huffmanLengths(weights: Float64Array): Uint8Array {
  const leaves = [...weights.keys()].filter((i) => weights[i]! > 0).sort((a, b) => weights[a]! - weights[b]! || a - b);
  const n = leaves.length;
  // Two-queue construction: sorted leaves, and inner nodes in creation order.
  const weight = new Float64Array(2 * n - 1);
  const parent = new Int32Array(2 * n - 1);
  leaves.forEach((leaf, i) => (weight[i] = weights[leaf]!));
  let leaf = 0;
  let inner = n;
  for (let node = n; node < 2 * n - 1; node++) {
    for (let k = 0; k < 2; k++) {
      const pick = leaf < n && (inner >= node || weight[leaf]! <= weight[inner]!) ? leaf++ : inner++;
      weight[node]! += weight[pick]!;
      parent[pick] = node;
    }
  }
  const depth = new Uint8Array(2 * n - 1);
  const lengths = new Uint8Array(weights.length);
  for (let node = 2 * n - 3; node >= 0; node--) {
    depth[node] = depth[parent[node]!]! + 1;
    if (node < n) lengths[leaves[node]!] = depth[node]!;
  }
  return lengths;
}

/** The codeword-length part of a codebook header, in its shortest form. */
function writeLengths(out: BitWriter, lengths: Uint8Array): void {
  const used = lengths.reduce((n, l) => n + (l > 0 ? 1 : 0), 0);
  const dense = used === lengths.length;
  const ordered = dense && lengths.every((l, i) => i === 0 || l >= lengths[i - 1]!);
  if (ordered) {
    out.write(1, 1);
    out.write(lengths[0]! - 1, 5);
    let at = 0;
    for (let length = lengths[0]!; at < lengths.length; length++) {
      let run = 0;
      while (at + run < lengths.length && lengths[at + run] === length) run++;
      out.write(run, ilog(lengths.length - at));
      at += run;
    }
    return;
  }
  out.write(0, 1);
  out.write(dense ? 0 : 1, 1);
  for (const length of lengths) {
    if (!dense) out.write(length > 0 ? 1 : 0, 1);
    if (length > 0) out.write(length - 1, 5);
  }
}

/* ---------- setup header ---------- */

interface Floor {
  partitionClasses: number[];
  classes: { dimensions: number; subclassBits: number; masterBook: number; books: number[] }[];
  /** Bits of each of the two endpoint amplitudes. */
  amplitudeBits: number;
}

interface Residue {
  type: number;
  begin: number;
  end: number;
  partitionSize: number;
  classifications: number;
  classBook: number;
  /** books[class][pass], -1 = none. */
  books: number[][];
}

interface Mapping {
  coupling: [number, number][];
  mux: number[];
  submaps: { floor: number; residue: number }[];
}

interface Setup {
  codebooks: Codebook[];
  /** Bit ranges of the setup packet that hold codeword lengths, per codebook. */
  lengthSpans: { from: number; to: number }[];
  endBit: number;
  floors: Floor[];
  residues: Residue[];
  mappings: Mapping[];
  modes: { longBlock: boolean; mapping: number }[];
}

function readSetup(packet: Uint8Array, channels: number): Setup {
  const r = new BitReader(packet);
  r.position = 7 * 8;
  const list = <T>(count: number, item: () => T): T[] => Array.from({ length: count }, item);

  const lengthSpans: Setup["lengthSpans"] = [];
  let totalEntries = 0;
  const codebooks = list(r.read(8) + 1, () => {
    if (r.read(24) !== 0x564342) throw new Unsupported("bad codebook sync");
    const dimensions = r.read(16);
    const entries = r.read(24);
    totalEntries += entries;
    if (dimensions === 0 || entries === 0 || totalEntries > MAX_ENTRIES) throw new Unsupported("codebook size");
    const from = r.position;
    const lengths = new Uint8Array(entries);
    if (r.read(1) === 1) {
      let length = r.read(5) + 1;
      for (let at = 0; at < entries; length++) {
        const run = r.read(ilog(entries - at));
        if (at + run > entries || length > 32) throw new Unsupported("bad ordered codebook");
        lengths.fill(length, at, at + run);
        at += run;
      }
    } else {
      const sparse = r.read(1) === 1;
      for (let i = 0; i < entries; i++) if (!sparse || r.read(1) === 1) lengths[i] = r.read(5) + 1;
    }
    lengthSpans.push({ from, to: r.position });
    const lookup = r.read(4);
    if (lookup > 2) throw new Unsupported("codebook lookup type");
    if (lookup > 0) {
      r.position += 64;
      const bits = r.read(4) + 1;
      r.position += 1 + bits * (lookup === 1 ? lookupValues(entries, dimensions) : entries * dimensions);
    }
    return makeCodebook(dimensions, lengths);
  });
  const bookIndex = (n: number): number => {
    if (n >= codebooks.length) throw new Unsupported("codebook index");
    return n;
  };

  list(r.read(6) + 1, () => r.read(16)); // time domain transforms, unused
  const floors = list(r.read(6) + 1, (): Floor => {
    if (r.read(16) !== 1) throw new Unsupported("floor type");
    const partitionClasses = list(r.read(5), () => r.read(4));
    const classes = list(Math.max(-1, ...partitionClasses) + 1, () => {
      const dimensions = r.read(3) + 1;
      const subclassBits = r.read(2);
      const masterBook = subclassBits > 0 ? bookIndex(r.read(8)) : -1;
      const books = list(1 << subclassBits, () => {
        const book = r.read(8) - 1;
        return book < 0 ? -1 : bookIndex(book);
      });
      return { dimensions, subclassBits, masterBook, books };
    });
    const range = [256, 128, 86, 64][r.read(2)]!;
    const rangeBits = r.read(4);
    for (const c of partitionClasses) for (let i = 0; i < classes[c]!.dimensions; i++) r.read(rangeBits);
    return { partitionClasses, classes, amplitudeBits: ilog(range - 1) };
  });
  const residues = list(r.read(6) + 1, (): Residue => {
    const type = r.read(16);
    if (type > 2) throw new Unsupported("residue type");
    const begin = r.read(24);
    const end = r.read(24);
    const partitionSize = r.read(24) + 1;
    const classifications = r.read(6) + 1;
    const classBook = bookIndex(r.read(8));
    const cascade = list(classifications, () => {
      const low = r.read(3);
      return (r.read(1) === 1 ? r.read(5) << 3 : 0) | low;
    });
    const books = cascade.map((bits) => list(8, () => 0).map((_, pass) => ((bits >> pass) & 1 ? bookIndex(r.read(8)) : -1)));
    return { type, begin, end, partitionSize, classifications, classBook, books };
  });
  const mappings = list(r.read(6) + 1, (): Mapping => {
    if (r.read(16) !== 0) throw new Unsupported("mapping type");
    const submapCount = r.read(1) === 1 ? r.read(4) + 1 : 1;
    const channelBits = ilog(channels - 1);
    const coupling = r.read(1) === 1
      ? list(r.read(8) + 1, (): [number, number] => [r.read(channelBits), r.read(channelBits)])
      : [];
    if (r.read(2) !== 0) throw new Unsupported("reserved mapping bits");
    const mux = list(channels, () => (submapCount > 1 ? r.read(4) : 0));
    const submaps = list(submapCount, () => {
      r.read(8);
      return { floor: r.read(8), residue: r.read(8) };
    });
    if (
      coupling.some(([a, b]) => a >= channels || b >= channels || a === b) ||
      mux.some((m) => m >= submapCount) ||
      submaps.some((s) => s.floor >= floors.length || s.residue >= residues.length)
    ) {
      throw new Unsupported("mapping index");
    }
    return { coupling, mux, submaps };
  });
  const modes = list(r.read(6) + 1, () => {
    const longBlock = r.read(1) === 1;
    r.read(32); // window and transform type, always 0
    const mapping = r.read(8);
    if (mapping >= mappings.length) throw new Unsupported("mode index");
    return { longBlock, mapping };
  });
  if (r.read(1) !== 1) throw new Unsupported("setup framing bit");
  return { codebooks, lengthSpans, endBit: r.position, floors, residues, mappings, modes };
}

/** Largest n with n^dimensions <= entries (the spec's lookup1_values). */
function lookupValues(entries: number, dimensions: number): number {
  let n = Math.floor(entries ** (1 / dimensions));
  while ((n + 1) ** dimensions <= entries) n++;
  while (n ** dimensions > entries) n--;
  return n;
}

/* ---------- audio packets ---------- */

interface Visitor {
  bits(value: number, count: number): void;
  symbol(book: number, entry: number): void;
}

class VorbisStream {
  readonly setup: Setup;
  readonly blockSizes: [number, number];
  private readonly channels: number;

  constructor(private readonly packets: Uint8Array[]) {
    const [identification, comment, setup] = packets;
    if (!isHeader(identification, 1) || !isHeader(comment, 3) || !isHeader(setup, 5) || identification.length < 30) {
      throw new Unsupported("not a Vorbis stream");
    }
    this.channels = identification[11]!;
    if (this.channels === 0) throw new Unsupported("no channels");
    this.blockSizes = [1 << (identification[28]! & 15), 1 << (identification[28]! >> 4)];
    this.setup = readSetup(setup, this.channels);
  }

  /** Block size of an audio packet, for sample positions. */
  blockSize(packet: Uint8Array): number {
    const r = new BitReader(packet);
    if (r.read(1) !== 0) throw new Unsupported("not an audio packet");
    const mode = this.setup.modes[r.read(ilog(this.setup.modes.length - 1))];
    if (mode === undefined) throw new Unsupported("mode number");
    return this.blockSizes[mode.longBlock ? 1 : 0];
  }

  /** Hash of everything the audio is made from: every raw value and every codebook entry. */
  digest(onSymbol?: (book: number, entry: number) => void): string {
    let a = 0x811c9dc5;
    let b = 0xc2b2ae35;
    const mix = (value: number): void => {
      a = Math.imul(a ^ value, 0x01000193);
      a ^= a >>> 15;
      b = Math.imul(b ^ value, 0x85ebca77);
      b ^= b >>> 13;
    };
    const visitor: Visitor = {
      bits: (value, count) => {
        mix(value);
        mix(count);
      },
      symbol: (book, entry) => {
        mix(book + 0x100);
        mix(entry);
        onSymbol?.(book, entry);
      },
    };
    for (const byte of [...this.packets[0]!, ...this.packets[1]!]) mix(byte);
    // The setup header, minus the codeword lengths that are allowed to change.
    const setup = new BitReader(this.packets[2]!);
    for (const span of [...this.setup.lengthSpans, { from: this.setup.endBit, to: this.setup.endBit }]) {
      while (setup.position < span.from) mix(setup.read(Math.min(24, span.from - setup.position)));
      setup.position = span.to;
    }
    for (const packet of this.packets.slice(3)) {
      mix(-1);
      this.walk(packet, visitor);
    }
    return `${a >>> 0}:${b >>> 0}`;
  }

  /** All packets with the given codebooks in place of the stream's own. */
  rewrite(codebooks: Codebook[]): Uint8Array[] {
    const setup = this.packets[2]!;
    const source = new BitReader(setup);
    const header = new BitWriter();
    const copyTo = (end: number): void => {
      while (source.position < end) {
        const n = Math.min(24, end - source.position);
        header.write(source.read(n), n);
      }
    };
    this.setup.lengthSpans.forEach((span, i) => {
      copyTo(span.from);
      writeLengths(header, codebooks[i]!.lengths);
      source.position = span.to;
    });
    copyTo(this.setup.endBit);

    const audio = this.packets.slice(3).map((packet) => {
      const out = new BitWriter();
      this.walk(packet, {
        bits: (value, count) => out.write(value, count),
        symbol: (book, entry) => out.write(codebooks[book]!.codes[entry]!, codebooks[book]!.lengths[entry]!),
      });
      return out.finish();
    });
    return [this.packets[0]!, this.packets[1]!, header.finish(), ...audio];
  }

  /** Visits every value of one audio packet in stream order. */
  private walk(packet: Uint8Array, visit: Visitor): void {
    // An empty packet repeats nothing and carries nothing.
    if (packet.length === 0) return;
    const { codebooks, modes, mappings, floors, residues } = this.setup;
    const r = new BitReader(packet);
    const bits = (count: number): number => {
      const value = r.read(count);
      if (count > 0) visit.bits(value, count);
      return value;
    };
    const symbol = (book: number): number => {
      const entry = codebooks[book]!.decode(r);
      visit.symbol(book, entry);
      return entry;
    };

    if (bits(1) !== 0) throw new Unsupported("not an audio packet");
    const mode = modes[bits(ilog(modes.length - 1))];
    if (mode === undefined) throw new Unsupported("mode number");
    if (mode.longBlock) bits(2);
    const half = this.blockSizes[mode.longBlock ? 1 : 0] / 2;
    const mapping = mappings[mode.mapping]!;

    const active: boolean[] = [];
    for (let channel = 0; channel < this.channels; channel++) {
      const floor = floors[mapping.submaps[mapping.mux[channel]!]!.floor]!;
      active[channel] = bits(1) === 1;
      if (!active[channel]) continue;
      bits(floor.amplitudeBits);
      bits(floor.amplitudeBits);
      for (const c of floor.partitionClasses) {
        const cls = floor.classes[c]!;
        let selector = cls.subclassBits > 0 ? symbol(cls.masterBook) : 0;
        for (let i = 0; i < cls.dimensions; i++) {
          const book = cls.books[selector & ((1 << cls.subclassBits) - 1)]!;
          selector >>>= cls.subclassBits;
          if (book >= 0) symbol(book);
        }
      }
    }
    for (const [magnitude, angle] of mapping.coupling) {
      if (active[magnitude] || active[angle]) active[magnitude] = active[angle] = true;
    }
    mapping.submaps.forEach((submap, index) => {
      const channels = active.filter((_, channel) => mapping.mux[channel] === index);
      this.walkResidue(residues[submap.residue]!, half, channels, symbol);
    });
  }

  private walkResidue(residue: Residue, half: number, channels: boolean[], symbol: (book: number) => number): void {
    let vectors: number;
    let size = half;
    if (residue.type === 2) {
      // Type 2 interleaves all channels into one vector, coded if any is active.
      if (!channels.includes(true)) return;
      vectors = 1;
      size = half * channels.length;
    } else {
      vectors = channels.filter(Boolean).length;
    }
    const span = Math.min(residue.end, size) - Math.min(residue.begin, size);
    const partitions = Math.floor(span / residue.partitionSize);
    if (partitions <= 0 || vectors === 0) return;
    const { codebooks } = this.setup;
    const perWord = codebooks[residue.classBook]!.dimensions;
    const classes = Array.from({ length: vectors }, () => new Uint8Array(partitions + perWord));
    for (let pass = 0; pass < 8; pass++) {
      for (let partition = 0; partition < partitions; ) {
        if (pass === 0) {
          for (const c of classes) {
            let word = symbol(residue.classBook);
            for (let i = perWord - 1; i >= 0; i--) {
              c[partition + i] = word % residue.classifications;
              word = Math.floor(word / residue.classifications);
            }
          }
        }
        for (let i = 0; i < perWord && partition < partitions; i++, partition++) {
          for (const c of classes) {
            const book = residue.books[c[partition]!]![pass]!;
            if (book < 0) continue;
            const words = Math.ceil(residue.partitionSize / codebooks[book]!.dimensions);
            for (let k = 0; k < words; k++) symbol(book);
          }
        }
      }
    }
  }
}

function isHeader(packet: Uint8Array | undefined, type: number): packet is Uint8Array {
  return packet !== undefined && packet.length > 7 && packet[0] === type && String.fromCharCode(...packet.subarray(1, 7)) === "vorbis";
}

/* ---------- Ogg container ---------- */

interface OggStream {
  serial: number;
  packets: Uint8Array[];
  /** Per page with a completed packet: its granule position and the packets finished by its end. */
  positions: { granule: bigint; packets: number }[];
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

function oggCrc(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.length; i++) {
    const byte = i >= 22 && i < 26 ? 0 : page[i]!; // the checksum field itself counts as 0
    crc = ((crc << 8) ^ CRC_TABLE[(crc >>> 24) ^ byte]!) >>> 0;
  }
  return crc;
}

function readOgg(bytes: Uint8Array): OggStream {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packets: Uint8Array[] = [];
  const positions: OggStream["positions"] = [];
  let serial: number | undefined;
  let open: Uint8Array[] = [];
  let ended = false;
  let sequence = 0;
  for (let at = 0; at < bytes.length; ) {
    if (ended || at + 27 > bytes.length || view.getUint32(at) !== 0x4f676753 || bytes[at + 4] !== 0) {
      throw new Unsupported("not a single clean Ogg stream");
    }
    const flags = bytes[at + 5]!;
    const segments = bytes.subarray(at + 27, at + 27 + bytes[at + 26]!);
    let body = at + 27 + segments.length;
    const end = body + segments.reduce((n, s) => n + s, 0);
    if (end > bytes.length || oggCrc(bytes.subarray(at, end)) !== view.getUint32(at + 22, true)) {
      throw new Unsupported("damaged Ogg page");
    }
    serial ??= view.getUint32(at + 14, true);
    const continued = (flags & 1) !== 0;
    if (
      view.getUint32(at + 14, true) !== serial ||
      view.getUint32(at + 18, true) !== sequence++ ||
      ((flags & 2) !== 0) !== (at === 0) ||
      continued !== open.length > 0
    ) {
      throw new Unsupported("multiplexed, chained or gapped Ogg stream");
    }
    const complete = packets.length;
    for (const size of segments) {
      open.push(bytes.subarray(body, body + size));
      body += size;
      if (size < 255) {
        packets.push(concat(open));
        open = [];
      }
    }
    if (packets.length > complete) positions.push({ granule: view.getBigInt64(at + 6, true), packets: packets.length });
    ended = (flags & 4) !== 0;
    at = end;
  }
  if (serial === undefined || open.length > 0 || !ended) throw new Unsupported("Ogg stream does not end cleanly");
  return { serial, packets, positions };
}

function writeOgg(source: OggStream, packets: Uint8Array[], vorbis: VorbisStream): Uint8Array {
  // Granule position after every packet, from the block sizes: each block
  // yields a quarter of the previous block plus a quarter of its own.
  const granules: bigint[] = [];
  let total = 0;
  let previous = 0;
  source.packets.forEach((packet, i) => {
    if (i >= 3 && packet.length > 0) {
      const size = vorbis.blockSize(packet);
      if (previous > 0) total += previous / 4 + size / 4;
      previous = size;
    }
    granules.push(BigInt(total));
  });
  // Pages may only be merged when these agree with the file. If they do not,
  // the file trims or delays its start through a page's position, which only
  // survives if every page keeps its packets. The last page may say less than
  // computed, which cuts the tail off the final block.
  const lastPosition = source.positions[source.positions.length - 1]!;
  const mergeable = source.positions.every(({ granule, packets: count }, i) => {
    const computed = granules[count - 1]!;
    if (i < source.positions.length - 1) return granule === computed;
    const before = granules[(source.positions[i - 1]?.packets ?? 1) - 1]!;
    return granule <= computed && granule >= before;
  });
  const pageEnds = new Set([1, 3, packets.length]);
  if (!mergeable) {
    for (const p of source.positions) {
      granules[p.packets - 1] = p.granule;
      pageEnds.add(p.packets);
    }
  }
  granules[granules.length - 1] = lastPosition.granule;
  // The first audio page always stays as it was: some decoders (ffmpeg) work
  // out where the sound starts from it, and cannot if it is also the last.
  pageEnds.add(source.positions.find((p) => p.packets > 3)?.packets ?? packets.length);

  const pages: Uint8Array[] = [];
  let segments: number[] = [];
  let body: Uint8Array[] = [];
  let granule = -1n;
  let continues = false;
  const flush = (last: boolean, splitsPacket: boolean): void => {
    const page = new Uint8Array(27 + segments.length + segments.reduce((n, s) => n + s, 0));
    const view = new DataView(page.buffer);
    view.setUint32(0, 0x4f676753);
    page[5] = (continues ? 1 : 0) | (pages.length === 0 ? 2 : 0) | (last ? 4 : 0);
    view.setBigInt64(6, granule, true);
    view.setUint32(14, source.serial, true);
    view.setUint32(18, pages.length, true);
    page[26] = segments.length;
    page.set(segments, 27);
    let at = 27 + segments.length;
    for (const part of body) {
      page.set(part, at);
      at += part.length;
    }
    view.setUint32(22, oggCrc(page), true);
    pages.push(page);
    segments = [];
    body = [];
    granule = -1n;
    continues = splitsPacket;
  };
  packets.forEach((packet, i) => {
    for (let at = 0; ; at += 255) {
      if (segments.length === MAX_PAGE_SEGMENTS) flush(false, at > 0);
      const part = packet.subarray(at, at + 255);
      segments.push(part.length);
      body.push(part);
      if (part.length < 255) break;
    }
    granule = granules[i]!;
    if (pageEnds.has(i + 1)) flush(i === packets.length - 1, false);
  });
  return concat(pages);
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
