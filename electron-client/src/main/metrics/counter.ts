/**
 * Ported Counter subset from Python's collections.Counter.
 *
 * Backing store is a JS Map, which preserves insertion order natively. That's
 * the tie-break anchor for `most_common`: equal counts resolve in
 * first-seen-asc order, matching CPython 3.7+ dict semantics.
 *
 * Faithful subset — only what coder_profile/metrics.py uses:
 *   - construction from an Object or another Counter
 *   - `inc`, `add` (Counter.update), `get` (with default)
 *   - `most_common(n?)`, `sum()`, `entries()`, `toObject()`
 */

export class Counter {
  private readonly m = new Map<string, number>();

  constructor(init: Counter | Record<string, number> = {}) {
    if (init instanceof Counter) {
      for (const [k, v] of init.entries()) this.m.set(k, v);
    } else {
      for (const [k, v] of Object.entries(init)) this.m.set(k, v);
    }
  }

  inc(key: string, by = 1): void {
    this.m.set(key, (this.m.get(key) ?? 0) + by);
  }

  /** Counter.update: adds counts (does NOT replace). */
  add(other: Counter | Record<string, number>): void {
    const entries =
      other instanceof Counter ? other.entries() : Object.entries(other);
    for (const [k, v] of entries) {
      this.m.set(k, (this.m.get(k) ?? 0) + v);
    }
  }

  get(key: string, def = 0): number {
    return this.m.get(key) ?? def;
  }

  has(key: string): boolean {
    return this.m.has(key);
  }

  get size(): number {
    return this.m.size;
  }

  sum(): number {
    let total = 0;
    for (const v of this.m.values()) total += v;
    return total;
  }

  *entries(): IterableIterator<[string, number]> {
    yield* this.m.entries();
  }

  keys(): IterableIterator<string> {
    return this.m.keys();
  }

  /**
   * most_common(n?) → array of [key, count] pairs sorted by:
   *   1. count DESC
   *   2. first_seen index ASC (Map insertion order — matches Python 3.7+)
   * Limited to `n` entries when provided. Returns all when omitted.
   */
  most_common(n?: number): Array<[string, number]> {
    const pairs = Array.from(this.m.entries());
    pairs.sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      // First-seen wins on ties — Map order is preserved by Array.from, so
      // stable-sort with `a before b when counts equal` is correct.
      return 0;
    });
    return n === undefined ? pairs : pairs.slice(0, Math.max(0, n));
  }

  toObject(): Record<string, number> {
    const o: Record<string, number> = {};
    for (const [k, v] of this.m) o[k] = v;
    return o;
  }
}
