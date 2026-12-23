import { expect, test } from "nsh/test";
import { getLru, mapOf, setLru } from "../src/services/bounded-lru";

test("setLru and getLru keep bounded insertion order and promote recent reads", () => {
  const map = new Map<string, number>();
  const evicted: Array<[string, number]> = [];
  const onEvict = (value: number, key: string) => evicted.push([key, value]);

  setLru(map, "a", 1, 3, onEvict);
  setLru(map, "b", 2, 3, onEvict);
  setLru(map, "c", 3, 3, onEvict);
  expect(evicted).toEqual([]);

  // Reading "a" promotes it to most-recently-used so "b" is evicted next.
  expect(getLru(map, "a")).toBe(1);
  expect(getLru(map, "missing")).toBeUndefined();

  setLru(map, "d", 4, 3, onEvict);
  expect([...map.entries()]).toEqual([
    ["c", 3],
    ["a", 1],
    ["d", 4],
  ]);
  expect(evicted).toEqual([["b", 2]]);

  // Replacing an existing key runs onEvict for the superseded value and promotes the key.
  setLru(map, "c", 30, 3, onEvict);
  expect([...map.entries()]).toEqual([
    ["a", 1],
    ["d", 4],
    ["c", 30],
  ]);
  // Replacing with the exact same reference refreshes recency without evicting it.
  setLru(map, "a", 1, 3, onEvict);
  expect([...map.entries()]).toEqual([
    ["d", 4],
    ["c", 30],
    ["a", 1],
  ]);
  expect(evicted).toEqual([
    ["b", 2],
    ["c", 3],
  ]);
});

test("mapOf isolates per-owner maps inside a WeakMap", () => {
  const store = new WeakMap<object, Map<string, string>>();
  const hostA = {};
  const hostB = {};

  const mapA = mapOf(store, hostA);
  mapA.set("k", "from-a");
  expect(mapOf(store, hostA)).toBe(mapA);
  expect(mapOf(store, hostB).get("k")).toBeUndefined();
});
