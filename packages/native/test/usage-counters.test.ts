import { describe, expect, it } from "vitest";
import {
  addUsage,
  aggregateUsageBatch,
  counterDiff,
  counterReset,
  gitStatus,
} from "../src/runtime.mjs";

describe("Blood usage counter diff and reset adapter", () => {
  it("handles unreported, explicit zero, alignment, cache dips, and resets", () => {
    expect(counterReset(undefined, { input: 1, output: 1 })).toBe(false);
    expect(counterReset({ input: 10, output: 5 }, undefined)).toBe(false);
    expect(
      counterReset({ input: 10, output: 5 }, { input: 10, output: 5 }),
    ).toBe(false);
    expect(
      counterReset({ input: 10, output: 5 }, { input: 9, output: 6 }),
    ).toBe(true);
    expect(
      counterReset({ input: 10, output: 5 }, { input: 11, output: 4 }),
    ).toBe(true);

    expect(counterDiff({ input: 10, output: 2 }, undefined)).toEqual({
      status: "unreported",
      reset: false,
      aligned: false,
      usage: undefined,
    });

    const explicitZero = counterDiff(undefined, { input: 0, output: 0 });
    expect(explicitZero.status).toBe("delta");
    expect(explicitZero.usage.totalTokens).toBe(0);
    expect("reasoning" in explicitZero.usage).toBe(false);

    const zeroReasoning = counterDiff(undefined, {
      input: 0,
      output: 0,
      reasoning: 0,
    });
    expect(zeroReasoning.usage.reasoning).toBe(0);

    const aligned = counterDiff(
      undefined,
      { input: 50_000, output: 2000 },
      true,
    );
    expect(aligned.status).toBe("aligned");
    expect(aligned.aligned).toBe(true);
    expect(aligned.reset).toBe(false);
    expect(aligned.usage.totalTokens).toBe(0);

    const reset = counterDiff(
      { input: 200_000, output: 5000, cacheRead: 100_000, cacheWrite: 10_000 },
      { input: 10_000, output: 1000, cacheRead: 4000, cacheWrite: 0 },
    );
    expect(reset).toMatchObject({
      status: "reset",
      reset: true,
      aligned: false,
      usage: {
        input: 6000,
        output: 1000,
        cacheRead: 4000,
        cacheWrite: 0,
        totalTokens: 11_000,
      },
    });
  });

  it("refreshes scratch views safely across Wasm memory growth", () => {
    const before = counterDiff(undefined, { input: 100, output: 10 });
    expect(before.usage.totalTokens).toBe(110);

    // Force shared Wasm memory growth.
    gitStatus(`?? ${"雪".repeat(150_000)}\0`);

    const after = counterDiff(
      { input: 100, output: 10, cacheRead: 20 },
      { input: 180, output: 25, cacheRead: 50, cacheWrite: 10, reasoning: 7 },
    );
    expect(after).toMatchObject({
      status: "delta",
      reset: false,
      aligned: false,
      usage: {
        input: 40,
        output: 15,
        cacheRead: 30,
        cacheWrite: 10,
        reasoning: 7,
        totalTokens: 95,
      },
    });
  });

  it("matches row-by-row addUsage across single-group, multi-group, multi-chunk, and non-monotonic batches", () => {
    const rowCount = 5000; // crosses CHUNK_ROWS (4096) boundary
    const groupCount = 4;
    const sources = ["live", "delta", "legacy", "response"] as const;
    const reasoningValues = [null, 0, 7, 7] as const;
    const parents = ["root-thread", "", null, null, null] as const;
    const rows = Array.from({ length: rowCount }, (_, i) => {
      let status: "ok" | "error" | "aborted" = "ok";
      if (i % 11 === 0) {
        status = "error";
      } else if (i % 13 === 0) {
        status = "aborted";
      }
      return {
        input: 100 + (i % 50),
        output: 20 + (i % 15),
        cacheRead: 30 + (i % 25),
        cacheWrite: 5 + (i % 10),
        cacheWrite1h: i % 3 === 0 ? 3 : null,
        reasoning: reasoningValues[i % 4] ?? null,
        total: 155 + (i % 100),
        source: sources[i % 4] ?? "response",
        parent: parents[i % 5] ?? null,
        status,
        cacheReported: i % 2 === 0,
      };
    });
    const evaluated = rows.map((_, i) => ({
      cost: i % 7 === 0 ? 0 : 0.0125,
      providerCost: i % 9 === 0 ? 0.005 : 0,
      cacheSavings: i % 7 === 0 ? 0 : 0.002,
      priceKnown: i % 7 !== 0,
    }));

    // 1. Single-group (default targets omitted) vs addUsage
    const expectedSingle = new Float64Array(23);
    for (let i = 0; i < rowCount; i += 1) {
      const row = rows[i];
      const priced = evaluated[i];
      if (row !== undefined && priced !== undefined) {
        addUsage(expectedSingle, row, priced);
      }
    }
    const batchSingle = new Float64Array(23);
    aggregateUsageBatch(batchSingle, rows, evaluated);
    for (let w = 0; w < 23; w += 1) {
      expect(batchSingle[w]).toBeCloseTo(expectedSingle[w] ?? 0, 9);
    }

    // 2. Multi-group monotonic (each row assigned to group 0 and its mod group)
    const expectedMulti = new Float64Array(groupCount * 23);
    const monoTargets: number[] = [];
    for (let i = 0; i < rowCount; i += 1) {
      const row = rows[i];
      const priced = evaluated[i];
      if (row === undefined || priced === undefined) {
        continue;
      }
      const g = 1 + (i % (groupCount - 1));
      monoTargets.push(i, 0, i, g);
      addUsage(expectedMulti.subarray(0, 23), row, priced);
      addUsage(expectedMulti.subarray(g * 23, (g + 1) * 23), row, priced);
    }
    const batchMono = new Float64Array(groupCount * 23);
    aggregateUsageBatch(batchMono, rows, evaluated, monoTargets);
    for (let w = 0; w < expectedMulti.length; w += 1) {
      expect(batchMono[w]).toBeCloseTo(expectedMulti[w] ?? 0, 9);
    }

    // 3. Non-monotonic targets (reversed order across chunks) must yield identical totals
    const reversedTargets: number[] = [];
    for (let i = monoTargets.length - 2; i >= 0; i -= 2) {
      const rowIndex = monoTargets[i];
      const groupIndex = monoTargets[i + 1];
      if (rowIndex !== undefined && groupIndex !== undefined) {
        reversedTargets.push(rowIndex, groupIndex);
      }
    }
    const batchReversed = new Float64Array(groupCount * 23);
    aggregateUsageBatch(batchReversed, rows, evaluated, reversedTargets);
    for (let w = 0; w < expectedMulti.length; w += 1) {
      expect(batchReversed[w]).toBeCloseTo(expectedMulti[w] ?? 0, 9);
    }
  });

  it("rejects malformed layouts and out-of-range targets without mutating totals", () => {
    const row = {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: null,
      reasoning: null,
      total: 15,
      source: "live",
      parent: null,
      status: "ok",
      cacheReported: false,
    };
    const priced = {
      cost: 0.1,
      providerCost: 0,
      cacheSavings: 0,
      priceKnown: true,
    };

    expect(() => {
      aggregateUsageBatch(new Float64Array(22), [row], [priced]);
    }).toThrow(RangeError);
    expect(() => {
      aggregateUsageBatch(new Float64Array(23), [row], []);
    }).toThrow(RangeError);
    expect(() => {
      aggregateUsageBatch(new Float64Array(23), [row], [priced], [0]);
    }).toThrow(RangeError);

    const totals = new Float64Array(23);
    for (const badTargets of [
      [0, 0, 0, 1],
      [0, Number.NaN],
      [Number.NaN, 0],
      [-1, 0],
      [0.5, 0],
      [0, 0.5],
      [1, 0],
    ]) {
      expect(() => {
        aggregateUsageBatch(totals, [row], [priced], badTargets);
      }).toThrow(RangeError);
      expect(totals[0]).toBe(0);
    }

    // Multi-chunk (> 4096 rows) trailing out-of-range and NaN targets must fail closed atomically.
    const largeCount = 5000;
    const largeRows = Array.from({ length: largeCount }, () => row);
    const largePriced = Array.from({ length: largeCount }, () => priced);
    for (const badLargeTargets of [
      [0, 0, largeCount, 0],
      [0, 0, Number.NaN, 0],
      [0, 0, 4999, Number.NaN],
      [4999, 0, 0, 1],
    ]) {
      expect(() => {
        aggregateUsageBatch(totals, largeRows, largePriced, badLargeTargets);
      }).toThrow(RangeError);
      expect(totals[0]).toBe(0);
    }
  });
});
