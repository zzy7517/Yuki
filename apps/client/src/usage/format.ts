/**
 * Pure usage formatting helpers (zero UI / nsh dependencies).
 *
 * Shared by Settings › Usage, Tasks, and Chat surfaces so token counts, USD amounts, cache hit
 * rates, period deltas, and conversation usage lines obey one consistent contract:
 * - `null` / `undefined` always renders as `"—"` (never a fabricated `"0"` or `"$0.00"`).
 * - Partially unpriced USD sums append `"+"` (e.g. `"$1.235+"`, `"<$0.01+"`).
 * - Cache hit rate excludes unreported rows (`cachePrompt <= 0` -> `"—"`) and never lies by
 *   rounding 99.9% up to 100% or 0.1% down to 0%.
 */
import type {
  ConversationMemberUsage,
  ConversationUsage,
} from "@yuki/client-contracts";

/** 2,431,906 -> "2.4M", 12,345 -> "12.3k", 0 -> "0", null/undefined -> "—". */
export function tokens(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) {
    return "—";
  }
  if (count >= 1_000_000_000) {
    return `${(count / 1_000_000_000).toFixed(1)}B`;
  }
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1)}M`;
  }
  if (count >= 1000) {
    return `${(count / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(count));
}

/**
 * Compact uppercase K/M/B token abbreviation for chat usage surfaces:
 * 1 decimal place for >= 1,000, integer for < 1,000, "—" for null/undefined.
 */
export function compactTokens(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) {
    return "—";
  }
  const sign = count < 0 ? "-" : "";
  const abs = Math.abs(count);
  if (abs >= 999_950_000) {
    return `${sign}${(abs / 1_000_000_000).toFixed(1)}B`;
  }
  if (abs >= 999_950) {
    return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  }
  if (abs >= 1000) {
    return `${sign}${(abs / 1_000).toFixed(1)}K`;
  }
  return String(Math.round(count));
}

/** Exact grouped integer count (for hovers and drilldowns). */
export function exactTokens(
  count: number | null | undefined,
  locale?: string,
): string {
  if (count === null || count === undefined || !Number.isFinite(count)) {
    return "—";
  }
  return Math.round(count).toLocaleString(locale);
}

export interface FormatUsdOptions {
  /** True when the sum also includes unpriced requests; appends `"+"` (e.g. `"$1.235+"`). */
  partial?: boolean;
  locale?: string;
}

/**
 * Format a USD amount with 4 significant digits; `<$0.01` for positive amounts under one cent;
 * `—` when null/undefined (never `$0.00` for unpriced usage). Appends `+` when `partial` is true.
 */
export function formatUsd(
  cost: number | null | undefined,
  options?: FormatUsdOptions,
): string {
  if (cost === null || cost === undefined || !Number.isFinite(cost)) {
    return "—";
  }
  const plus = options?.partial === true ? "+" : "";
  if (cost === 0) {
    return `$0.00${plus}`;
  }
  const sign = cost < 0 ? "-" : "";
  const abs = Math.abs(cost);
  if (abs > 0 && abs < 0.01) {
    return `${sign}<$0.01${plus}`;
  }
  const rounded = Number(abs.toPrecision(4));
  const text =
    rounded >= 100
      ? rounded.toLocaleString(options?.locale, { maximumFractionDigits: 2 })
      : rounded >= 10
        ? rounded.toFixed(2)
        : rounded >= 1
          ? rounded.toFixed(3)
          : rounded.toFixed(4);
  return `${sign}$${text}${plus}`;
}

/** Format a USD cost paired with its unpriced request count (`$X.XX+` when partially unpriced). */
export function formatCost(
  cost: number | null | undefined,
  unpriced = 0,
  locale?: string,
): string {
  return formatUsd(cost, { partial: unpriced > 0, locale });
}

/**
 * Format a USD amount for chat usage surfaces: values under $0.01 keep precision down to the
 * first non-zero significant digit (e.g. `0.0007` -> `"$0.0007"`, `0.003` -> `"$0.003"`) instead
 * of truncating to `"$0.00"` or collapsing to `"<$0.01"`. Values >= $0.01 reuse `formatUsd`.
 */
export function formatCompactUsd(
  cost: number | null | undefined,
  options?: FormatUsdOptions,
): string {
  if (cost === null || cost === undefined || !Number.isFinite(cost)) {
    return "—";
  }
  const plus = options?.partial === true ? "+" : "";
  if (cost === 0) {
    return `$0.00${plus}`;
  }
  const sign = cost < 0 ? "-" : "";
  const abs = Math.abs(cost);
  if (abs < 0.01) {
    if (abs < 1e-12) {
      return `${sign}$0.00${plus}`;
    }
    const [mantissa, expText] = abs.toExponential(0).split("e");
    const exp = Number(expText);
    if (exp >= -2) {
      return `${sign}$${(Number(mantissa) * 10 ** exp).toFixed(2)}${plus}`;
    }
    return `${sign}$0.${"0".repeat(-exp - 1)}${mantissa}${plus}`;
  }
  return formatUsd(cost, options);
}

/** Compact chat USD cost formatter with `+` suffix when unpriced requests are included. */
export function formatCompactCost(
  cost: number | null | undefined,
  unpriced = 0,
  locale?: string,
): string {
  return formatCompactUsd(cost, { partial: unpriced > 0, locale });
}

/**
 * Cache hit rate (`0..1`) over requests whose runtime reported cache counters separately.
 * Returns `null` when no cache-reported prompt tokens exist (never fabricates 0%).
 */
export function hitRateValue(
  cacheRead: number | null | undefined,
  cachePrompt: number | null | undefined,
): number | null {
  if (
    cachePrompt === null ||
    cachePrompt === undefined ||
    !Number.isFinite(cachePrompt) ||
    cachePrompt <= 0 ||
    cacheRead === null ||
    cacheRead === undefined ||
    !Number.isFinite(cacheRead) ||
    cacheRead < 0
  ) {
    return null;
  }
  return Math.max(0, Math.min(1, cacheRead / cachePrompt));
}

/**
 * Non-lying percentage formatting for a `0..1` cache hit rate (following magpie's `HitPct`):
 * whole percent unless rounding would say `100%` of `< 1` or `0%` of `> 0`, in which case it
 * steps to 1 or 2 decimals (clamped to `99.99%` / `0.01%`).
 */
export function formatHitRateValue(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) {
    return "—";
  }
  const h = Math.max(0, Math.min(1, rate));
  let s = "";
  let v = 0;
  for (let d = 0; d <= 2; d++) {
    s = (100 * h).toFixed(d);
    v = Number.parseFloat(s);
    if (h <= 0 || h >= 1 || (v > 0 && v < 100)) {
      break;
    }
  }
  if (h < 1 && v >= 100) {
    s = "99.99";
  } else if (h > 0 && v <= 0) {
    s = "0.01";
  }
  return `${s}%`;
}

/** Format a cache hit rate directly from `(cacheReportedRead, cacheReportedPrompt)`. */
export function formatHitRate(
  cacheRead: number | null | undefined,
  cachePrompt: number | null | undefined,
): string {
  return formatHitRateValue(hitRateValue(cacheRead, cachePrompt));
}

/** Format a period-over-period relative change (`0.12` -> `"+12%"`, `-0.08` -> `"-8%"`, `null` -> `"—"`). */
export function formatDelta(change: number | null | undefined): string {
  if (change === null || change === undefined || !Number.isFinite(change)) {
    return "—";
  }
  if (change > 9.99) {
    return ">+999%";
  }
  const pct = Math.round(change * 100);
  if (pct === 0) {
    return "0%";
  }
  return pct > 0 ? `+${pct}%` : `${pct}%`;
}

/**
 * Duration following DESIGN.md §13:
 * `< 1m`: `42s`; `< 1h`: `3m 05s`; `< 1d`: `2h 00m`; `>= 1d`: `1d 02h 00m`.
 */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) {
    return "—";
  }
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return `${totalHours}h ${String(minutes).padStart(2, "0")}m`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return `${days}d ${String(hours).padStart(2, "0")}h ${String(minutes).padStart(2, "0")}m`;
}

export interface UsageLineLabels {
  tok: (count: string) => string;
  unpriced: (count: string) => string;
  cacheHit?: (rate: string) => string;
  locale?: string;
}

/** Single shared summary line for a conversation or member (`24.5k tok · $0.1235 · 78% cache`). */
export function formatConversationUsageLine(
  u: Pick<
    ConversationUsage | ConversationMemberUsage,
    "total" | "cost" | "unpriced" | "cacheReportedPrompt" | "cacheReportedRead"
  >,
  labels: UsageLineLabels,
): string {
  const parts = [labels.tok(tokens(u.total))];
  if (u.cost !== null && u.cost > 0) {
    parts.push(formatCost(u.cost, u.unpriced, labels.locale));
  }
  const rate = hitRateValue(u.cacheReportedRead, u.cacheReportedPrompt);
  if (rate !== null && labels.cacheHit !== undefined) {
    parts.push(labels.cacheHit(formatHitRateValue(rate)));
  }
  if (u.unpriced > 0 && (u.cost === null || u.cost === 0)) {
    parts.push(labels.unpriced(String(u.unpriced)));
  }
  return parts.join(" · ");
}
