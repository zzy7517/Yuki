import { describe, expect, it } from "vitest";
import type { EventFrame } from "@yuki/client-wire-proto";
import { createEventRing, matchesFilter } from "../src/pipe/ring";

function frame(name: string, seq: number): EventFrame {
  return {
    type: "event",
    target: "t1",
    name,
    seq,
    data: { seq },
  };
}

describe("createEventRing", () => {
  it("handles zero and negative capacities safely", () => {
    for (const cap of [0, -5]) {
      const ring = createEventRing(cap);
      ring.push(frame("tool:start", 1));
      expect(ring.size()).toBe(0);
      expect(ring.tail()).toEqual([]);
      expect(ring.tail("tool")).toEqual([]);
    }
  });

  it("maintains oldest-first ordering and case-insensitive filtering across wraparound", () => {
    const ring = createEventRing(4);
    const add = (entries: readonly [string, number][]): void => {
      for (const [name, seq] of entries) {
        ring.push(frame(name, seq));
      }
    };
    add([
      ["tool:start", 1],
      ["turn:delta", 2],
    ]);
    expect(ring.size()).toBe(2);
    expect(ring.tail().map((f) => f.seq)).toEqual([1, 2]);

    add([
      ["tool:end", 3],
      ["turn:done", 4],
    ]);
    expect(ring.size()).toBe(4);
    expect(ring.tail().map((f) => f.seq)).toEqual([1, 2, 3, 4]);

    // Wrap multiple times so head lands mid-buffer and then back to 0.
    add([
      ["TOOL:retry", 5],
      ["turn:delta", 6],
    ]);
    expect(ring.size()).toBe(4);
    expect(ring.tail().map((f) => f.seq)).toEqual([3, 4, 5, 6]);
    expect(ring.tail("  tool ").map((f) => f.seq)).toEqual([3, 5]);
    expect(ring.tail("   ").map((f) => f.seq)).toEqual([3, 4, 5, 6]);

    add([
      ["turn:delta", 7],
      ["tool:finish", 8],
    ]);
    expect(ring.tail().map((f) => f.seq)).toEqual([5, 6, 7, 8]);
    expect(ring.tail("tool").map((f) => f.seq)).toEqual([5, 8]);
  });

  it("matchesFilter checks case-insensitive substrings", () => {
    expect(matchesFilter("tool:start", undefined)).toBe(true);
    expect(matchesFilter("tool:start", "  ")).toBe(true);
    expect(matchesFilter("tool:start", "TOOL")).toBe(true);
    expect(matchesFilter("tool:start", "turn")).toBe(false);
  });
});
