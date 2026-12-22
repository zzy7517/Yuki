import type { UsageHourBucket } from "@yuki/client-contracts";
import { describe, expect, test } from "nsh/test";
import {
  buildUsageDashboard,
  compactTokens,
  formatCompactCost,
  formatCompactUsd,
  formatConversationUsageLine,
  formatCost,
  formatDelta,
  formatDuration,
  formatHitRate,
  formatHitRateValue,
  formatUsd,
  localDayKey,
  modelFilterKey,
  tokens,
} from "../src/usage";

function hourBucket(
  overrides: Partial<UsageHourBucket> & { hour: number },
): UsageHourBucket {
  return {
    agentId: "agent-1",
    provider: "claude",
    model: "claude-opus-5",
    requests: 1,
    failed: 0,
    input: 1_000,
    output: 500,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    reasoning: 0,
    total: 1_500,
    cacheReportedRequests: 1,
    cacheReportedPrompt: 1_000,
    cacheReportedRead: 0,
    cost: 0.0175,
    providerCost: 0,
    unpriced: 0,
    unpricedTokens: 0,
    cacheSavings: 0,
    ...overrides,
  };
}

function expectClose(actual: number | null | undefined, expected: number) {
  expect(typeof actual === "number").toBe(true);
  expect(Math.abs((actual as number) - expected) < 1e-9).toBe(true);
}

describe("usage formatting and additive contract", () => {
  test("formatUsd formats <$0.01, 4 significant digits, partial +, and dash for unpriced", () => {
    expect(formatUsd(null)).toBe("—");
    expect(formatUsd(undefined)).toBe("—");
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.0001)).toBe("<$0.01");
    expect(formatUsd(0.0099)).toBe("<$0.01");
    expect(formatUsd(0.004, { partial: true })).toBe("<$0.01+");
    expect(formatUsd(0.12346)).toBe("$0.1235");
    expect(formatUsd(1.2346)).toBe("$1.235");
    expect(formatUsd(1.2346, { partial: true })).toBe("$1.235+");
    expect(formatUsd(12.346)).toBe("$12.35");
    expect(formatCost(10.88756, 0)).toBe("$10.89");
    expect(formatCost(12.346, 2)).toBe("$12.35+");
    expect(formatCost(null, 2)).toBe("—");
  });

  test("compactTokens and formatCompactUsd format K/M/B counts and tiny decimals to first non-zero digit", () => {
    expect(compactTokens(null)).toBe("—");
    expect(compactTokens(undefined)).toBe("—");
    expect(compactTokens(0)).toBe("0");
    expect(compactTokens(512)).toBe("512");
    expect(compactTokens(999)).toBe("999");
    expect(compactTokens(1_000)).toBe("1.0K");
    expect(compactTokens(12_345)).toBe("12.3K");
    expect(compactTokens(999_949)).toBe("999.9K");
    expect(compactTokens(999_950)).toBe("1.0M");
    expect(compactTokens(2_431_906)).toBe("2.4M");
    expect(compactTokens(1_500_000_000)).toBe("1.5B");

    expect(formatCompactUsd(null)).toBe("—");
    expect(formatCompactUsd(undefined)).toBe("—");
    expect(formatCompactUsd(0)).toBe("$0.00");
    expect(formatCompactUsd(0.0007)).toBe("$0.0007");
    expect(formatCompactUsd(0.00074)).toBe("$0.0007");
    expect(formatCompactUsd(0.00076)).toBe("$0.0008");
    expect(formatCompactUsd(0.003)).toBe("$0.003");
    expect(formatCompactUsd(0.0096)).toBe("$0.01");
    expect(formatCompactUsd(0.0007, { partial: true })).toBe("$0.0007+");
    expect(formatCompactCost(0.003, 0)).toBe("$0.003");
    expect(formatCompactCost(0.003, 1)).toBe("$0.003+");
    expect(formatCompactCost(1.285, 0)).toBe("$1.285");
  });

  test("formatHitRate excludes unreported rows and never lies at 0% / 100% boundaries", () => {
    expect(formatHitRate(0, 0)).toBe("—");
    expect(formatHitRate(500, null)).toBe("—");
    expect(formatHitRateValue(null)).toBe("—");
    expect(formatHitRateValue(0)).toBe("0%");
    expect(formatHitRateValue(1)).toBe("100%");
    expect(formatHitRateValue(0.999)).toBe("99.9%");
    expect(formatHitRateValue(0.99999)).toBe("99.99%");
    expect(formatHitRateValue(0.001)).toBe("0.1%");
    expect(formatHitRateValue(0.00001)).toBe("0.01%");
    expect(formatHitRate(9_000, 10_000)).toBe("90%");
  });

  test("formatDelta, formatDuration, tokens, and conversation usage line obey strict null vs 0", () => {
    expect(tokens(null)).toBe("—");
    expect(tokens(0)).toBe("0");
    expect(tokens(12_345)).toBe("12.3k");
    expect(tokens(2_431_906)).toBe("2.4M");

    expect(formatDelta(null)).toBe("—");
    expect(formatDelta(0.124)).toBe("+12%");
    expect(formatDelta(-0.084)).toBe("-8%");
    expect(formatDelta(0)).toBe("0%");

    expect(formatDuration(undefined)).toBe("—");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(185_000)).toBe("3m 05s");
    expect(formatDuration(7_200_000)).toBe("2h 00m");
    expect(formatDuration(93_600_000)).toBe("1d 02h 00m");

    const line = formatConversationUsageLine(
      {
        total: 25_000,
        cost: 0.1234,
        unpriced: 1,
        cacheReportedPrompt: 20_000,
        cacheReportedRead: 16_000,
      },
      {
        tok: (count) => `${count} tok`,
        unpriced: (count) => `${count} unpriced`,
        cacheHit: (rate) => `${rate} cache`,
      },
    );
    expect(line).toBe("25.0k tok · $0.1234+ · 80% cache");
  });

  test("localDayKey buckets UTC hours into viewer local timezone (UTC+8 midnight boundary)", () => {
    // 2026-12-13 17:00 UTC is 2026-12-14 01:00 in UTC+8 (tzOffsetMinutes = -480)
    const instant = Date.UTC(2026, 11, 13, 17, 0, 0);
    expect(localDayKey(instant, 0)).toBe("2026-12-13");
    expect(localDayKey(instant, -480)).toBe("2026-12-14");
    expect(localDayKey(instant, 300)).toBe("2026-12-13");
  });

  test("buildUsageDashboard links range, local timezone, includeCacheReads, period delta (excluding today), day drilldown, and dimension filters", () => {
    // Viewer in UTC+8 at 2026-12-14 10:00 local = 2026-12-14 02:00 UTC
    const tz = -480;
    const now = Date.UTC(2026, 11, 14, 2, 0, 0);
    const localDayStartUtc = (
      y: number,
      m0: number,
      d: number,
      hLocal: number,
    ) => Date.UTC(y, m0, d, hLocal - 8, 0, 0);

    const hourly: UsageHourBucket[] = [
      // Today 01:00 UTC+8 (= Dec 13 17:00 UTC!) — MUST land on 2026-12-14 local, NOT Dec 13!
      hourBucket({
        hour: localDayStartUtc(2026, 11, 14, 1),
        agentId: "a1",
        provider: "claude",
        model: "claude-opus-5",
        input: 2_000,
        output: 1_000,
        cacheRead: 7_000,
        total: 10_000,
        cacheReportedPrompt: 9_000,
        cacheReportedRead: 7_000,
        cost: 0.05,
        cacheSavings: 0.03,
      }),
      // Dec 12 (completed day in 7d window): 20k tokens, $0.20, plus 1 unpriced request on a2
      hourBucket({
        hour: localDayStartUtc(2026, 11, 12, 14),
        agentId: "a1",
        provider: "claude",
        model: "claude-opus-5",
        input: 15_000,
        output: 5_000,
        total: 20_000,
        cacheReportedPrompt: 15_000,
        cacheReportedRead: 0,
        cost: 0.2,
      }),
      hourBucket({
        hour: localDayStartUtc(2026, 11, 12, 15),
        agentId: "a2",
        provider: "custom",
        model: "my-local-model",
        input: 4_000,
        output: 1_000,
        total: 5_000,
        cacheReportedRequests: 0,
        cacheReportedPrompt: 0,
        cacheReportedRead: 0,
        cost: 0,
        unpriced: 1,
        unpricedTokens: 5_000,
      }),
      // Prior 6-day comparison window (Dec 4): 10k tokens, $0.10
      hourBucket({
        hour: localDayStartUtc(2026, 11, 4, 10),
        agentId: "a1",
        provider: "claude",
        model: "claude-opus-5",
        input: 8_000,
        output: 2_000,
        total: 10_000,
        cacheReportedPrompt: 8_000,
        cacheReportedRead: 0,
        cost: 0.1,
      }),
    ];

    // 1. Today range in UTC+8 sees the 01:00 local bucket and has NO period delta (in-progress today excluded).
    const todayDash = buildUsageDashboard({
      hourly,
      range: "today",
      metric: "tokens",
      includeCacheReads: true,
      selectedDay: null,
      filter: {},
      since: localDayStartUtc(2026, 11, 1, 0),
      now,
      tzOffsetMinutes: tz,
    });
    expect(todayDash.today).toBe("2026-12-14");
    expect(todayDash.summary.displayTokens).toBe(10_000);
    expect(todayDash.comparison.tokenChange).toBeNull();
    expect(todayDash.agents).toHaveLength(1);
    expect(todayDash.agents[0]!.agentId).toBe("a1");

    // 2. Toggle includeCacheReads = false drops the 7,000 cache reads from displayTokens!
    const noCacheDash = buildUsageDashboard({
      hourly,
      range: "today",
      metric: "tokens",
      includeCacheReads: false,
      selectedDay: null,
      filter: {},
      since: localDayStartUtc(2026, 11, 1, 0),
      now,
      tzOffsetMinutes: tz,
    });
    expect(noCacheDash.summary.displayTokens).toBe(3_000);
    expect(noCacheDash.summary.allTokens).toBe(10_000);

    // 3. 7d range links all breakdowns, computes partialCost ($X+), excludes cache_reported=0 from hitRate,
    // and compares completed 6 days (Dec 8..13 = 25k) vs prior 6 days (Dec 2..7 = 10k) -> +150%!
    const weekDash = buildUsageDashboard({
      hourly,
      range: "7d",
      metric: "tokens",
      includeCacheReads: true,
      selectedDay: null,
      filter: {},
      since: localDayStartUtc(2026, 11, 1, 0),
      now,
      tzOffsetMinutes: tz,
    });
    expect(weekDash.summary.displayTokens).toBe(35_000);
    expectClose(weekDash.summary.cost, 0.25);
    expect(weekDash.summary.partialCost).toBe(true);
    expect(weekDash.summary.unpriced).toBe(1);
    // Hit rate excludes a2's cache_reported=0 row: 7000 / (9000 + 15000) = 7/24
    expectClose(weekDash.summary.hitRate, 7_000 / 24_000);
    expect(weekDash.comparison.comparedDays).toBe(6);
    expectClose(weekDash.comparison.tokenChange, 25_000 / 10_000 - 1);
    expectClose(weekDash.comparison.costChange, 0.2 / 0.1 - 1);
    expect(weekDash.unpricedModels).toHaveLength(1);
    expect(weekDash.unpricedModels[0]!.model).toBe("my-local-model");

    // 4. Clicking 2026-12-12 drills down summary + agents + models + providers to that single day.
    const dayDash = buildUsageDashboard({
      hourly,
      range: "7d",
      metric: "tokens",
      includeCacheReads: true,
      selectedDay: "2026-12-12",
      filter: {},
      since: localDayStartUtc(2026, 11, 1, 0),
      now,
      tzOffsetMinutes: tz,
    });
    expect(dayDash.activeDay).toBe("2026-12-12");
    expect(dayDash.summary.displayTokens).toBe(25_000);
    expect(dayDash.agents).toHaveLength(2);

    // 5. Filtering by model links summary & agents & providers.
    const filteredDash = buildUsageDashboard({
      hourly,
      range: "7d",
      metric: "tokens",
      includeCacheReads: true,
      selectedDay: null,
      filter: { modelKey: modelFilterKey("custom", "my-local-model") },
      since: localDayStartUtc(2026, 11, 1, 0),
      now,
      tzOffsetMinutes: tz,
    });
    expect(filteredDash.summary.displayTokens).toBe(5_000);
    expect(filteredDash.summary.cost).toBeNull();
    expect(filteredDash.agents).toHaveLength(1);
    expect(filteredDash.agents[0]!.agentId).toBe("a2");
  });
});
