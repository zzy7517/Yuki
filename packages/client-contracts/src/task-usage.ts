import type { TokenBreakdownWithRetention, CacheReportMetrics } from "./usage";

/* ------------------------------------------------------------------ usage */

/**
 * Tokens and costs summed over the messages of a task, model bucket, or run that reported token
 * data (`TaskUsageBrief.tokens` / `TaskUsageGroup.tokens` is `null` as a whole when no message
 * reported tokens).
 *
 * Composes `TokenBreakdownWithRetention` and `CacheReportMetrics` with `usage.ts`: `reasoning`
 * and `cost` use `null` when unreported or unpriced, while `requests`, `cost`, and `unpriced`
 * remain optional so older hosts that emitted token-only task totals still satisfy the contract.
 */
export interface TaskTokenTotals
  extends TokenBreakdownWithRetention,
    CacheReportMetrics {
  /** Deltas and legacy rows can each cover more than one request. */
  requests?: number;
  estimatedRequests?: number;
  /** Included in the total. These are runtime subagents, separate from subtasks. */
  childRequests?: number;
  childTokens?: number;
  childCost?: number | null;
  childUnpriced?: number;
  /** A subset of `output`. Null when none of the messages broke reasoning out. */
  reasoning: number | null;
  total: number;
  /** USD cost summed from priced rows; null when no row was priced. Absent from older hosts. */
  cost?: number | null;
  /** Requests whose model had no known price. Absent from older hosts. */
  unpriced?: number;
}

/**
 * A group of runs' tokens. `tokens` is null when not one of its messages reported any: that is "no
 * data", never "used nothing". `runsWithoutData` of the `runs` reported nothing at all.
 */
export interface TaskUsageGroup {
  tokens: TaskTokenTotals | null;
  runs: number;
  runsWithoutData: number;
}

/** One model's share: the model that answered, as the provider or runtime reported it. */
export interface TaskModelUsage extends TaskUsageGroup {
  provider: string;
  model: string;
}
