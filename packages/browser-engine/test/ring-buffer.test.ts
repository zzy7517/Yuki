import { describe, expect, it } from "vitest";
import { RingBuffer } from "../src/ring-buffer";

interface MutableItem {
  readonly id: number;
  size: number;
}

describe("RingBuffer circular storage", () => {
  it("preserves FIFO order, eviction callbacks, and re-entrant callback state across wraparound", () => {
    const evicted: {
      id: number;
      sizeDuringEvict: number;
      totalDuringEvict: number;
    }[] = [];
    const ring = new RingBuffer<MutableItem>({
      maxItems: 4,
      measureBytes: (item) => item.size,
      onEvict: (item) => {
        evicted.push({
          id: item.id,
          sizeDuringEvict: ring.size(),
          totalDuringEvict: ring.totalBytes(),
        });
      },
    });

    for (let i = 1; i <= 10; i += 1) {
      expect(ring.push({ id: i, size: i * 10 })).toBe(i);
    }

    expect(ring.size()).toBe(4);
    expect(ring.currentSeq()).toBe(10);
    expect(ring.droppedCount()).toBe(6);
    expect(ring.totalBytes()).toBe(70 + 80 + 90 + 100);
    expect(ring.list().map((x) => x.id)).toEqual([7, 8, 9, 10]);
    expect(ring.list(2).map((x) => x.id)).toEqual([9, 10]);
    expect(ring.list(0)).toEqual([]);
    expect(ring.list(99).map((x) => x.id)).toEqual([7, 8, 9, 10]);

    // When item 5 overwrote item 1, totalBytes already reflected 2+3+4+5 = 140 and size was 4.
    expect(evicted[0]).toEqual({
      id: 1,
      sizeDuringEvict: 4,
      totalDuringEvict: 20 + 30 + 40 + 50,
    });
    expect(evicted.map((entry) => entry.id)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("handles maxItems=1, updateBytes byte-cap eviction after wrap, and findLast", () => {
    const evicted: number[] = [];
    const single = new RingBuffer<number>({
      maxItems: 1,
      onEvict: (v) => {
        evicted.push(v);
      },
    });
    for (const value of [10, 20, 30]) {
      single.push(value);
    }
    expect(single.list()).toEqual([30]);
    expect(evicted).toEqual([10, 20]);

    const byteEvicted: number[] = [];
    const ring = new RingBuffer<MutableItem>({
      maxItems: 5,
      maxBytes: 100,
      measureBytes: (item) => item.size,
      onEvict: (item) => {
        byteEvicted.push(item.id);
      },
    });
    const items: MutableItem[] = [];
    for (let i = 1; i <= 7; i += 1) {
      const item: MutableItem = { id: i, size: 15 };
      items.push(item);
      ring.push(item);
    }
    // Retained: ids 3..7 (total 75 bytes, wrapped inside capacity 5).
    expect(ring.list().map((x) => x.id)).toEqual([3, 4, 5, 6, 7]);
    const item6 = items[5];
    expect(item6).toBeDefined();
    if (item6 !== undefined) {
      item6.size = 75;
      ring.updateBytes(item6);
    }
    // Total became 135 -> evicts 3 (120), 4 (105), 5 (90 <= 100).
    expect(ring.list().map((x) => x.id)).toEqual([6, 7]);
    expect(ring.totalBytes()).toBe(90);
    expect(byteEvicted).toEqual([1, 2, 3, 4, 5]);
    expect(ring.findLast((item) => item.size === 15)?.id).toBe(7);
    expect(ring.findLast((item) => item.id === 6)?.id).toBe(6);
    expect(ring.findLast((item) => item.id === 99)).toBeUndefined();
  });

  it("handles since() boundaries, non-integers, NaN, and clear() across wrapped buffers", () => {
    const ring = new RingBuffer<number>({ maxItems: 5 });
    for (let i = 1; i <= 8; i += 1) {
      ring.push(i * 100);
    }
    // Buffer holds seq 4..8 -> values 400..800.
    expect(ring.since(-Infinity)).toEqual([400, 500, 600, 700, 800]);
    expect(ring.since(0)).toEqual([400, 500, 600, 700, 800]);
    expect(ring.since(3.5)).toEqual([400, 500, 600, 700, 800]);
    expect(ring.since(4)).toEqual([500, 600, 700, 800]);
    expect(ring.since(4.5)).toEqual([500, 600, 700, 800]);
    expect(ring.since(7)).toEqual([800]);
    expect(ring.since(8)).toEqual([]);
    expect(ring.since(99)).toEqual([]);
    expect(ring.since(Number.NaN)).toEqual([]);

    ring.clear();
    expect(ring.size()).toBe(0);
    expect(ring.since(0)).toEqual([]);
    expect(ring.push(900)).toBe(9);
    expect(ring.push(1000)).toBe(10);
    expect(ring.since(8)).toEqual([900, 1000]);
    expect(ring.since(9)).toEqual([1000]);
  });
});
