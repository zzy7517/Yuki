/** Small insertion-order LRU helpers shared by per-wire and per-host caches. */

/** Read `key` and refresh its recency in an insertion-order `Map`. */
export function getLru<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) {
    return undefined;
  }
  map.delete(key);
  map.set(key, value);
  return value;
}

/**
 * Insert or refresh `key` in `map` and evict the oldest entries above `max`.
 * When `onEvict` is provided, it runs for a replaced entry at the same `key` as well as each
 * entry evicted for capacity.
 */
export function setLru<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  max: number,
  onEvict?: (evicted: V, evictedKey: K) => void,
): void {
  const previous = map.get(key);
  if (previous !== undefined && previous !== value) {
    map.delete(key);
    onEvict?.(previous, key);
  } else {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > max) {
    const first = map.entries().next();
    if (first.done === true) {
      break;
    }
    const [evictedKey, evicted] = first.value;
    map.delete(evictedKey);
    onEvict?.(evicted, evictedKey);
  }
}

/** Look up or create the `Map` bound to an owner object (`host` or `Wire`) in a `WeakMap`. */
export function mapOf<Owner extends object, K, V>(
  store: WeakMap<Owner, Map<K, V>>,
  owner: Owner,
): Map<K, V> {
  let map = store.get(owner);
  if (map === undefined) {
    map = new Map();
    store.set(owner, map);
  }
  return map;
}
