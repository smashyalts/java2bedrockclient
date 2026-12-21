/**
 * Allocator for names that must stay unique inside one `used` set. Remembers
 * the next suffix per base so N identical names cost O(N) total rather than
 * rescanning from `_2` for every one (which is O(N²) on a hostile file with
 * tens of thousands of duplicate names — R2-27).
 */
export function makeUnique(used: Set<string>): (base: string) => string {
  const next = new Map<string, number>();
  return (base: string): string => {
    let candidate = base;
    if (used.has(candidate)) {
      let i = next.get(base) ?? 2;
      while (used.has(`${base}_${i}`)) i++;
      candidate = `${base}_${i}`;
      next.set(base, i + 1);
    }
    used.add(candidate);
    return candidate;
  };
}
