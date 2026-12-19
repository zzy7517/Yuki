/*
 * The rules a subscription reading is held to, at the contract: what a leftover or a pair of counts
 * turns into, that a real 0 is not an unknown, and that a reading says how old it is.
 */
import { describe, expect, it } from "vitest";
import {
  isSubscriptionSource,
  isSubscriptionUnavailable,
  SUBSCRIPTION_STANDS_MS,
  subscriptionIsStale,
  usedRatioFromCounts,
  usedRatioFromPercent,
  usedRatioFromRemaining,
  type SubscriptionReading,
} from "../src/subscription-usage";

describe("a reading's used ratio", () => {
  it("reads a percentage as consumed, reaching 1 only at 100", () => {
    expect(usedRatioFromPercent(0)).toBe(0);
    expect(usedRatioFromPercent(17)).toBeCloseTo(0.17, 6);
    expect(usedRatioFromPercent(100)).toBe(1);
    // Anything past the allowance is used up, never more than used up.
    expect(usedRatioFromPercent(140)).toBe(1);
    expect(usedRatioFromPercent(undefined)).toBeUndefined();
    expect(usedRatioFromPercent(Number.NaN)).toBeUndefined();
    expect(usedRatioFromPercent(-1)).toBeUndefined();
  });

  it("reads a leftover as what it leaves, and a bucket with anything left never reads used up", () => {
    // Antigravity reports what is left; a leftover of 1 is a window nobody spent anything in.
    expect(usedRatioFromRemaining(1)).toBe(0);
    expect(usedRatioFromRemaining(0.58)).toBeCloseTo(0.42, 6);
    expect(usedRatioFromRemaining(0.001)).toBeLessThan(1);
    expect(usedRatioFromRemaining(0)).toBe(1);
    // A leftover that is absent or out of range is unknown, not 0.
    expect(usedRatioFromRemaining(undefined)).toBeUndefined();
    expect(usedRatioFromRemaining(-0.1)).toBeUndefined();
    expect(usedRatioFromRemaining(1.5)).toBeUndefined();
  });

  it("reads counts as a share, and refuses a limit of 0 instead of calling it used up", () => {
    expect(usedRatioFromCounts(0, 2000)).toBe(0);
    expect(usedRatioFromCounts(500, 2000)).toBeCloseTo(0.25, 6);
    expect(usedRatioFromCounts(3000, 2000)).toBe(1);
    expect(usedRatioFromCounts(1, 0)).toBeUndefined();
    expect(usedRatioFromCounts(undefined, 100)).toBeUndefined();
    expect(usedRatioFromCounts(-1, 100)).toBeUndefined();
  });
});

describe("a reading's age", () => {
  const now = Date.parse("2026-11-20T10:00:00.000Z");
  const reading = (
    over: Partial<SubscriptionReading>,
  ): SubscriptionReading => ({
    source: "codex",
    status: "ok",
    pools: [],
    rateLimited: false,
    ...over,
  });

  it("stands for its time, and is stale past it", () => {
    expect(subscriptionIsStale(reading({ sampledAt: now }), now)).toBe(false);
    expect(
      subscriptionIsStale(
        reading({ sampledAt: now - SUBSCRIPTION_STANDS_MS - 1 }),
        now,
      ),
    ).toBe(true);
    // A failed ask that kept an older reading is as old as that reading says.
    expect(
      subscriptionIsStale(
        reading({
          status: "error",
          reason: "rate_limited",
          sampledAt: now - SUBSCRIPTION_STANDS_MS - 1,
          readAt: now,
        }),
        now,
      ),
    ).toBe(true);
  });

  it("is absent, not stale, when nothing was ever asked", () => {
    expect(subscriptionIsStale(reading({ status: "idle" }), now)).toBe(false);
  });
});

describe("the words a reading uses", () => {
  it("names the five sources and nothing else", () => {
    expect(isSubscriptionSource("antigravity")).toBe(true);
    expect(isSubscriptionSource("cursor")).toBe(true);
    expect(isSubscriptionSource("codex")).toBe(true);
    expect(isSubscriptionSource("claude")).toBe(true);
    expect(isSubscriptionSource("vibe")).toBe(true);
    expect(isSubscriptionSource("gemini")).toBe(false);
    expect(isSubscriptionSource(undefined)).toBe(false);
  });

  it("tells 'nothing to read here' apart from 'the ask failed'", () => {
    expect(isSubscriptionUnavailable("not_installed")).toBe(true);
    expect(isSubscriptionUnavailable("no_subscription")).toBe(true);
    expect(isSubscriptionUnavailable("rate_limited")).toBe(false);
    expect(isSubscriptionUnavailable("machine_offline")).toBe(false);
  });
});
