import { describe, expect, it } from "vitest";
import { counterDiff, counterReset, gitStatus } from "../src/runtime.mjs";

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
});
