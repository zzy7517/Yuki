import { expect, it } from "vitest";
import {
  UsageAccumulator,
  UsageGroupBatch,
  parseRawUsageRow,
} from "../src/usage/aggregate";
import {
  computeCost,
  computeCacheSavings,
  priceAt,
} from "../src/usage/pricing";

it("keeps missing amounts distinct from zero across independently accumulated buckets", () => {
  const first = new UsageAccumulator();
  const second = new UsageAccumulator();
  const child = parseRawUsageRow({
    input: 5,
    output: 4,
    cache_read: 3,
    cache_write: 2,
    parent_thread_id: "parent",
    status: "error",
    usage_source: "live",
  });
  const absent = {
    cost: 0,
    providerCost: 0,
    cacheSavings: 0,
    priceKnown: false,
  };
  first.addBatch([child], [absent]);
  expect(first.toTaskTokenTotals()).toMatchObject({
    childRequests: 1,
    childUnpriced: 1,
    childTokens: 14,
    childCost: null,
    estimatedRequests: 1,
    cost: null,
    reasoning: null,
  });
  second.addBatch(
    [{ ...child, reasoning: 0, cacheReported: true }],
    [{ ...absent, priceKnown: true }],
  );
  expect(second.toTaskTokenTotals()).toMatchObject({
    childCost: 0,
    reasoning: 0,
    cost: 0,
    unpriced: 0,
    cacheReportedPrompt: 10,
    cacheReportedRead: 3,
  });
  expect(first.toMemberSpend().cache).toBeNull();
  first.addBatch(
    [
      {
        ...child,
        parent: null,
        reasoning: 3,
        cacheReported: true,
        status: "ok",
      },
    ],
    [{ cost: 0.5, providerCost: 0.5, priceKnown: true, cacheSavings: -0.125 }],
  );
  expect(first.toHourBucket(0, null, "p", "m")).toMatchObject({
    requests: 2,
    failed: 1,
    total: 28,
    reasoning: 3,
    cost: 0.5,
    providerCost: 0.5,
    unpriced: 1,
    unpricedTokens: 14,
    cacheReportedRequests: 1,
    cacheSavings: -0.125,
  });
  expect(first.toMemberSpend().cache).toEqual({
    coverage: "partial",
    value: 10,
  });
  expect(second.toSessionUsage().totalTokens).toBe(14);
});

it("applies tiers above the exact prompt threshold and caps one-hour writes", () => {
  const tier = {
    above: 10,
    input: 4,
    output: 5,
    cacheRead: 1,
    cacheWrite: 6,
    cacheWrite1h: 8,
  };
  const price = { ...tier, input: 1, tiers: [tier] };
  expect(priceAt(price, 10)).toBe(price);
  const tokens = {
    input: 5,
    output: 2,
    cacheRead: 9,
    cacheWrite: 2,
    cacheWrite1h: 3,
    reasoning: 2,
  };
  expect(computeCost(price, tokens)).toBe(55 / 1e6);
  expect(computeCacheSavings(price, tokens)).toBe(19 / 1e6);
});

it("matches incremental addBatch across UsageAccumulator.addBatch and UsageGroupBatch", () => {
  const rows = [
    parseRawUsageRow({
      input: 5,
      output: 4,
      cache_read: 3,
      cache_write: 2,
      parent_thread_id: "parent",
      status: "error",
      usage_source: "live",
    }),
    parseRawUsageRow({
      input: 10,
      output: 6,
      cache_read: 4,
      cache_write: 1,
      cache_write_1h: 1,
      reasoning: 0,
      cache_reported: 1,
      status: "ok",
      usage_source: "response",
    }),
    parseRawUsageRow({
      input: 20,
      output: 8,
      cache_read: 0,
      cache_write: 0,
      reasoning: 3,
      cache_reported: 1,
      status: "aborted",
      usage_source: "delta",
    }),
  ];
  const evaluated = [
    { cost: 0, providerCost: 0, cacheSavings: 0, priceKnown: false },
    { cost: 0.25, providerCost: 0.25, cacheSavings: 0.05, priceKnown: true },
    { cost: 0.5, providerCost: 0, cacheSavings: -0.02, priceKnown: true },
  ];

  const single = new UsageAccumulator();
  const groupA = new UsageAccumulator();
  const groupB = new UsageAccumulator();
  for (const [i, row] of rows.entries()) {
    const priced = evaluated[i];
    if (priced === undefined) {
      continue;
    }
    single.addBatch([row], [priced]);
    if (i < 2) {
      groupA.addBatch([row], [priced]);
    }
    if (i >= 1) {
      groupB.addBatch([row], [priced]);
    }
  }

  const batched = new UsageAccumulator();
  batched.addBatch(rows, evaluated);
  expect(batched.toTaskTokenTotals()).toEqual(single.toTaskTokenTotals());
  expect(batched.toMemberSpend()).toEqual(single.toMemberSpend());
  expect(batched.toSessionUsage()).toEqual(single.toSessionUsage());

  const groupBatch = new UsageGroupBatch();
  const idA = groupBatch.createGroup();
  const idB = groupBatch.createGroup();
  groupBatch.assign(0, idA);
  groupBatch.assign(1, idA);
  groupBatch.assign(1, idB);
  groupBatch.assign(2, idB);
  const at = groupBatch.run(rows, evaluated);
  expect(at(idA).toTaskTokenTotals()).toEqual(groupA.toTaskTokenTotals());
  expect(at(idB).toTaskTokenTotals()).toEqual(groupB.toTaskTokenTotals());

  const invalidBatch = new UsageGroupBatch();
  const invalidGroup = invalidBatch.createGroup();
  invalidBatch.assign(0, invalidGroup);
  expect(() => invalidBatch.run([], [])).toThrow(RangeError);
});
