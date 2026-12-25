/**
 * Slow, thorough deflate for small PNG streams, in the style of zopfli: parse,
 * derive symbol costs from the parse, parse again with those costs, and keep
 * the smallest result that was actually encoded.
 *
 * Two things matter more on pixel art than in zopfli's usual input, and are
 * handled here:
 *  - A distance is chosen by its code, not by being nearest. Sprites reuse a
 *    few distances (one pixel, one row), so a farther match with a code that is
 *    already cheap beats a nearer one with a rare code. The longest match for
 *    every distance code is kept for the parser to choose from.
 *  - The code tables are often a fifth of the stream. A symbol's cost includes
 *    a share of its table entry, so the parser avoids symbols used once.
 *
 * Output is a zlib stream any inflater reads.
 */

const MIN_MATCH = 3;
const MAX_MATCH = 258;
const WINDOW = 32768;
const END_OF_BLOCK = 256;
const LITERALS = 286;
const DISTANCES = 30;
/** Earlier occurrences looked at per position; runs of blank pixels have thousands. */
const MAX_CHAIN = 1024;
/** Occurrences still looked at after one reached the longest possible match. */
const CHAIN_AFTER_LONGEST = 128;
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const LENGTH_SYMBOL = new Uint16Array(MAX_MATCH + 1);
const LENGTH_EXTRA = new Uint8Array(MAX_MATCH + 1);
const LENGTH_BASE = new Uint16Array(MAX_MATCH + 1);
{
  let length = MIN_MATCH;
  for (let symbol = 257; symbol < 285; symbol++) {
    const extra = symbol < 265 ? 0 : (symbol - 261) >> 2;
    const base = length;
    for (let i = 0; i < 1 << extra && length < MAX_MATCH; i++, length++) {
      LENGTH_SYMBOL[length] = symbol;
      LENGTH_EXTRA[length] = extra;
      LENGTH_BASE[length] = base;
    }
  }
  LENGTH_SYMBOL[MAX_MATCH] = 285;
  LENGTH_BASE[MAX_MATCH] = MAX_MATCH;
}
const DISTANCE_EXTRA = Array.from({ length: DISTANCES }, (_, s) => (s < 4 ? 0 : (s - 2) >> 1));
const DISTANCE_BASE: number[] = [];
for (let s = 0, base = 1; s < DISTANCES; s++) {
  DISTANCE_BASE.push(base);
  base += 1 << DISTANCE_EXTRA[s]!;
}

/** Distance code by distance, 1 to 32768. */
const DISTANCE_SYMBOL = new Uint8Array(WINDOW + 1);
for (let s = 0; s < DISTANCES; s++) {
  DISTANCE_SYMBOL.fill(s, DISTANCE_BASE[s]!, DISTANCE_BASE[s]! + (1 << DISTANCE_EXTRA[s]!));
}

/** For every position, the longest match per distance code, longest first. */
interface Matches {
  start: Uint32Array;
  length: Uint16Array;
  distance: Uint16Array;
}

function findMatches(data: Uint8Array): Matches {
  const n = data.length;
  const start = new Uint32Array(n + 1);
  const lengths: number[] = [];
  const distances: number[] = [];
  const head = new Int32Array(1 << 15).fill(-1);
  const previous = new Int32Array(n);
  // Inside a run of one byte nearly every earlier position of any such run is a
  // candidate, but only one with the same length to go can match past its end.
  // Those have a chain of their own.
  const run = new Uint16Array(n + 1);
  for (let i = n - 1; i >= 0; i--) run[i] = data[i] === data[i + 1] ? Math.min(MAX_MATCH, run[i + 1]! + 1) : 1;
  const runHead = new Int32Array(256 * (MAX_MATCH + 1)).fill(-1);
  const runPrevious = new Int32Array(n);

  const longest = new Uint16Array(DISTANCES);
  const at = new Uint16Array(DISTANCES);
  let limit = 0;
  const follow = (i: number, first: number, chain: Int32Array): void => {
    let left = MAX_CHAIN;
    for (let c = first; c >= 0 && i - c < WINDOW && left > 0; c = chain[c]!, left--) {
      const symbol = DISTANCE_SYMBOL[i - c]!;
      const best = longest[symbol]!;
      if (best === limit || data[c] !== data[i] || (best > 0 && data[c + best] !== data[i + best])) continue;
      let l = Math.min(run[c]!, run[i]!, limit);
      while (l < limit && data[c + l] === data[i + l]) l++;
      if (l <= best || l < MIN_MATCH) continue;
      longest[symbol] = l;
      at[symbol] = i - c;
      if (l === limit) left = Math.min(left, CHAIN_AFTER_LONGEST);
    }
  };
  for (let i = 0; i < n; i++) {
    start[i] = lengths.length;
    if (i + MIN_MATCH > n) continue;
    limit = Math.min(MAX_MATCH, n - i);
    longest.fill(0);
    if (run[i]! >= MIN_MATCH) {
      const key = data[i]! * (MAX_MATCH + 1) + run[i]!;
      follow(i, runHead[key]!, runPrevious);
      runPrevious[i] = runHead[key]!;
      runHead[key] = i;
    }
    const hash = ((data[i]! << 10) ^ (data[i + 1]! << 5) ^ data[i + 2]!) & 0x7fff;
    follow(i, head[hash]!, previous);
    previous[i] = head[hash]!;
    head[hash] = i;
    // Insert in order of falling length; equal lengths stay nearest first.
    const begin = lengths.length;
    for (let s = 0; s < DISTANCES; s++) {
      const length = longest[s]!;
      if (length === 0) continue;
      let to = lengths.length;
      for (; to > begin && lengths[to - 1]! < length; to--) {
        lengths[to] = lengths[to - 1]!;
        distances[to] = distances[to - 1]!;
      }
      lengths[to] = length;
      distances[to] = at[s]!;
    }
  }
  start[n] = lengths.length;
  return { start, length: Uint16Array.from(lengths), distance: Uint16Array.from(distances) };
}

/** Parsed block: a literal is length 0 with the byte in `value`, a match has its distance there. */
interface Parse {
  length: Uint16Array;
  value: Uint16Array;
}

interface Costs {
  literal: Float64Array;
  distance: Float64Array;
}

/** Work arrays of {@link parse}, reused between iterations. */
interface ParseSpace {
  cost: Float64Array;
  viaLength: Uint16Array;
  viaDistance: Uint16Array;
}

/** Cheapest way through data[from, to) at the given symbol costs. */
function parse(data: Uint8Array, from: number, to: number, matches: Matches, costs: Costs, space: ParseSpace): Parse {
  const n = to - from;
  const { cost, viaLength, viaDistance } = space;
  const { start, length: matchLength, distance: matchDistance } = matches;
  const literalCost = costs.literal;
  const lengthCost = new Float64Array(MAX_MATCH + 1);
  for (let l = MIN_MATCH; l <= MAX_MATCH; l++) lengthCost[l] = literalCost[LENGTH_SYMBOL[l]!]! + LENGTH_EXTRA[l]!;
  const distanceCost = costs.distance.map((c, s) => c + DISTANCE_EXTRA[s]!);
  cost.fill(Infinity);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const here = cost[i]!;
    const literal = here + literalCost[data[from + i]!]!;
    if (literal < cost[i + 1]!) {
      cost[i + 1] = literal;
      viaLength[i + 1] = 0;
    }
    const end = start[from + i + 1]!;
    let m = start[from + i]!;
    if (m === end) continue;
    let cheapest = Infinity;
    let distance = 0;
    // From the longest length down, more and more distances become available.
    for (let l = Math.min(matchLength[m]!, n - i); l >= MIN_MATCH; ) {
      for (; m < end && matchLength[m]! >= l; m++) {
        const d = matchDistance[m]!;
        const c = distanceCost[DISTANCE_SYMBOL[d]!]!;
        if (c < cheapest) {
          cheapest = c;
          distance = d;
        }
      }
      const until = m < end ? Math.max(MIN_MATCH - 1, matchLength[m]!) : MIN_MATCH - 1;
      for (; l > until; l--) {
        const c = here + lengthCost[l]! + cheapest;
        if (c < cost[i + l]!) {
          cost[i + l] = c;
          viaLength[i + l] = l;
          viaDistance[i + l] = distance;
        }
      }
    }
  }
  let symbols = 0;
  for (let i = n; i > 0; i -= viaLength[i]! || 1) symbols++;
  const length = new Uint16Array(symbols);
  const value = new Uint16Array(symbols);
  for (let i = n; i > 0; ) {
    const l = viaLength[i]!;
    length[--symbols] = l;
    value[symbols] = l === 0 ? data[from + i - 1]! : viaDistance[i]!;
    i -= l || 1;
  }
  return { length, value };
}

interface Histogram {
  literal: Uint32Array;
  distance: Uint32Array;
}

function count(p: Parse, from = 0, to = p.length.length): Histogram {
  const literal = new Uint32Array(LITERALS);
  const distance = new Uint32Array(DISTANCES);
  for (let i = from; i < to; i++) {
    const l = p.length[i]!;
    if (l === 0) literal[p.value[i]!]!++;
    else {
      literal[LENGTH_SYMBOL[l]!]!++;
      distance[DISTANCE_SYMBOL[p.value[i]!]!]!++;
    }
  }
  literal[END_OF_BLOCK] = 1;
  return { literal, distance };
}

/** Optimal code lengths of at most `limit` bits. */
function codeLengths(counts: ArrayLike<number>, limit: number): Uint8Array {
  const out = new Uint8Array(counts.length);
  const used: number[] = [];
  for (let i = 0; i < counts.length; i++) if (counts[i]! > 0) used.push(i);
  if (used.length <= 1) {
    for (const s of used) out[s] = 1;
    return out;
  }
  used.sort((a, b) => counts[a]! - counts[b]! || a - b);
  // Plain Huffman with two queues; both stay sorted by weight.
  const n = used.length;
  const weight = new Float64Array(2 * n - 1);
  const parent = new Uint16Array(2 * n - 1);
  for (let i = 0; i < n; i++) weight[i] = counts[used[i]!]!;
  for (let leaf = 0, inner = n, made = n; made < 2 * n - 1; made++) {
    for (let side = 0; side < 2; side++) {
      const take = inner >= made || (leaf < n && weight[leaf]! <= weight[inner]!) ? leaf++ : inner++;
      weight[made]! += weight[take]!;
      parent[take] = made;
    }
  }
  const depth = new Uint16Array(2 * n - 1);
  let deepest = 0;
  for (let i = 2 * n - 3; i >= 0; i--) {
    depth[i] = depth[parent[i]!]! + 1;
    deepest = Math.max(deepest, depth[i]!);
  }
  if (deepest <= limit) {
    for (let i = 0; i < n; i++) out[used[i]!] = depth[i]!;
    return out;
  }

  // Too deep: package-merge finds the best lengths within the limit.
  interface Item {
    weight: number;
    symbol: number;
    pair?: [Item, Item];
  }
  const leaves: Item[] = used.map((symbol) => ({ weight: counts[symbol]!, symbol }));
  let row = leaves;
  for (let bit = 1; bit < limit; bit++) {
    const next: Item[] = [];
    let leaf = 0;
    for (let i = 0; i + 1 < row.length; i += 2) {
      const weight = row[i]!.weight + row[i + 1]!.weight;
      while (leaf < leaves.length && leaves[leaf]!.weight <= weight) next.push(leaves[leaf++]!);
      next.push({ weight, symbol: -1, pair: [row[i]!, row[i + 1]!] });
    }
    while (leaf < leaves.length) next.push(leaves[leaf++]!);
    row = next;
  }
  const stack = row.slice(0, 2 * used.length - 2);
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (item.pair !== undefined) stack.push(...item.pair);
    else out[item.symbol]!++;
  }
  return out;
}

/** Run-length coded code lengths: symbol and extra-bit value pairs. */
interface Table {
  literals: number;
  distances: number;
  symbols: number[];
  extras: number[];
  /** Code lengths for the 19 code-length symbols. */
  code: Uint8Array;
  codeCount: number;
  bits: number;
}

const RUN_EXTRA = [2, 3, 7];
/** The table's own counts, and at least four code lengths of 3 bits. */
const MIN_TABLE_BITS = 14 + 4 * 3;

function buildTable(literal: Uint8Array, distance: Uint8Array, rounds = 5): Table {
  let literals = LITERALS;
  while (literals > 257 && literal[literals - 1] === 0) literals--;
  let distances = DISTANCES;
  while (distances > 1 && distance[distances - 1] === 0) distances--;
  const n = literals + distances;
  const all = new Uint8Array(n);
  all.set(literal.subarray(0, literals));
  all.set(distance.subarray(0, distances), literals);
  // How many equal lengths follow from each position on, itself included.
  const run = new Uint16Array(n + 1);
  for (let i = n - 1; i >= 0; i--) run[i] = i + 1 < n && all[i + 1] === all[i] ? run[i + 1]! + 1 : 1;

  let price = new Uint8Array(19).fill(4);
  const cost = new Uint16Array(n + 1);
  let steps = new Uint8Array(n);
  let symbols = new Uint8Array(n);
  let best: { steps: Uint8Array; symbols: Uint8Array; code: Uint8Array; codeCount: number; bits: number } | undefined;
  for (let round = 0; round < rounds; round++) {
    // Cheapest split into single lengths and repeats at the current prices.
    const [again, zeros, manyZeros] = [price[16]! + 2, price[17]! + 3, price[18]! + 7];
    for (let i = n - 1; i >= 0; i--) {
      let symbol = all[i]!;
      let step = 1;
      let cheapest = price[symbol]! + cost[i + 1]!;
      const repeats = run[i]!;
      if (repeats >= 3) {
        if (all[i] === 0) {
          for (let r = 3; r <= 138 && r <= repeats; r++) {
            const c = (r <= 10 ? zeros : manyZeros) + cost[i + r]!;
            if (c < cheapest) {
              cheapest = c;
              step = r;
              symbol = r <= 10 ? 17 : 18;
            }
          }
        }
        if (i > 0 && all[i - 1] === all[i]) {
          for (let r = 3; r <= 6 && r <= repeats; r++) {
            const c = again + cost[i + r]!;
            if (c < cheapest) {
              cheapest = c;
              step = r;
              symbol = 16;
            }
          }
        }
      }
      cost[i] = cheapest;
      steps[i] = step;
      symbols[i] = symbol;
    }
    const counts = new Uint32Array(19);
    for (let i = 0; i < n; i += steps[i]!) counts[symbols[i]!]!++;
    const code = codeLengths(counts, 7);
    // A lone code would leave the tree incomplete, which some inflaters reject.
    if (counts.filter((c) => c > 0).length === 1) code[counts[0] === 0 ? 0 : 1] = 1;
    let codeCount = 19;
    while (codeCount > 4 && code[CODE_LENGTH_ORDER[codeCount - 1]!] === 0) codeCount--;
    let bits = 14 + codeCount * 3;
    for (let s = 0; s < 19; s++) bits += counts[s]! * (code[s]! + (s >= 16 ? RUN_EXTRA[s - 16]! : 0));
    if (best === undefined || bits < best.bits) {
      best = { steps, symbols, code, codeCount, bits };
      steps = new Uint8Array(n);
      symbols = new Uint8Array(n);
    }
    const next = code.map((l) => (l === 0 ? 7 : l));
    // The same prices would only give the same table again.
    if (next.every((p, i) => p === price[i])) break;
    price = next;
  }
  const { code, codeCount, bits } = best!;
  const table: Table = { literals, distances, symbols: [], extras: [], code, codeCount, bits };
  for (let i = 0; i < n; i += best!.steps[i]!) {
    const symbol = best!.symbols[i]!;
    table.symbols.push(symbol);
    table.extras.push(symbol < 16 ? 0 : best!.steps[i]! - (symbol === 18 ? 11 : 3));
  }
  return table;
}

interface Codes {
  literal: Uint8Array;
  distance: Uint8Array;
  /** Undefined for the fixed codes, which need no table. */
  table?: Table;
  bits: number;
}

const FIXED_LITERAL = Uint8Array.from({ length: LITERALS }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8));
const FIXED_DISTANCE = new Uint8Array(DISTANCES).fill(5);

function symbolBits(h: Histogram, literal: Uint8Array, distance: Uint8Array): number {
  let bits = 0;
  for (let i = 0; i < LITERALS; i++) if (h.literal[i]! > 0) bits += h.literal[i]! * literal[i]!;
  for (let i = 0; i < DISTANCES; i++) if (h.distance[i]! > 0) bits += h.distance[i]! * distance[i]!;
  return bits;
}

/** Best codes found for a histogram; `bits` excludes the extra bits of lengths and distances. */
function chooseCodes(h: Histogram): Codes {
  let best: Codes = {
    literal: FIXED_LITERAL,
    distance: FIXED_DISTANCE,
    bits: 3 + symbolBits(h, FIXED_LITERAL, FIXED_DISTANCE),
  };
  // Counts nudged together give code lengths that repeat, and a shorter table.
  for (const blur of [0, 1, 2, 3]) {
    const literal = codeLengths(blurCounts(h.literal, blur), 15);
    const distance = codeLengths(blurCounts(h.distance, blur), 15);
    // Old inflaters reject fewer than two distance codes.
    const used = distance.filter((l) => l > 0).length;
    if (used === 0) distance[0] = distance[1] = 1;
    else if (used === 1) distance[distance[0] === 0 ? 0 : 1] = 1;
    const symbols = symbolBits(h, literal, distance);
    if (3 + MIN_TABLE_BITS + symbols >= best.bits) continue;
    const table = buildTable(literal, distance);
    const bits = 3 + table.bits + symbols;
    if (bits < best.bits) best = { literal, distance, table, bits };
  }
  return best;
}

/** Replaces neighbouring counts that are close by one shared value; `strength` 0 leaves them alone. */
function blurCounts(counts: Uint32Array, strength: number): Uint32Array {
  if (strength === 0) return counts;
  const out = counts.slice();
  for (let i = 0; i < out.length; ) {
    if (counts[i] === 0) {
      i++;
      continue;
    }
    let end = i + 1;
    let sum = counts[i]!;
    while (end < out.length && counts[end]! > 0 && Math.abs(counts[end]! - sum / (end - i)) <= strength + (sum / (end - i)) * 0.15 * strength) {
      sum += counts[end++]!;
    }
    if (end - i >= 3) out.fill(Math.max(1, Math.round(sum / (end - i))), i, end);
    i = end;
  }
  return out;
}

/** Symbol costs in bits from how often each was used, plus a share of its table entry. */
function costsFrom(h: Histogram, tableShare: number): Costs {
  const from = (counts: Uint32Array): Float64Array => {
    let total = 0;
    for (const c of counts) total += c;
    const unused = Math.log2(Math.max(2, total)) + tableShare;
    return Float64Array.from(counts, (c) => (c === 0 ? unused : Math.max(0.2, Math.log2(total / c)) + tableShare / c));
  };
  return { literal: from(h.literal), distance: from(h.distance) };
}

interface Block {
  parse: Parse;
  codes: Codes;
  bits: number;
}

function extraBits(p: Parse): number {
  let bits = 0;
  for (let i = 0; i < p.length.length; i++) {
    const l = p.length[i]!;
    if (l > 0) bits += LENGTH_EXTRA[l]! + DISTANCE_EXTRA[DISTANCE_SYMBOL[p.value[i]!]!]!;
  }
  return bits;
}

function sameCounts(a: Histogram, b: Histogram): boolean {
  return a.literal.every((n, i) => n === b.literal[i]) && a.distance.every((n, i) => n === b.distance[i]);
}

/** Small deterministic generator: equal input has to give equal output. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const TABLE_SHARES = [3, 0, 6, 1.5];

function optimizeBlock(data: Uint8Array, from: number, to: number, matches: Matches, iterations: number): Block {
  const next = random(to - from);
  let best: Block | undefined;
  let costs: Costs = { literal: Float64Array.from(FIXED_LITERAL), distance: Float64Array.from(FIXED_DISTANCE) };
  let lastBits = -1;
  let restarts = 0;
  let bestCounts!: Histogram;
  let last: { counts: Histogram; codes: Codes } | undefined;
  const space: ParseSpace = {
    cost: new Float64Array(to - from + 1),
    viaLength: new Uint16Array(to - from + 1),
    viaDistance: new Uint16Array(to - from + 1),
  };
  for (let i = 0; i < iterations; i++) {
    const p = parse(data, from, to, matches, costs, space);
    const h = count(p);
    // A settled parse uses every symbol as often as the one before it.
    const codes = last !== undefined && sameCounts(last.counts, h) ? last.codes : chooseCodes(h);
    last = { counts: h, codes };
    const bits = codes.bits + extraBits(p);
    if (best === undefined || bits < best.bits) {
      best = { parse: p, codes, bits };
      bestCounts = h;
    }
    if (bits === lastBits) {
      // Settled: shake the best counts and approach again from there.
      restarts++;
      const shake = (counts: Uint32Array): Uint32Array =>
        counts.map((c, s) => (c > 0 && s !== END_OF_BLOCK && next() < 0.35 ? Math.max(1, Math.round(c * (0.4 + next() * 1.8))) : c));
      costs = costsFrom(
        { literal: shake(bestCounts.literal), distance: shake(bestCounts.distance) },
        TABLE_SHARES[restarts % TABLE_SHARES.length]!,
      );
      lastBits = -1;
    } else {
      costs = costsFrom(h, TABLE_SHARES[restarts % TABLE_SHARES.length]!);
      lastBits = bits;
    }
  }
  return best!;
}

/** Places to start a new block that are compared in all combinations. */
const SPLIT_POINTS = 32;
/** Shorter parses than this never pay for a second table. */
const MIN_SPLIT_SYMBOLS = 200;

/** Byte offsets where new code tables pay off, judged on an existing parse. */
function splitOffsets(p: Parse): number[] {
  const symbols = p.length.length;
  if (symbols < MIN_SPLIT_SYMBOLS) return [];
  const known = new Map<number, number>();
  const segment = (a: number, b: number): number => {
    const key = a * (symbols + 1) + b;
    let bits = known.get(key);
    if (bits === undefined) {
      const h = count(p, a, b);
      const literal = codeLengths(h.literal, 15);
      const distance = codeLengths(h.distance, 15);
      known.set(key, (bits = 3 + buildTable(literal, distance, 2).bits + symbolBits(h, literal, distance)));
    }
    return bits;
  };
  const points = Array.from({ length: SPLIT_POINTS + 1 }, (_, i) => Math.round((i * symbols) / SPLIT_POINTS));
  const cost = new Float64Array(SPLIT_POINTS + 1).fill(Infinity);
  const via = new Uint8Array(SPLIT_POINTS + 1);
  cost[0] = 0;
  for (let a = 0; a < SPLIT_POINTS; a++) {
    for (let b = a + 1; b <= SPLIT_POINTS; b++) {
      const c = cost[a]! + segment(points[a]!, points[b]!);
      if (c < cost[b]!) {
        cost[b] = c;
        via[b] = a;
      }
    }
  }
  const edges = [symbols];
  for (let b = via[SPLIT_POINTS]!; b > 0; b = via[b]!) edges.unshift(points[b]!);
  edges.unshift(0);
  // Slide every edge to its best place, in ever smaller steps.
  for (let step = Math.ceil(symbols / SPLIT_POINTS / 2); step >= 1; step >>= 1) {
    for (let e = 1; e < edges.length - 1; e++) {
      const [before, after] = [edges[e - 1]!, edges[e + 1]!];
      const around = (at: number): number => segment(before, at) + segment(at, after);
      for (const at of [edges[e]! - step, edges[e]! + step]) {
        if (at > before && at < after && around(at) < around(edges[e]!)) edges[e] = at;
      }
    }
  }
  const starts = new Set(edges.slice(1, -1));
  const offsets: number[] = [];
  let at = 0;
  for (let i = 0; i < symbols; i++) {
    if (starts.has(i)) offsets.push(at);
    at += Math.max(1, p.length[i]!);
  }
  return offsets;
}

class BitWriter {
  private readonly bytes: number[] = [];
  private pending = 0;
  private count = 0;

  write(value: number, bits: number): void {
    for (let i = 0; i < bits; i++) {
      this.pending |= ((value >> i) & 1) << this.count;
      if (++this.count === 8) this.align();
    }
  }
  align(): void {
    if (this.count === 0) return;
    this.bytes.push(this.pending);
    this.pending = this.count = 0;
  }
  raw(bytes: Iterable<number>): void {
    for (const b of bytes) this.bytes.push(b);
  }
  finish(): Uint8Array {
    this.align();
    return Uint8Array.from(this.bytes);
  }
}

/** Canonical Huffman codes, bit-reversed as deflate writes them. */
function canonicalCodes(lengths: Uint8Array): Uint16Array {
  const codes = new Uint16Array(lengths.length);
  let code = 0;
  for (let l = 1; l <= 15; l++) {
    for (let s = 0; s < lengths.length; s++) {
      if (lengths[s] !== l) continue;
      let reversed = 0;
      for (let i = 0; i < l; i++) reversed |= ((code >> i) & 1) << (l - 1 - i);
      codes[s] = reversed;
      code++;
    }
    code <<= 1;
  }
  return codes;
}

function writeBlock(out: BitWriter, block: Block, last: boolean): void {
  const { parse: p, codes } = block;
  out.write(last ? 1 : 0, 1);
  out.write(codes.table === undefined ? 1 : 2, 2);
  if (codes.table !== undefined) {
    const t = codes.table;
    out.write(t.literals - 257, 5);
    out.write(t.distances - 1, 5);
    out.write(t.codeCount - 4, 4);
    for (let i = 0; i < t.codeCount; i++) out.write(t.code[CODE_LENGTH_ORDER[i]!]!, 3);
    const code = canonicalCodes(t.code);
    t.symbols.forEach((s, i) => {
      out.write(code[s]!, t.code[s]!);
      if (s >= 16) out.write(t.extras[i]!, RUN_EXTRA[s - 16]!);
    });
  }
  // The fixed literal codes are assigned over 288 symbols, two of them unused.
  const literalLengths = codes.table === undefined ? Uint8Array.from([...codes.literal, 8, 8]) : codes.literal;
  const literal = canonicalCodes(literalLengths);
  const distance = canonicalCodes(codes.distance);
  for (let i = 0; i < p.length.length; i++) {
    const l = p.length[i]!;
    const symbol = l === 0 ? p.value[i]! : LENGTH_SYMBOL[l]!;
    out.write(literal[symbol]!, literalLengths[symbol]!);
    if (l === 0) continue;
    out.write(l - LENGTH_BASE[l]!, LENGTH_EXTRA[l]!);
    const d = p.value[i]!;
    const s = DISTANCE_SYMBOL[d]!;
    out.write(distance[s]!, codes.distance[s]!);
    out.write(d - DISTANCE_BASE[s]!, DISTANCE_EXTRA[s]!);
  }
  out.write(literal[END_OF_BLOCK]!, literalLengths[END_OF_BLOCK]!);
}

/** `data` as a zlib stream. Tens of milliseconds for a sprite, seconds for a 256×256 texture. */
export function zlibOptimal(data: Uint8Array, iterations = 30): Uint8Array {
  const matches = findMatches(data);
  const whole = optimizeBlock(data, 0, data.length, matches, iterations);
  let blocks = [whole];
  const offsets = splitOffsets(whole.parse);
  if (offsets.length > 0) {
    const edges = [0, ...offsets, data.length];
    const split = edges.slice(1).map((end, i) => optimizeBlock(data, edges[i]!, end, matches, iterations));
    if (split.reduce((n, b) => n + b.bits, 0) < whole.bits) blocks = split;
  }
  const out = new BitWriter();
  // 32 KB window; the second byte makes the pair a multiple of 31.
  out.raw([0x78, 0xda]);
  if (blocks.reduce((n, b) => n + b.bits, 0) > data.length * 8 + 40 && data.length < 0x10000) {
    out.raw([1, data.length & 255, data.length >> 8, ~data.length & 255, (~data.length >> 8) & 255]);
    out.raw(data);
  } else {
    blocks.forEach((block, i) => writeBlock(out, block, i === blocks.length - 1));
    out.align();
  }
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  out.raw([b >> 8, b & 255, a >> 8, a & 255]);
  return out.finish();
}
