/*
 * TTL + fresh-token + in-flight deduplicating cache shared by local (`offer.ts`) and SSH
 * (`apps/host/src/ssh/runtimes.ts`) runtime probes.
 *
 * Concurrent non-fresh reads for the same key share a single in-flight promise. A `fresh` read (or
 * `invalidate`) bumps that key's generation token so an older probe finishing late cannot overwrite
 * the fresher value or evict the fresher in-flight promise. `clear()` bumps a cache-wide epoch so
 * probes still in flight when a host is disposed cannot repopulate the cache afterward.
 */

/** Default duration (1 minute) a probed runtime row or inventory stands before re-probing. */
export const RUNTIME_CACHE_TTL_MS = 60_000;

export interface TimedCacheOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

interface CacheEntry<V> {
  at: number;
  value: V;
  expired: boolean;
}

export class TimedCache<K, V> {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<K, CacheEntry<V>>();
  readonly #tokens = new Map<K, number>();
  readonly #inflight = new Map<K, Promise<V>>();
  #epoch = 0;

  constructor(options: TimedCacheOptions = {}) {
    this.#ttlMs = options.ttlMs ?? RUNTIME_CACHE_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  /**
   * Return a cached entry younger than `ttlMs`, share an in-flight `load`, or start a new `load`.
   * When `fresh` is true, invalidates any cached/in-flight state for `key` and forces a new `load`.
   */
  get(key: K, load: () => Promise<V>, fresh = false): Promise<V> {
    if (!fresh) {
      const hit = this.#entries.get(key);
      if (
        hit !== undefined &&
        !hit.expired &&
        this.#now() - hit.at < this.#ttlMs
      ) {
        return Promise.resolve(hit.value);
      }
      const going = this.#inflight.get(key);
      if (going !== undefined) {
        return going;
      }
    } else {
      this.invalidate(key);
    }

    const epoch = this.#epoch;
    const token = this.#tokens.get(key) ?? 0;
    let raw: Promise<V>;
    try {
      raw = load();
    } catch (error) {
      raw = Promise.reject(error);
    }

    let pending!: Promise<V>;
    pending = raw
      .then((value) => {
        if (this.#epoch === epoch && (this.#tokens.get(key) ?? 0) === token) {
          this.#entries.set(key, {
            at: this.#now(),
            value,
            expired: false,
          });
        }
        return value;
      })
      .finally(() => {
        if (this.#inflight.get(key) === pending) {
          this.#inflight.delete(key);
        }
      });

    this.#inflight.set(key, pending);
    return pending;
  }

  /** Store an authoritative value directly, superseding any older in-flight load for `key`. */
  set(key: K, value: V): void {
    this.#tokens.set(key, (this.#tokens.get(key) ?? 0) + 1);
    this.#inflight.delete(key);
    this.#entries.set(key, {
      at: this.#now(),
      value,
      expired: false,
    });
  }

  /**
   * Force the next `get(key)` to reload and prevent any currently in-flight load for `key` from
   * writing to the cache, while preserving `peekLast(key)` until a new value arrives or `clear()`.
   */
  invalidate(key: K): void {
    this.#tokens.set(key, (this.#tokens.get(key) ?? 0) + 1);
    this.#inflight.delete(key);
    const hit = this.#entries.get(key);
    if (hit !== undefined) {
      hit.expired = true;
    }
  }

  /**
   * Synchronously read the most recently stored value for `key` regardless of TTL expiry (returns
   * `undefined` if never loaded or after `clear()`).
   */
  peekLast(key: K): V | undefined {
    return this.#entries.get(key)?.value;
  }

  /** Drop all cached values and prevent any currently in-flight loads from writing after disposal. */
  clear(): void {
    this.#epoch += 1;
    this.#entries.clear();
    this.#tokens.clear();
    this.#inflight.clear();
  }
}
