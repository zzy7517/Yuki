/**
 * Zero-UI pure view model for token & cost analytics.
 *
 * Handles:
 * - TaskTokenTotals merging (preserving `cost`, `unpriced`, `providerCost`, cache hit counters,
 *   and `cacheSavings` across multi-round tasks).
 * - Local-timezone day bucketing from UTC `UsageHourBucket` streams.
 * - Linked range (`today` / `7d` / `14d` / `30d`), day drilldown, metric (`tokens` / `cost`),
 *   "include cache reads" toggle, and cross-dimension filtering (agent / model / provider).
 * - Same-basis period-over-period comparisons (excluding in-progress today, following Raft).
 * - Graceful fallback for older hosts that only send legacy `days`/`agents`/`models`/`providers`.
 */
import type {
  AgentUsage,
  DayUsage,
  ModelUsage,
  ProviderUsage,
  TaskTokenTotals,
  UsageHourBucket,
  UsageTotals,
} from "@eta/client-contracts";
import { hitRateValue } from "./format";

export const USAGE_RANGES = ["today", "7d", "14d", "30d"] as const;
export type UsageRangeKey = (typeof USAGE_RANGES)[number];

export const USAGE_METRICS = ["tokens", "cost"] as const;
export type UsageMetricKey = (typeof USAGE_METRICS)[number];

const RANGE_DAY_COUNT: Readonly<Record<UsageRangeKey, number>> = {
  today: 1,
  "7d": 7,
  "14d": 14,
  "30d": 30,
};

/**
 * Merge two `TaskTokenTotals` preserving strict `null` vs `0` semantics for `cost` and `reasoning`
 * and keeping `unpriced`, `providerCost`, `cacheWrite1h`, cache hit counters, and `cacheSavings`.
 */
export function addTaskTokenTotals(
  a: TaskTokenTotals | null,
  b: TaskTokenTotals | null,
): TaskTokenTotals | null {
  if (!b) {
    return a;
  }
  if (!a) {
    return { ...b };
  }
  const reasoning =
    a.reasoning === null && b.reasoning === null
      ? null
      : (a.reasoning ?? 0) + (b.reasoning ?? 0);
  const aHasCost = a.cost !== undefined && a.cost !== null;
  const bHasCost = b.cost !== undefined && b.cost !== null;
  const cost = aHasCost || bHasCost ? (a.cost ?? 0) + (b.cost ?? 0) : null;
  const unpriced = (a.unpriced ?? 0) + (b.unpriced ?? 0);
  const unpricedTokens = (a.unpricedTokens ?? 0) + (b.unpricedTokens ?? 0);
  const cacheWrite1h = (a.cacheWrite1h ?? 0) + (b.cacheWrite1h ?? 0);
  const providerCost = (a.providerCost ?? 0) + (b.providerCost ?? 0);
  const cacheReportedPrompt =
    (a.cacheReportedPrompt ?? 0) + (b.cacheReportedPrompt ?? 0);
  const cacheReportedRead =
    (a.cacheReportedRead ?? 0) + (b.cacheReportedRead ?? 0);
  const cacheSavings = (a.cacheSavings ?? 0) + (b.cacheSavings ?? 0);
  return {
    requests: (a.requests ?? 0) + (b.requests ?? 0),
    estimatedRequests: (a.estimatedRequests ?? 0) + (b.estimatedRequests ?? 0),
    childTokens: (a.childTokens ?? 0) + (b.childTokens ?? 0),
    childRequests: (a.childRequests ?? 0) + (b.childRequests ?? 0),
    childUnpriced: (a.childUnpriced ?? 0) + (b.childUnpriced ?? 0),
    childCost:
      a.childCost == null && b.childCost == null
        ? null
        : (a.childCost ?? 0) + (b.childCost ?? 0),
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    ...(cacheWrite1h > 0 ? { cacheWrite1h } : {}),
    reasoning,
    total: a.total + b.total,
    cost,
    ...(providerCost > 0 ? { providerCost } : {}),
    unpriced,
    ...(unpricedTokens > 0 ? { unpricedTokens } : {}),
    ...(cacheReportedPrompt > 0 ? { cacheReportedPrompt } : {}),
    ...(cacheReportedRead > 0 ? { cacheReportedRead } : {}),
    ...(cacheSavings !== 0 ? { cacheSavings } : {}),
  };
}

/**
 * Convert an epoch-ms instant to `YYYY-MM-DD` in the viewer's local timezone.
 * `tzOffsetMinutes` follows `Date.prototype.getTimezoneOffset()` sign convention (`-480` for UTC+8).
 */
export function localDayKey(epochMs: number, tzOffsetMinutes?: number): string {
  const offset = tzOffsetMinutes ?? new Date(epochMs).getTimezoneOffset();
  const shifted = new Date(epochMs - offset * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Calendar arithmetic on `YYYY-MM-DD` keys without DST drift. */
export function addLocalDays(day: string, delta: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

/** Compact `MM-DD` axis label for a `YYYY-MM-DD` day key. */
export function shortDayLabel(day: string): string {
  return day.length >= 10 ? day.slice(5, 10) : day;
}

/** Relative change `(current / base) - 1`; null when base is missing or <= 0. */
export function relativeChange(
  current: number | null,
  base: number | null,
): number | null {
  if (
    current === null ||
    base === null ||
    !Number.isFinite(current) ||
    !Number.isFinite(base) ||
    base <= 0
  ) {
    return null;
  }
  return current / base - 1;
}

export interface UsageFilter {
  /** `undefined` = all agents; `null` = rows with no agent; `string` = one agent id. */
  agentId?: string | null | undefined;
  /** Key `${provider}\u0000${model}` for filtering to one model. */
  modelKey?: string | undefined;
  /** Provider/runtime id for filtering to one provider. */
  provider?: string | undefined;
}

export function modelFilterKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

export interface UsageLegacyFallback {
  readonly days: readonly DayUsage[];
  readonly agents: readonly AgentUsage[];
  readonly models: readonly ModelUsage[];
  readonly providers: readonly ProviderUsage[];
}

export interface UsageDashboardInput {
  readonly hourly: readonly UsageHourBucket[] | undefined;
  readonly legacy?: UsageLegacyFallback | undefined;
  readonly range: UsageRangeKey;
  readonly metric: UsageMetricKey;
  readonly includeCacheReads: boolean;
  readonly selectedDay: string | null;
  readonly filter: UsageFilter;
  readonly since: number | null | undefined;
  readonly now: number;
  /** Viewer timezone offset in minutes (same sign as `Date.getTimezoneOffset()`; `-480` = UTC+8). */
  readonly tzOffsetMinutes?: number | undefined;
}

export interface UsageSummaryMetrics {
  readonly requests: number;
  readonly failed: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h: number;
  readonly reasoning: number;
  /** Displayed token total (excludes `cacheRead` when `includeCacheReads` is false). */
  readonly displayTokens: number;
  /** All tokens including cache reads. */
  readonly allTokens: number;
  /** Priced USD cost; null when no request in scope had a known price. */
  readonly cost: number | null;
  /** Portion of `cost` from authoritative provider-reported cost. */
  readonly providerCost: number;
  /** Portion of `cost` computed from catalog/custom pricing. */
  readonly catalogCost: number;
  readonly unpriced: number;
  readonly unpricedTokens: number;
  /** True when `cost` is non-null AND `unpriced > 0` (render `$X.XX+`). */
  readonly partialCost: boolean;
  /** Non-lying cache hit rate over `cache_reported = 1` rows; null when unreported. */
  readonly hitRate: number | null;
  readonly cacheReportedPrompt: number;
  readonly cacheReportedRead: number;
  /** Net USD saved by prompt caching across priced cache-reading rows; null when unknown/none. */
  readonly cacheSavings: number | null;
  /** True when the active period/day has no data (e.g. before tracking began). */
  readonly noData: boolean;
}

export interface UsageComparison {
  /** Period-over-period change in `displayTokens`, excluding in-progress today. */
  readonly tokenChange: number | null;
  /** Period-over-period change in priced `cost`, excluding in-progress today. */
  readonly costChange: number | null;
  /** Number of completed days compared in each half, or 1 for a clicked past day. */
  readonly comparedDays: number;
  /** When comparing a clicked past day, the comparison day (`YYYY-MM-DD`, 7 days prior). */
  readonly baseDay: string | null;
}

export interface UsageDayPoint extends UsageSummaryMetrics {
  readonly day: string;
  readonly isToday: boolean;
  readonly selected: boolean;
}

export interface UsageAgentRow extends UsageSummaryMetrics {
  readonly agentId: string | null;
}

export interface UsageModelRow extends UsageSummaryMetrics {
  readonly key: string;
  readonly provider: string;
  readonly model: string;
}

export interface UsageProviderRow extends UsageSummaryMetrics {
  readonly provider: string;
}

export interface UnpricedModelRow {
  readonly key: string;
  readonly provider: string;
  readonly model: string;
  readonly unpriced: number;
  readonly requests: number;
  readonly tokens: number;
}

export interface UsageDashboard {
  readonly today: string;
  readonly sinceDay: string | null;
  readonly usingHourly: boolean;
  readonly hasAnyData: boolean;
  readonly rangeDays: readonly string[];
  readonly activeDay: string | null;
  readonly summary: UsageSummaryMetrics;
  readonly comparison: UsageComparison;
  readonly dailySeries: readonly UsageDayPoint[];
  readonly agents: readonly UsageAgentRow[];
  readonly models: readonly UsageModelRow[];
  readonly providers: readonly UsageProviderRow[];
  /** Unpriced models in the active scope (for inline warning). */
  readonly unpricedModels: readonly UnpricedModelRow[];
  /** All unpriced models across all loaded buckets (so the user can price any of them). */
  readonly allUnpricedModels: readonly UnpricedModelRow[];
}

interface BucketAcc {
  requests: number;
  failed: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  reasoning: number;
  total: number;
  cost: number;
  providerCost: number;
  pricedRequests: number;
  unpriced: number;
  unpricedTokens: number;
  cacheReportedRequests: number;
  cacheReportedPrompt: number;
  cacheReportedRead: number;
  cacheSavings: number;
}

function emptyAcc(): BucketAcc {
  return {
    requests: 0,
    failed: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    reasoning: 0,
    total: 0,
    cost: 0,
    providerCost: 0,
    pricedRequests: 0,
    unpriced: 0,
    unpricedTokens: 0,
    cacheReportedRequests: 0,
    cacheReportedPrompt: 0,
    cacheReportedRead: 0,
    cacheSavings: 0,
  };
}

function addBucket(acc: BucketAcc, b: UsageHourBucket): void {
  acc.requests += b.requests;
  acc.failed += b.failed;
  acc.input += b.input;
  acc.output += b.output;
  acc.cacheRead += b.cacheRead;
  acc.cacheWrite += b.cacheWrite;
  acc.cacheWrite1h += b.cacheWrite1h;
  acc.reasoning += b.reasoning;
  acc.total += b.total;
  acc.cost += b.cost;
  acc.providerCost += b.providerCost;
  acc.pricedRequests += Math.max(0, b.requests - b.unpriced);
  acc.unpriced += b.unpriced;
  acc.unpricedTokens += b.unpricedTokens;
  acc.cacheReportedRequests += b.cacheReportedRequests;
  acc.cacheReportedPrompt += b.cacheReportedPrompt;
  acc.cacheReportedRead += b.cacheReportedRead;
  acc.cacheSavings += b.cacheSavings;
}

function addLegacyTotals(acc: BucketAcc, t: UsageTotals): void {
  const unpriced = t.unpriced ?? 0;
  acc.requests += t.requests;
  acc.failed += t.failed;
  acc.input += t.input;
  acc.output += t.output;
  acc.cacheRead += t.cacheRead;
  acc.cacheWrite += t.cacheWrite;
  acc.cacheWrite1h += t.cacheWrite1h ?? 0;
  acc.reasoning += t.reasoning;
  acc.total += t.total;
  acc.cost += t.cost;
  acc.providerCost += t.providerCost ?? 0;
  acc.pricedRequests += Math.max(0, t.requests - unpriced);
  acc.unpriced += unpriced;
  acc.unpricedTokens += t.unpricedTokens ?? 0;
  acc.cacheReportedRequests += t.cacheReportedRequests ?? 0;
  acc.cacheReportedPrompt += t.cacheReportedPrompt ?? 0;
  acc.cacheReportedRead += t.cacheReportedRead ?? 0;
  acc.cacheSavings += t.cacheSavings ?? 0;
}

function finalizeMetrics(
  acc: BucketAcc,
  includeCacheReads: boolean,
  noData = false,
): UsageSummaryMetrics {
  const displayTokens =
    acc.input +
    acc.output +
    acc.cacheWrite +
    (includeCacheReads ? acc.cacheRead : 0);
  const allTokens =
    acc.total || acc.input + acc.output + acc.cacheRead + acc.cacheWrite;
  const hasPriced = acc.pricedRequests > 0;
  const cost = hasPriced ? acc.cost : null;
  const providerCost = hasPriced ? Math.min(acc.providerCost, acc.cost) : 0;
  const catalogCost = hasPriced ? Math.max(0, acc.cost - providerCost) : 0;
  const hitRate = hitRateValue(acc.cacheReportedRead, acc.cacheReportedPrompt);
  const cacheSavings =
    hasPriced &&
    (acc.cacheRead > 0 || acc.cacheWrite > 0) &&
    acc.cacheSavings !== 0
      ? Math.max(0, acc.cacheSavings)
      : null;
  return {
    requests: acc.requests,
    failed: acc.failed,
    input: acc.input,
    output: acc.output,
    cacheRead: acc.cacheRead,
    cacheWrite: acc.cacheWrite,
    cacheWrite1h: acc.cacheWrite1h,
    reasoning: acc.reasoning,
    displayTokens,
    allTokens,
    cost,
    providerCost,
    catalogCost,
    unpriced: acc.unpriced,
    unpricedTokens: acc.unpricedTokens,
    partialCost: cost !== null && acc.unpriced > 0,
    hitRate,
    cacheReportedPrompt: acc.cacheReportedPrompt,
    cacheReportedRead: acc.cacheReportedRead,
    cacheSavings,
    noData,
  };
}

function matchesFilter(
  bucket: Pick<UsageHourBucket, "agentId" | "provider" | "model">,
  filter: UsageFilter,
  skip?: "agent" | "model" | "provider",
): boolean {
  if (
    skip !== "agent" &&
    filter.agentId !== undefined &&
    bucket.agentId !== filter.agentId
  ) {
    return false;
  }
  if (
    skip !== "model" &&
    filter.modelKey !== undefined &&
    modelFilterKey(bucket.provider, bucket.model) !== filter.modelKey
  ) {
    return false;
  }
  if (
    skip !== "provider" &&
    filter.provider !== undefined &&
    bucket.provider !== filter.provider
  ) {
    return false;
  }
  return true;
}

function sortByMetric<T extends UsageSummaryMetrics>(
  items: T[],
  metric: UsageMetricKey,
): T[] {
  return items.sort((a, b) => {
    if (metric === "cost") {
      const ca = a.cost ?? -1;
      const cb = b.cost ?? -1;
      if (cb !== ca) {
        return cb - ca;
      }
    }
    return b.displayTokens - a.displayTokens;
  });
}

function collectUnpriced(
  buckets: readonly UsageHourBucket[],
): UnpricedModelRow[] {
  const map = new Map<string, UnpricedModelRow>();
  for (const b of buckets) {
    if (b.unpriced <= 0) {
      continue;
    }
    const key = modelFilterKey(b.provider, b.model);
    const prev = map.get(key);
    if (prev === undefined) {
      map.set(key, {
        key,
        provider: b.provider,
        model: b.model,
        unpriced: b.unpriced,
        requests: b.requests,
        tokens: b.unpricedTokens || b.total,
      });
    } else {
      map.set(key, {
        ...prev,
        unpriced: prev.unpriced + b.unpriced,
        requests: prev.requests + b.requests,
        tokens: prev.tokens + (b.unpricedTokens || b.total),
      });
    }
  }
  return [...map.values()].sort((a, b) => b.tokens - a.tokens);
}

/**
 * Build the complete Settings › Usage dashboard view model from UTC hourly buckets (or legacy
 * host sections when connected to an older host).
 */
export function buildUsageDashboard(
  input: UsageDashboardInput,
): UsageDashboard {
  const tz = input.tzOffsetMinutes;
  const today = localDayKey(input.now, tz);
  const span = RANGE_DAY_COUNT[input.range];
  const rangeDays = Array.from({ length: span }, (_, idx) =>
    addLocalDays(today, idx - span + 1),
  );
  const rangeDaySet = new Set(rangeDays);
  const activeDay =
    input.selectedDay !== null && rangeDaySet.has(input.selectedDay)
      ? input.selectedDay
      : null;

  // Older host fallback when `hourly` section is absent.
  if (input.hourly === undefined && input.legacy !== undefined) {
    return buildLegacyDashboard(input, today, rangeDays, activeDay);
  }

  const hourly = input.hourly ?? [];
  const hasAnyData = hourly.length > 0;
  const earliestBucketHour =
    hourly.length > 0
      ? hourly.reduce((min, b) => Math.min(min, b.hour), hourly[0]!.hour)
      : null;
  const sinceMs = input.since ?? earliestBucketHour;
  const sinceDay =
    sinceMs !== null && sinceMs !== undefined ? localDayKey(sinceMs, tz) : null;

  // Annotate each hourly bucket with its viewer-local YYYY-MM-DD day key once.
  const tagged = hourly.map((b) => ({
    bucket: b,
    day: localDayKey(b.hour, tz),
  }));

  // Filtered buckets across all loaded days (for daily trend + period comparison).
  const byDay = new Map<string, BucketAcc>();
  for (const { bucket, day } of tagged) {
    if (!matchesFilter(bucket, input.filter)) {
      continue;
    }
    let acc = byDay.get(day);
    if (acc === undefined) {
      acc = emptyAcc();
      byDay.set(day, acc);
    }
    addBucket(acc, bucket);
  }

  const dailySeries: UsageDayPoint[] = rangeDays.map((day) => {
    const acc = byDay.get(day) ?? emptyAcc();
    const noData = sinceDay === null || (day < sinceDay && acc.requests === 0);
    return {
      day,
      isToday: day === today,
      selected: day === activeDay,
      ...finalizeMetrics(acc, input.includeCacheReads, noData),
    };
  });

  // Active scope days: clicked day or full active range.
  const activeDaySet = activeDay !== null ? new Set([activeDay]) : rangeDaySet;

  // Summary metrics for active scope.
  const summaryAcc = emptyAcc();
  const activeBuckets: UsageHourBucket[] = [];
  for (const { bucket, day } of tagged) {
    if (!activeDaySet.has(day)) {
      continue;
    }
    if (!matchesFilter(bucket, input.filter)) {
      continue;
    }
    addBucket(summaryAcc, bucket);
    activeBuckets.push(bucket);
  }
  const summaryNoData =
    sinceDay === null ||
    (activeDay !== null && activeDay < sinceDay && summaryAcc.requests === 0) ||
    (!hasAnyData && summaryAcc.requests === 0);
  const summary = finalizeMetrics(
    summaryAcc,
    input.includeCacheReads,
    summaryNoData,
  );

  // Same-basis period-over-period comparison (excluding in-progress today).
  const comparison = computeComparison(
    byDay,
    rangeDays,
    today,
    activeDay,
    sinceDay,
    input.includeCacheReads,
  );

  // Linked breakdown tables (cross-filtered: each table respects active range/day + other filters).
  const agentMap = new Map<
    string,
    { agentId: string | null; acc: BucketAcc }
  >();
  const modelMap = new Map<
    string,
    { key: string; provider: string; model: string; acc: BucketAcc }
  >();
  const providerMap = new Map<string, BucketAcc>();

  for (const { bucket, day } of tagged) {
    if (!activeDaySet.has(day)) {
      continue;
    }

    if (matchesFilter(bucket, input.filter, "agent")) {
      const ak = bucket.agentId === null ? "\u0000null" : bucket.agentId;
      let entry = agentMap.get(ak);
      if (entry === undefined) {
        entry = { agentId: bucket.agentId, acc: emptyAcc() };
        agentMap.set(ak, entry);
      }
      addBucket(entry.acc, bucket);
    }

    if (matchesFilter(bucket, input.filter, "model")) {
      const mk = modelFilterKey(bucket.provider, bucket.model);
      let entry = modelMap.get(mk);
      if (entry === undefined) {
        entry = {
          key: mk,
          provider: bucket.provider,
          model: bucket.model,
          acc: emptyAcc(),
        };
        modelMap.set(mk, entry);
      }
      addBucket(entry.acc, bucket);
    }

    if (matchesFilter(bucket, input.filter, "provider")) {
      let acc = providerMap.get(bucket.provider);
      if (acc === undefined) {
        acc = emptyAcc();
        providerMap.set(bucket.provider, acc);
      }
      addBucket(acc, bucket);
    }
  }

  const agents = sortByMetric(
    [...agentMap.values()].map(
      (e): UsageAgentRow => ({
        agentId: e.agentId,
        ...finalizeMetrics(e.acc, input.includeCacheReads),
      }),
    ),
    input.metric,
  );

  const models = sortByMetric(
    [...modelMap.values()].map(
      (e): UsageModelRow => ({
        key: e.key,
        provider: e.provider,
        model: e.model,
        ...finalizeMetrics(e.acc, input.includeCacheReads),
      }),
    ),
    input.metric,
  );

  const providers = sortByMetric(
    [...providerMap.entries()].map(
      ([provider, acc]): UsageProviderRow => ({
        provider,
        ...finalizeMetrics(acc, input.includeCacheReads),
      }),
    ),
    input.metric,
  );

  return {
    today,
    sinceDay,
    usingHourly: true,
    hasAnyData,
    rangeDays,
    activeDay,
    summary,
    comparison,
    dailySeries,
    agents,
    models,
    providers,
    unpricedModels: collectUnpriced(activeBuckets),
    allUnpricedModels: collectUnpriced(hourly),
  };
}

function computeComparison(
  byDay: ReadonlyMap<string, BucketAcc>,
  rangeDays: readonly string[],
  today: string,
  activeDay: string | null,
  sinceDay: string | null,
  includeCacheReads: boolean,
): UsageComparison {
  const none: UsageComparison = {
    tokenChange: null,
    costChange: null,
    comparedDays: 0,
    baseDay: null,
  };
  if (sinceDay === null) {
    return none;
  }

  const sumDays = (days: readonly string[]): UsageSummaryMetrics => {
    const acc = emptyAcc();
    for (const d of days) {
      const hit = byDay.get(d);
      if (hit !== undefined) {
        acc.requests += hit.requests;
        acc.failed += hit.failed;
        acc.input += hit.input;
        acc.output += hit.output;
        acc.cacheRead += hit.cacheRead;
        acc.cacheWrite += hit.cacheWrite;
        acc.cacheWrite1h += hit.cacheWrite1h;
        acc.reasoning += hit.reasoning;
        acc.total += hit.total;
        acc.cost += hit.cost;
        acc.providerCost += hit.providerCost;
        acc.pricedRequests += hit.pricedRequests;
        acc.unpriced += hit.unpriced;
        acc.unpricedTokens += hit.unpricedTokens;
        acc.cacheReportedRequests += hit.cacheReportedRequests;
        acc.cacheReportedPrompt += hit.cacheReportedPrompt;
        acc.cacheReportedRead += hit.cacheReportedRead;
        acc.cacheSavings += hit.cacheSavings;
      }
    }
    return finalizeMetrics(acc, includeCacheReads);
  };

  // Single clicked day: compare a past day to the same weekday 7 days earlier; never compare today.
  if (activeDay !== null) {
    if (activeDay === today) {
      return none;
    }
    const baseDay = addLocalDays(activeDay, -7);
    if (baseDay < sinceDay) {
      return none;
    }
    const cur = sumDays([activeDay]);
    const prev = sumDays([baseDay]);
    return {
      tokenChange: relativeChange(cur.displayTokens, prev.displayTokens),
      costChange: relativeChange(cur.cost, prev.cost),
      comparedDays: 1,
      baseDay,
    };
  }

  // Multi-day range: exclude in-progress today so both periods have equal completed days.
  const completed = rangeDays.filter((d) => d < today);
  if (completed.length === 0) {
    return none;
  }
  const firstCompleted = completed[0]!;
  const priorDays = Array.from({ length: completed.length }, (_, idx) =>
    addLocalDays(firstCompleted, idx - completed.length),
  );
  const priorStart = priorDays[0]!;
  // Do not fabricate a huge growth rate when tracking only began partway through the prior window.
  if (sinceDay > priorStart) {
    return none;
  }

  const cur = sumDays(completed);
  const prev = sumDays(priorDays);
  return {
    tokenChange: relativeChange(cur.displayTokens, prev.displayTokens),
    costChange: relativeChange(cur.cost, prev.cost),
    comparedDays: completed.length,
    baseDay: null,
  };
}

/** Graceful fallback when talking to an older host that does not publish `hourly`. */
function buildLegacyDashboard(
  input: UsageDashboardInput,
  today: string,
  rangeDays: readonly string[],
  activeDay: string | null,
): UsageDashboard {
  const legacy = input.legacy!;
  const dayMap = new Map<string, BucketAcc>();
  for (const d of legacy.days) {
    const acc = emptyAcc();
    addLegacyTotals(acc, d);
    dayMap.set(d.day, acc);
  }
  const sinceDay = legacy.days.length > 0 ? legacy.days[0]!.day : null;
  const dailySeries: UsageDayPoint[] = rangeDays.map((day) => {
    const acc = dayMap.get(day) ?? emptyAcc();
    return {
      day,
      isToday: day === today,
      selected: day === activeDay,
      ...finalizeMetrics(
        acc,
        input.includeCacheReads,
        sinceDay === null || day < sinceDay,
      ),
    };
  });
  const activeDays = activeDay !== null ? [activeDay] : rangeDays;
  const sumAcc = emptyAcc();
  for (const day of activeDays) {
    const d = legacy.days.find((entry) => entry.day === day);
    if (d !== undefined) {
      addLegacyTotals(sumAcc, d);
    }
  }
  const winKey =
    input.range === "today" ? "24h" : input.range === "7d" ? "7d" : "30d";
  const agents = sortByMetric(
    legacy.agents.map((a): UsageAgentRow => {
      const acc = emptyAcc();
      addLegacyTotals(acc, a.windows[winKey]);
      return {
        agentId: a.agentId,
        ...finalizeMetrics(acc, input.includeCacheReads),
      };
    }),
    input.metric,
  );
  const models = sortByMetric(
    legacy.models.map((m): UsageModelRow => {
      const acc = emptyAcc();
      addLegacyTotals(acc, m);
      return {
        key: modelFilterKey(m.provider, m.model),
        provider: m.provider,
        model: m.model,
        ...finalizeMetrics(acc, input.includeCacheReads),
      };
    }),
    input.metric,
  );
  const providers = sortByMetric(
    legacy.providers.map((p): UsageProviderRow => {
      const acc = emptyAcc();
      addLegacyTotals(acc, p.windows[winKey]);
      return {
        provider: p.provider,
        ...finalizeMetrics(acc, input.includeCacheReads),
      };
    }),
    input.metric,
  );
  const unpricedModels: UnpricedModelRow[] = legacy.models
    .filter((m) => (m.unpriced ?? 0) > 0)
    .map((m) => ({
      key: modelFilterKey(m.provider, m.model),
      provider: m.provider,
      model: m.model,
      unpriced: m.unpriced ?? 0,
      requests: m.requests,
      tokens: m.unpricedTokens ?? m.total,
    }));
  const hasAnyData =
    legacy.days.length > 0 ||
    legacy.agents.length > 0 ||
    legacy.models.length > 0 ||
    legacy.providers.length > 0;
  return {
    today,
    sinceDay,
    usingHourly: false,
    hasAnyData,
    rangeDays,
    activeDay,
    summary: finalizeMetrics(sumAcc, input.includeCacheReads, !hasAnyData),
    comparison: {
      tokenChange: null,
      costChange: null,
      comparedDays: 0,
      baseDay: null,
    },
    dailySeries,
    agents,
    models,
    providers,
    unpricedModels,
    allUnpricedModels: unpricedModels,
  };
}
