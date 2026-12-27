/**
 * Zero-UI pure view model for token & cost analytics.
 *
 * Handles:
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
  UsageHourBucket,
  UsageTotals,
} from "@yuki/client-contracts";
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

/** Convert an epoch-ms instant to the viewer's local hour (`0..23`). */
export function localHourOf(epochMs: number, tzOffsetMinutes?: number): number {
  const offset = tzOffsetMinutes ?? new Date(epochMs).getTimezoneOffset();
  const shifted = new Date(epochMs - offset * 60_000);
  return shifted.getUTCHours();
}

/** Weekday index (`0` = Sun .. `6` = Sat) for a `YYYY-MM-DD` calendar key. */
export function weekdayOfDayKey(day: string): number {
  return new Date(`${day}T00:00:00Z`).getUTCDay();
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

export type UsageHeatLevel = 0 | 1 | 2 | 3 | 4;

export interface UsageHeatScale {
  readonly referenceValue: number;
  readonly intensity: (value: number) => number;
  readonly level: (value: number) => UsageHeatLevel;
}

const HEAT_MIN_INTENSITY = 0.12;
const HEAT_REFERENCE_PERCENTILE = 0.9;
const CALENDAR_WEEKS = 10;
const CALENDAR_DAYS_PER_WEEK = 7;

/**
 * Continuous, outlier-resistant intensity ramp (90th-percentile anchor + gamma 0.6)
 * mapped into both continuous `[0, 1]` intensity (for dot sizing) and discrete `0..4` heat levels.
 */
export function createHeatScale(
  values: readonly number[],
  percentile: number = HEAT_REFERENCE_PERCENTILE,
): UsageHeatScale {
  const active = values
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const maxVal = active.at(-1) ?? 0;
  const pctIdx =
    active.length > 0
      ? Math.min(
          active.length - 1,
          Math.floor((active.length - 1) * percentile),
        )
      : 0;
  const pctVal = active[pctIdx] ?? 0;
  const referenceValue = pctVal > 0 ? pctVal : maxVal;

  const intensity = (value: number): number => {
    if (!Number.isFinite(value) || value <= 0 || referenceValue <= 0) {
      return 0;
    }
    const normalized = Math.min(1, value / referenceValue);
    return HEAT_MIN_INTENSITY + (1 - HEAT_MIN_INTENSITY) * normalized ** 0.6;
  };

  const level = (value: number): UsageHeatLevel => {
    const t = intensity(value);
    if (t <= 0) {
      return 0;
    }
    if (t <= 0.34) {
      return 1;
    }
    if (t <= 0.58) {
      return 2;
    }
    if (t <= 0.82) {
      return 3;
    }
    return 4;
  };

  return { referenceValue, intensity, level };
}

export interface UsageHourCell {
  readonly day: string;
  readonly hour: number;
  readonly key: string;
  readonly value: number;
  readonly intensity: number;
  readonly level: UsageHeatLevel;
  readonly metrics: UsageSummaryMetrics;
}

export interface UsageWeekRow {
  readonly day: string;
  readonly weekday: number;
  readonly dayOfMonth: number;
  readonly hours: readonly UsageHourCell[];
}

export interface UsageCalendarCell {
  readonly day: string;
  readonly weekday: number;
  readonly dayOfMonth: number;
  readonly month: number;
  readonly year: number;
  readonly isToday: boolean;
  readonly isFuture: boolean;
  readonly inWindow: boolean;
  readonly value: number;
  readonly intensity: number;
  readonly level: UsageHeatLevel;
  readonly metrics: UsageSummaryMetrics;
}

export interface UsageCalendarMonthLabel {
  readonly column: number;
  readonly month: number;
  readonly year: number;
}

export interface UsageCalendarGrid {
  readonly weeks: readonly (readonly UsageCalendarCell[])[];
  readonly cells: readonly UsageCalendarCell[];
  readonly monthLabels: readonly UsageCalendarMonthLabel[];
  readonly maxValue: number;
  readonly referenceValue: number;
}

export interface UsageCompositionSegment {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly share: number;
  readonly isOther: boolean;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly agentId?: string | null | undefined;
}

export interface UsageTrendSeriesDef {
  readonly id: string;
  readonly label: string;
  readonly total: number;
  readonly isOther: boolean;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly agentId?: string | null | undefined;
}

export interface UsageTrendBucket {
  readonly key: string;
  readonly label: string;
  readonly total: number;
  readonly values: readonly number[];
}

export interface UsageStackedTrend {
  readonly series: readonly UsageTrendSeriesDef[];
  readonly buckets: readonly UsageTrendBucket[];
  readonly maxBucketTotal: number;
}

export interface UsageActivityStats {
  readonly peakLabel: string | null;
  readonly peakValue: number;
  readonly activeSlots: number;
  readonly totalSlots: number;
  readonly activeDays: number;
  readonly dailyAverage: number;
  readonly hourlyAverage: number;
}

export interface UsageDayDetail {
  readonly day: string;
  readonly weekday: number;
  readonly summary: UsageSummaryMetrics;
  readonly models: readonly UsageModelRow[];
  readonly agents: readonly UsageAgentRow[];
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
  readonly hourlyToday: readonly UsageHourCell[];
  readonly hourlyWeek: readonly UsageWeekRow[];
  readonly calendar: UsageCalendarGrid;
  readonly modelComposition: readonly UsageCompositionSegment[];
  readonly agentComposition: readonly UsageCompositionSegment[];
  readonly byModelTrend: UsageStackedTrend;
  readonly byAgentTrend: UsageStackedTrend;
  readonly activityStats: UsageActivityStats;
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

function metricOf(m: UsageSummaryMetrics, metric: UsageMetricKey): number {
  if (m.noData) {
    return 0;
  }
  return metric === "cost" ? (m.cost ?? 0) : m.displayTokens;
}

function hourCellKey(day: string, hour: number): string {
  return `${day}T${String(hour).padStart(2, "0")}`;
}

function buildCompositionSegments(
  items: readonly {
    id: string;
    label: string;
    value: number;
    provider?: string | undefined;
    model?: string | undefined;
    agentId?: string | null | undefined;
  }[],
  limit = 4,
): UsageCompositionSegment[] {
  const positive = items.filter(
    (item) => Number.isFinite(item.value) && item.value > 0,
  );
  if (positive.length === 0) {
    return [];
  }
  const visible = positive.slice(0, limit);
  const hidden = positive.slice(limit);
  const total = positive.reduce((sum, item) => sum + item.value, 0);
  const segments: UsageCompositionSegment[] = visible.map((item) => ({
    id: item.id,
    label: item.label,
    value: item.value,
    share: total > 0 ? item.value / total : 0,
    isOther: false,
    provider: item.provider,
    model: item.model,
    agentId: item.agentId,
  }));
  if (hidden.length > 0) {
    const restValue = hidden.reduce((sum, item) => sum + item.value, 0);
    segments.push({
      id: "__other__",
      label: "__other__",
      value: restValue,
      share: total > 0 ? restValue / total : 0,
      isOther: true,
    });
  }
  return segments;
}

function buildCalendarGrid(
  byDay: ReadonlyMap<string, BucketAcc>,
  today: string,
  rangeDaySet: ReadonlySet<string>,
  sinceDay: string | null,
  metric: UsageMetricKey,
  includeCacheReads: boolean,
): UsageCalendarGrid {
  const todayDow = weekdayOfDayKey(today);
  const gridEnd = addLocalDays(today, CALENDAR_DAYS_PER_WEEK - 1 - todayDow);
  const totalCells = CALENDAR_WEEKS * CALENDAR_DAYS_PER_WEEK;
  const gridStart = addLocalDays(gridEnd, -(totalCells - 1));

  const rawCells = Array.from({ length: totalCells }, (_, idx) => {
    const day = addLocalDays(gridStart, idx);
    const isFuture = day > today;
    const acc = byDay.get(day) ?? emptyAcc();
    const noData =
      isFuture || sinceDay === null || (day < sinceDay && acc.requests === 0);
    const metrics = finalizeMetrics(acc, includeCacheReads, noData);
    const value = isFuture ? 0 : metricOf(metrics, metric);
    const month = Number.parseInt(day.slice(5, 7), 10);
    const year = Number.parseInt(day.slice(0, 4), 10);
    const dayOfMonth = Number.parseInt(day.slice(8, 10), 10);
    return {
      day,
      weekday: idx % CALENDAR_DAYS_PER_WEEK,
      dayOfMonth,
      month,
      year,
      isToday: day === today,
      isFuture,
      inWindow: !isFuture && rangeDaySet.has(day),
      value,
      metrics,
    };
  });

  const scale = createHeatScale(
    rawCells.filter((c) => !c.isFuture).map((c) => c.value),
  );
  const maxValue = rawCells.reduce((peak, c) => Math.max(peak, c.value), 0);
  const cells: UsageCalendarCell[] = rawCells.map((c) => ({
    ...c,
    intensity: c.isFuture ? 0 : scale.intensity(c.value),
    level: c.isFuture ? 0 : scale.level(c.value),
  }));

  const weeks: UsageCalendarCell[][] = Array.from(
    { length: CALENDAR_WEEKS },
    (_, col) =>
      cells.slice(
        col * CALENDAR_DAYS_PER_WEEK,
        (col + 1) * CALENDAR_DAYS_PER_WEEK,
      ),
  );

  const candidates: UsageCalendarMonthLabel[] = [];
  let prevMonth = -1;
  for (let col = 0; col < weeks.length; col++) {
    const first = weeks[col]![0]!;
    if (first.month === prevMonth) {
      continue;
    }
    prevMonth = first.month;
    candidates.push({ column: col, month: first.month, year: first.year });
  }
  const monthLabels: UsageCalendarMonthLabel[] = [];
  let nextCol = CALENDAR_WEEKS;
  for (let i = candidates.length - 1; i >= 0; i--) {
    const cand = candidates[i]!;
    if (nextCol - cand.column < 2 && monthLabels.length > 0) {
      continue;
    }
    nextCol = cand.column;
    monthLabels.unshift(cand);
  }

  return {
    weeks,
    cells,
    monthLabels,
    maxValue,
    referenceValue: scale.referenceValue,
  };
}

function buildStackedTrend(
  tagged: readonly { bucket: UsageHourBucket; day: string; hour: number }[],
  range: UsageRangeKey,
  today: string,
  rangeDays: readonly string[],
  filter: UsageFilter,
  metric: UsageMetricKey,
  includeCacheReads: boolean,
  dimension: "model" | "agent",
  maxSeries = 4,
): UsageStackedTrend {
  const hourlyMode = range === "today";
  const slotKeys = hourlyMode
    ? Array.from({ length: 24 }, (_, h) => ({
        key: hourCellKey(today, h),
        label: `${String(h).padStart(2, "0")}:00`,
      }))
    : rangeDays.map((day) => ({ key: day, label: shortDayLabel(day) }));
  const slotIndex = new Map(slotKeys.map((s, idx) => [s.key, idx]));

  const seriesTotals = new Map<
    string,
    {
      id: string;
      label: string;
      provider?: string | undefined;
      model?: string | undefined;
      agentId?: string | null | undefined;
      acc: BucketAcc;
      bySlot: Map<number, BucketAcc>;
    }
  >();

  for (const { bucket, day, hour } of tagged) {
    if (!matchesFilter(bucket, filter)) {
      continue;
    }
    const sk = hourlyMode ? hourCellKey(day, hour) : day;
    const idx = slotIndex.get(sk);
    if (idx === undefined) {
      continue;
    }

    const id =
      dimension === "model"
        ? modelFilterKey(bucket.provider, bucket.model)
        : bucket.agentId === null
          ? "\u0000null"
          : bucket.agentId;
    let entry = seriesTotals.get(id);
    if (entry === undefined) {
      entry = {
        id,
        label:
          dimension === "model"
            ? bucket.model
            : bucket.agentId === null
              ? "__no_agent__"
              : bucket.agentId,
        provider: dimension === "model" ? bucket.provider : undefined,
        model: dimension === "model" ? bucket.model : undefined,
        agentId: dimension === "agent" ? bucket.agentId : undefined,
        acc: emptyAcc(),
        bySlot: new Map(),
      };
      seriesTotals.set(id, entry);
    }
    addBucket(entry.acc, bucket);
    let slotAcc = entry.bySlot.get(idx);
    if (slotAcc === undefined) {
      slotAcc = emptyAcc();
      entry.bySlot.set(idx, slotAcc);
    }
    addBucket(slotAcc, bucket);
  }

  const ranked = [...seriesTotals.values()]
    .map((entry) => {
      const m = finalizeMetrics(entry.acc, includeCacheReads);
      return {
        ...entry,
        total: metricOf(m, metric),
      };
    })
    .filter((entry) => entry.total > 0)
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));

  if (ranked.length === 0) {
    return { series: [], buckets: [], maxBucketTotal: 0 };
  }

  const visible = ranked.slice(0, maxSeries);
  const hidden = ranked.slice(maxSeries);

  const series: UsageTrendSeriesDef[] = visible.map((entry) => ({
    id: entry.id,
    label: entry.label,
    total: entry.total,
    isOther: false,
    provider: entry.provider,
    model: entry.model,
    agentId: entry.agentId,
  }));

  if (hidden.length > 0) {
    series.push({
      id: "__other__",
      label: "__other__",
      total: hidden.reduce((sum, entry) => sum + entry.total, 0),
      isOther: true,
    });
  }

  let maxBucketTotal = 0;
  const buckets: UsageTrendBucket[] = slotKeys.map((slot, idx) => {
    const values = visible.map((entry) => {
      const slotAcc = entry.bySlot.get(idx);
      if (!slotAcc) {
        return 0;
      }
      return metricOf(finalizeMetrics(slotAcc, includeCacheReads), metric);
    });
    if (hidden.length > 0) {
      let otherVal = 0;
      for (const entry of hidden) {
        const slotAcc = entry.bySlot.get(idx);
        if (!slotAcc) {
          continue;
        }
        otherVal += metricOf(
          finalizeMetrics(slotAcc, includeCacheReads),
          metric,
        );
      }
      values.push(otherVal);
    }
    const total = values.reduce((sum, v) => sum + v, 0);
    if (total > maxBucketTotal) {
      maxBucketTotal = total;
    }
    return {
      key: slot.key,
      label: slot.label,
      total,
      values,
    };
  });

  return { series, buckets, maxBucketTotal };
}

/**
 * Compute single-day breakdown for the inline Day Detail drawer (works for any day in the
 * 65-day hourly window, as well as legacy hosts).
 */
export function buildUsageDayDetail(
  input: Pick<
    UsageDashboardInput,
    | "hourly"
    | "legacy"
    | "metric"
    | "includeCacheReads"
    | "filter"
    | "tzOffsetMinutes"
  > & { readonly day: string },
): UsageDayDetail {
  const weekday = weekdayOfDayKey(input.day);
  if (input.hourly === undefined && input.legacy !== undefined) {
    const match = input.legacy.days.find((d) => d.day === input.day);
    const acc = emptyAcc();
    if (match) {
      addLegacyTotals(acc, match);
    }
    return {
      day: input.day,
      weekday,
      summary: finalizeMetrics(acc, input.includeCacheReads, !match),
      models: [],
      agents: [],
    };
  }

  const hourly = input.hourly ?? [];
  const summaryAcc = emptyAcc();
  const modelMap = new Map<
    string,
    { key: string; provider: string; model: string; acc: BucketAcc }
  >();
  const agentMap = new Map<
    string,
    { agentId: string | null; acc: BucketAcc }
  >();

  for (const bucket of hourly) {
    if (localDayKey(bucket.hour, input.tzOffsetMinutes) !== input.day) {
      continue;
    }
    if (!matchesFilter(bucket, input.filter)) {
      continue;
    }
    addBucket(summaryAcc, bucket);

    const mk = modelFilterKey(bucket.provider, bucket.model);
    let mEntry = modelMap.get(mk);
    if (mEntry === undefined) {
      mEntry = {
        key: mk,
        provider: bucket.provider,
        model: bucket.model,
        acc: emptyAcc(),
      };
      modelMap.set(mk, mEntry);
    }
    addBucket(mEntry.acc, bucket);

    const ak = bucket.agentId === null ? "\u0000null" : bucket.agentId;
    let aEntry = agentMap.get(ak);
    if (aEntry === undefined) {
      aEntry = { agentId: bucket.agentId, acc: emptyAcc() };
      agentMap.set(ak, aEntry);
    }
    addBucket(aEntry.acc, bucket);
  }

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
  const agents = sortByMetric(
    [...agentMap.values()].map(
      (e): UsageAgentRow => ({
        agentId: e.agentId,
        ...finalizeMetrics(e.acc, input.includeCacheReads),
      }),
    ),
    input.metric,
  );

  return {
    day: input.day,
    weekday,
    summary: finalizeMetrics(
      summaryAcc,
      input.includeCacheReads,
      summaryAcc.requests === 0,
    ),
    models,
    agents,
  };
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

  // Annotate each hourly bucket with its viewer-local YYYY-MM-DD day key and local hour once.
  const tagged = hourly.map((b) => ({
    bucket: b,
    day: localDayKey(b.hour, tz),
    hour: localHourOf(b.hour, tz),
  }));

  // Filtered buckets across all loaded days (for daily trend, hourly matrices, calendar, and comparison).
  const byDay = new Map<string, BucketAcc>();
  const byHour = new Map<string, BucketAcc>();
  for (const { bucket, day, hour } of tagged) {
    if (!matchesFilter(bucket, input.filter)) {
      continue;
    }
    let acc = byDay.get(day);
    if (acc === undefined) {
      acc = emptyAcc();
      byDay.set(day, acc);
    }
    addBucket(acc, bucket);

    const hk = hourCellKey(day, hour);
    let hAcc = byHour.get(hk);
    if (hAcc === undefined) {
      hAcc = emptyAcc();
      byHour.set(hk, hAcc);
    }
    addBucket(hAcc, bucket);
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

  // 24h hourly cells for today.
  const rawTodayHours = Array.from({ length: 24 }, (_, hour) => {
    const key = hourCellKey(today, hour);
    const acc = byHour.get(key) ?? emptyAcc();
    const metrics = finalizeMetrics(
      acc,
      input.includeCacheReads,
      acc.requests === 0,
    );
    return {
      day: today,
      hour,
      key,
      value: metricOf(metrics, input.metric),
      metrics,
    };
  });
  const todayScale = createHeatScale(rawTodayHours.map((c) => c.value));
  const hourlyToday: UsageHourCell[] = rawTodayHours.map((c) => ({
    ...c,
    intensity: todayScale.intensity(c.value),
    level: todayScale.level(c.value),
  }));

  // 7x24 hourly matrix for the 7 days ending today.
  const weekDays = Array.from({ length: 7 }, (_, idx) =>
    addLocalDays(today, idx - 6),
  );
  const rawWeekCells: {
    day: string;
    hour: number;
    key: string;
    value: number;
    metrics: UsageSummaryMetrics;
  }[] = [];
  for (const day of weekDays) {
    for (let hour = 0; hour < 24; hour++) {
      const key = hourCellKey(day, hour);
      const acc = byHour.get(key) ?? emptyAcc();
      const metrics = finalizeMetrics(
        acc,
        input.includeCacheReads,
        acc.requests === 0,
      );
      rawWeekCells.push({
        day,
        hour,
        key,
        value: metricOf(metrics, input.metric),
        metrics,
      });
    }
  }
  const weekScale = createHeatScale(rawWeekCells.map((c) => c.value));
  const hourlyWeek: UsageWeekRow[] = weekDays.map((day, dIdx) => ({
    day,
    weekday: weekdayOfDayKey(day),
    dayOfMonth: Number.parseInt(day.slice(8, 10), 10),
    hours: rawWeekCells.slice(dIdx * 24, (dIdx + 1) * 24).map((c) => ({
      ...c,
      intensity: weekScale.intensity(c.value),
      level: weekScale.level(c.value),
    })),
  }));

  // 10-week (70-day) calendar heatmap covering the full 65-day hourly window.
  const calendar = buildCalendarGrid(
    byDay,
    today,
    rangeDaySet,
    sinceDay,
    input.metric,
    input.includeCacheReads,
  );

  // Composition bars (Top 4 + Other) using strictly filtered rows in active scope.
  const filteredModels =
    input.filter.modelKey === undefined
      ? models
      : models.filter((m) => m.key === input.filter.modelKey);
  const filteredAgents =
    input.filter.agentId === undefined
      ? agents
      : agents.filter((a) => a.agentId === input.filter.agentId);

  const modelComposition = buildCompositionSegments(
    filteredModels.map((m) => ({
      id: m.key,
      label: m.model,
      value: metricOf(m, input.metric),
      provider: m.provider,
      model: m.model,
    })),
  );
  const agentComposition = buildCompositionSegments(
    filteredAgents.map((a) => ({
      id: a.agentId === null ? "\u0000null" : a.agentId,
      label: a.agentId === null ? "__no_agent__" : a.agentId,
      value: metricOf(a, input.metric),
      agentId: a.agentId,
    })),
  );

  // Stacked area trends by model & by agent (Top 4 + Other).
  const byModelTrend = buildStackedTrend(
    tagged,
    input.range,
    today,
    rangeDays,
    input.filter,
    input.metric,
    input.includeCacheReads,
    "model",
  );
  const byAgentTrend = buildStackedTrend(
    tagged,
    input.range,
    today,
    rangeDays,
    input.filter,
    input.metric,
    input.includeCacheReads,
    "agent",
  );

  // Activity metrics band summary stats.
  const activeDays = dailySeries.filter(
    (d) => metricOf(d, input.metric) > 0,
  ).length;
  const totalMetricValue = metricOf(summary, input.metric);
  let peakLabel: string | null = null;
  let peakValue = 0;
  let activeSlots = activeDays;
  let totalSlots = dailySeries.length;

  if (input.range === "today") {
    totalSlots = 24;
    activeSlots = hourlyToday.filter((c) => c.value > 0).length;
    for (const c of hourlyToday) {
      if (c.value > peakValue) {
        peakValue = c.value;
        peakLabel = `${String(c.hour).padStart(2, "0")}:00`;
      }
    }
  } else if (input.range === "7d") {
    totalSlots = 168;
    const flatWeek = hourlyWeek.flatMap((r) => r.hours);
    activeSlots = flatWeek.filter((c) => c.value > 0).length;
    for (const c of flatWeek) {
      if (c.value > peakValue) {
        peakValue = c.value;
        peakLabel = `${shortDayLabel(c.day)} ${String(c.hour).padStart(2, "0")}:00`;
      }
    }
  } else {
    for (const d of dailySeries) {
      const v = metricOf(d, input.metric);
      if (v > peakValue) {
        peakValue = v;
        peakLabel = d.day;
      }
    }
  }

  const activityStats: UsageActivityStats = {
    peakLabel,
    peakValue,
    activeSlots,
    totalSlots,
    activeDays,
    dailyAverage:
      dailySeries.length > 0 ? totalMetricValue / dailySeries.length : 0,
    hourlyAverage: totalSlots > 0 ? totalMetricValue / totalSlots : 0,
  };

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
    hourlyToday,
    hourlyWeek,
    calendar,
    modelComposition,
    agentComposition,
    byModelTrend,
    byAgentTrend,
    activityStats,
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
  const summary = finalizeMetrics(sumAcc, input.includeCacheReads, !hasAnyData);
  const calendar = buildCalendarGrid(
    dayMap,
    today,
    new Set(rangeDays),
    sinceDay,
    input.metric,
    input.includeCacheReads,
  );
  const modelComposition = buildCompositionSegments(
    models.map((m) => ({
      id: m.key,
      label: m.model,
      value: metricOf(m, input.metric),
      provider: m.provider,
      model: m.model,
    })),
  );
  const agentComposition = buildCompositionSegments(
    agents.map((a) => ({
      id: a.agentId === null ? "\u0000null" : a.agentId,
      label: a.agentId === null ? "__no_agent__" : a.agentId,
      value: metricOf(a, input.metric),
      agentId: a.agentId,
    })),
  );
  const activeDayCount = dailySeries.filter(
    (d) => metricOf(d, input.metric) > 0,
  ).length;
  let peakLabel: string | null = null;
  let peakValue = 0;
  for (const d of dailySeries) {
    const v = metricOf(d, input.metric);
    if (v > peakValue) {
      peakValue = v;
      peakLabel = d.day;
    }
  }
  const totalMetricValue = metricOf(summary, input.metric);
  const emptyTrend: UsageStackedTrend = {
    series: [],
    buckets: [],
    maxBucketTotal: 0,
  };
  return {
    today,
    sinceDay,
    usingHourly: false,
    hasAnyData,
    rangeDays,
    activeDay,
    summary,
    comparison: {
      tokenChange: null,
      costChange: null,
      comparedDays: 0,
      baseDay: null,
    },
    dailySeries,
    hourlyToday: [],
    hourlyWeek: [],
    calendar,
    modelComposition,
    agentComposition,
    byModelTrend: emptyTrend,
    byAgentTrend: emptyTrend,
    activityStats: {
      peakLabel,
      peakValue,
      activeSlots: activeDayCount,
      totalSlots: dailySeries.length,
      activeDays: activeDayCount,
      dailyAverage:
        dailySeries.length > 0 ? totalMetricValue / dailySeries.length : 0,
      hourlyAverage: 0,
    },
    agents,
    models,
    providers,
    unpricedModels,
    allUnpricedModels: unpricedModels,
  };
}
