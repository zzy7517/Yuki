import { describe, expect, it } from "vitest";
import {
  chargedBaselineUnreadable,
  emptyUsage,
  isCounterReset,
  isTokenTotals,
  parseChargedBaseline,
  stepUsageCounter,
  usageBetween,
} from "../src/usage/counters";

describe("pure usage counter rules (no Host or SQLite)", () => {
  it("creates independent zero-valued Usage snapshots", () => {
    const first = emptyUsage();
    const second = emptyUsage();
    expect(first).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    first.input = 99;
    first.cost.total = 1.5;
    expect(second.input).toBe(0);
    expect(second.cost.total).toBe(0);
  });

  it("detects counter resets strictly from input or output decreases", () => {
    expect(isCounterReset(undefined, undefined)).toBe(false);
    expect(isCounterReset(undefined, { input: 10, output: 2 })).toBe(false);
    expect(isCounterReset({ input: 10, output: 2 }, undefined)).toBe(false);
    expect(
      isCounterReset({ input: 0, output: 0 }, { input: 0, output: 0 }),
    ).toBe(false);
    expect(
      isCounterReset({ input: 10, output: 2 }, { input: 10, output: 2 }),
    ).toBe(false);
    expect(
      isCounterReset({ input: 10, output: 2 }, { input: 9, output: 3 }),
    ).toBe(true);
    expect(
      isCounterReset({ input: 10, output: 2 }, { input: 11, output: 1 }),
    ).toBe(true);
    // Cache read/write or reasoning dips while input/output keep growing are NOT resets.
    expect(
      isCounterReset(
        {
          input: 100,
          output: 20,
          cacheRead: 50,
          cacheWrite: 10,
          reasoning: 8,
        },
        {
          input: 120,
          output: 25,
          cacheRead: 10,
          cacheWrite: 0,
          reasoning: 4,
        },
      ),
    ).toBe(false);
  });

  it("distinguishes unreported totals from explicit zeros and preserves reasoning presence", () => {
    expect(usageBetween(undefined, undefined)).toBeUndefined();
    expect(usageBetween({ input: 100, output: 10 }, undefined)).toBeUndefined();

    const explicitZero = usageBetween(undefined, { input: 0, output: 0 });
    expect(explicitZero).toEqual(emptyUsage());
    expect("reasoning" in explicitZero).toBe(false);

    const zeroReasoning = usageBetween(undefined, {
      input: 0,
      output: 0,
      reasoning: 0,
    });
    expect(zeroReasoning.reasoning).toBe(0);
    expect(zeroReasoning.totalTokens).toBe(0);

    const normalizedNegZero = usageBetween(
      { input: 0, output: 0 },
      { input: -0, output: -0, cacheRead: -0, cacheWrite: -0, reasoning: -0 },
    );
    expect(Object.is(normalizedNegZero.input, 0)).toBe(true);
    expect(Object.is(normalizedNegZero.output, 0)).toBe(true);
    expect(Object.is(normalizedNegZero.cacheRead, 0)).toBe(true);
    expect(Object.is(normalizedNegZero.cacheWrite, 0)).toBe(true);
    expect(Object.is(normalizedNegZero.reasoning, 0)).toBe(true);
    expect(Object.is(normalizedNegZero.totalTokens, 0)).toBe(true);
  });

  it("splits cache tokens out of input, handles cache dips, and resets cleanly to zero baseline", () => {
    const first = usageBetween(undefined, {
      input: 100_000,
      output: 5000,
      cacheRead: 30_000,
      cacheWrite: 10_000,
      reasoning: 1200,
    });
    expect(first).toMatchObject({
      input: 60_000,
      output: 5000,
      cacheRead: 30_000,
      cacheWrite: 10_000,
      reasoning: 1200,
      totalTokens: 105_000,
    });

    const next = usageBetween(
      {
        input: 100_000,
        output: 5000,
        cacheRead: 30_000,
        cacheWrite: 10_000,
        reasoning: 1200,
      },
      {
        input: 150_000,
        output: 8000,
        cacheRead: 60_000,
        cacheWrite: 15_000,
        reasoning: 2000,
      },
    );
    expect(next).toMatchObject({
      input: 15_000,
      output: 3000,
      cacheRead: 30_000,
      cacheWrite: 5000,
      reasoning: 800,
      totalTokens: 53_000,
    });

    // Cache expiration without input/output reset must clamp cache deltas to 0 without re-billing.
    const cacheDip = usageBetween(
      { input: 150_000, output: 8000, cacheRead: 60_000, cacheWrite: 15_000 },
      { input: 170_000, output: 9000, cacheRead: 10_000, cacheWrite: 2000 },
    );
    expect(cacheDip).toMatchObject({
      input: 20_000,
      output: 1000,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 21_000,
    });

    // Counter reset treats `after` as a fresh delta from zero.
    const afterReset = usageBetween(
      { input: 170_000, output: 9000, cacheRead: 10_000, cacheWrite: 2000 },
      { input: 12_000, output: 1000, cacheRead: 4000, cacheWrite: 1000 },
    );
    expect(afterReset).toMatchObject({
      input: 7000,
      output: 1000,
      cacheRead: 4000,
      cacheWrite: 1000,
      totalTokens: 13_000,
    });
  });

  it("steps cumulative counters through unknown-baseline alignment, growth, and reset via Blood", () => {
    const aligned = stepUsageCounter(
      undefined,
      { input: 230_000, output: 15_000, cacheWrite: 10_000, reasoning: 500 },
      true,
    );
    expect(aligned).toEqual({
      reset: false,
      aligned: true,
      usage: emptyUsage(),
    });
    expect("reasoning" in aligned.usage).toBe(false);

    const grown = stepUsageCounter(
      { input: 230_000, output: 15_000, cacheWrite: 10_000, reasoning: 500 },
      { input: 260_000, output: 20_000, cacheWrite: 10_000, reasoning: 900 },
      true,
    );
    expect(grown).toMatchObject({
      reset: false,
      aligned: false,
      usage: {
        input: 30_000,
        output: 5000,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 400,
        totalTokens: 35_000,
      },
    });

    const reset = stepUsageCounter(
      { input: 260_000, output: 20_000, cacheRead: 80_000 },
      { input: 9000, output: 1000, cacheRead: 3000 },
      false,
    );
    expect(reset).toMatchObject({
      reset: true,
      aligned: false,
      usage: {
        input: 6000,
        output: 1000,
        cacheRead: 3000,
        cacheWrite: 0,
        totalTokens: 10_000,
      },
    });
  });

  it("parses valid baselines and separates empty baselines from unreadable corruption", () => {
    expect(isTokenTotals({ input: 1, output: 2 })).toBe(true);
    expect(isTokenTotals({ input: 1 })).toBe(false);
    expect(isTokenTotals(null)).toBe(false);

    // Absent / blank values mean no baseline yet (not corrupted).
    for (const empty of [null, undefined, "", "   "]) {
      expect(parseChargedBaseline(empty)).toBeNull();
      expect(chargedBaselineUnreadable(empty)).toBe(false);
    }

    // Legacy flat TokenTotals JSON upgrades cleanly to `{ root }`.
    expect(parseChargedBaseline('{"input":42,"output":7}')).toEqual({
      root: { input: 42, output: 7 },
    });
    expect(chargedBaselineUnreadable('{"input":42,"output":7}')).toBe(false);

    // Full baseline retains root, total, and valid child entries while skipping invalid ones.
    const fullRaw = JSON.stringify({
      root: { input: 100, output: 10 },
      total: { input: 140, output: 14 },
      children: {
        '["sub-1"]': { input: 40, output: 4 },
        '["bad"]': { input: "nope" },
      },
    });
    expect(parseChargedBaseline(fullRaw)).toEqual({
      root: { input: 100, output: 10 },
      total: { input: 140, output: 14 },
      children: {
        '["sub-1"]': { input: 40, output: 4 },
      },
    });
    expect(chargedBaselineUnreadable(fullRaw)).toBe(false);

    // Truncated JSON, empty objects, arrays, and non-string values are flagged unreadable.
    for (const bad of [
      '{"root":{"input":9000,"out',
      "{}",
      '{"root":{"input":1}}',
      "[]",
      123,
      {},
    ]) {
      expect(parseChargedBaseline(bad)).toBeNull();
      expect(chargedBaselineUnreadable(bad)).toBe(true);
    }
  });
});
