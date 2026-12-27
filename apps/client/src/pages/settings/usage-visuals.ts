/**
 * Shared pure formatting, color-mapping, and token-mix helpers for Settings › Usage visuals.
 * Single source of truth used by `usage-activity.tsx`, `usage-day-detail.tsx`, and
 * `usage-trend-chart.tsx`.
 */
import type { colors } from "../../ui";

import { formatLocale, uiText } from "../../i18n";
import {
  formatCost,
  tokens,
  type UsageHeatLevel,
  type UsageMetricKey,
  type UsageSummaryMetrics,
} from "../../usage";

type ThemePalette = ReturnType<ReturnType<typeof colors>>;

const WEEKDAY_KEYS = [
  "usageWeekdaySun",
  "usageWeekdayMon",
  "usageWeekdayTue",
  "usageWeekdayWed",
  "usageWeekdayThu",
  "usageWeekdayFri",
  "usageWeekdaySat",
] as const;

export function weekdayLabel(dow: number): string {
  return uiText(WEEKDAY_KEYS[((dow % 7) + 7) % 7]!);
}

export function monthShortLabel(year: number, month: number): string {
  return new Intl.DateTimeFormat(formatLocale(), {
    month: "short",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}

export function heatColorOf(c: ThemePalette, level: UsageHeatLevel): string {
  switch (level) {
    case 0:
      return c.heatEmpty;
    case 1:
      return c.heat1;
    case 2:
      return c.heat2;
    case 3:
      return c.heat3;
    case 4:
      return c.heat4;
  }
}

export function seriesColorOf(
  c: ThemePalette,
  index: number,
  isOther?: boolean,
): string {
  if (isOther === true) {
    return c.faint;
  }
  const palette = [
    c.chartInput,
    c.chartOutput,
    c.chartCacheWrite,
    c.chartCacheRead,
    c.faint,
  ] as const;
  return palette[index % palette.length]!;
}

/**
 * Format a nullable metric value while honoring Yuki's strict null-vs-zero contract:
 * `null` cost (100% unpriced) ALWAYS renders as `"—"`, never `"$0.00+"`.
 */
export function formatMetricValue(
  value: number | null | undefined,
  metric: UsageMetricKey,
  locale: string,
  unpriced = 0,
): string {
  if (value === null || value === undefined) {
    return "—";
  }
  if (metric === "cost") {
    return formatCost(value, unpriced, locale);
  }
  return tokens(value);
}

/** Non-lying share label: positive slices under 0.5% render as `"<1%"` instead of `"0%"`. */
export function formatSharePct(share: number): string {
  if (!Number.isFinite(share) || share <= 0) {
    return "0%";
  }
  const rounded = Math.round(share * 100);
  return rounded === 0 ? "<1%" : `${rounded}%`;
}

export interface TokenMixSlice {
  readonly id: string;
  readonly label: string;
  readonly value: number;
  readonly share: number;
  readonly color: string;
}

export function buildTokenMix(
  summary: UsageSummaryMetrics,
  includeCacheReads: boolean,
  c: ThemePalette,
): TokenMixSlice[] {
  const reasoning = Math.max(0, summary.reasoning);
  const nonReasoningOutput =
    reasoning > 0 && reasoning <= summary.output
      ? summary.output - reasoning
      : summary.output;
  const cacheTotal =
    (includeCacheReads ? summary.cacheRead : 0) + summary.cacheWrite;
  const raw = [
    {
      id: "input",
      label: uiText("usageInput"),
      value: summary.input,
      color: c.chartInput,
    },
    {
      id: "output",
      label: uiText("usageOutput"),
      value: nonReasoningOutput,
      color: c.chartOutput,
    },
    {
      id: "cache",
      label: uiText("usageCache"),
      value: cacheTotal,
      color: c.chartCacheWrite,
    },
    {
      id: "reasoning",
      label: uiText("usageReasoningShort"),
      value: reasoning,
      color: c.chartCacheRead,
    },
  ].filter((item) => item.value > 0);
  const total = raw.reduce((sum, item) => sum + item.value, 0);
  if (total <= 0) {
    return [];
  }
  return raw.map((item) => ({ ...item, share: item.value / total }));
}
