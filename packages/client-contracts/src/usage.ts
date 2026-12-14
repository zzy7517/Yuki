/**
 * The `usage` target: what the models were used for, and by whom.
 *
 * Every request a session makes to a model is counted (tokens, cost, the model, whether the
 * provider answered or failed) with the agent, conversation, and task/run it was made for: a turn,
 * each retry of a turn (the failed attempt and the next one are two requests), a compaction's
 * summary, a side question, and the turns of the subagents it spawned. Raw rows are kept for 90
 * days; `hourly` publishes UTC-hour buckets so clients can group into the viewer's local timezone
 * and compute period-over-period deltas cleanly.
 *
 * `agents` is what an agent's usage line needs: its rolling windows and its models. `hourly`,
 * `models`, `providers`, `days`, `customPrices`, `since` and `pricing` power Settings › Usage.
 * A generation made in a session that belongs to no agent and no routine counts under
 * `agentId: null`; a routine's runs count under `routines`.
 */

/** The rolling windows an agent's usage is summed over, ending now. */
export const USAGE_WINDOWS = ["5h", "24h", "7d", "30d"] as const;
export type UsageWindow = (typeof USAGE_WINDOWS)[number];

/** Counted, not measured: every generation adds one request and its tokens. */
export interface UsageTotals {
  /** Requests made, the failed and the stopped ones and every retry attempt included. */
  requests: number;
  /** Of those, the ones the provider answered with an error. */
  failed: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Portion of `cacheWrite` billed at 1-hour retention TTL, when natively reported. */
  cacheWrite1h?: number;
  /** A subset of `output`, for the providers that say. */
  reasoning: number;
  /** Everything charged: the provider's own total, or the sum of the parts when it gives none. */
  total: number;
  /** In dollars, combining authoritative provider-reported costs and catalog/custom model prices. */
  cost: number;
  /** Portion of `cost` that came from authoritative provider-reported cost. Absent from older hosts. */
  providerCost?: number;
  /** Requests whose model had no known price and no provider cost. Absent from older hosts. */
  unpriced?: number;
  /** Total tokens belonging to unpriced requests. Absent from older hosts. */
  unpricedTokens?: number;
  /** Requests where the runtime separated cache counters (`cache_reported = 1`). */
  cacheReportedRequests?: number;
  /** Prompt tokens (`input + cacheRead + cacheWrite`) across requests where `cache_reported = 1`. */
  cacheReportedPrompt?: number;
  /** Cache read tokens across requests where `cache_reported = 1`. */
  cacheReportedRead?: number;
  /** Net USD saved by prompt cache reads relative to full input pricing (additive). */
  cacheSavings?: number;
}

export interface ModelUsage extends UsageTotals {
  provider: string;
  model: string;
}

export interface AgentUsage {
  /** Null for sessions that belong to no agent. */
  agentId: string | null;
  windows: Record<UsageWindow, UsageTotals>;
  /** Over the 30-day window, the most tokens first. */
  models: ModelUsage[];
}

/** The same for a routine: what its runs (and revisions of its brief) used. */
export interface RoutineUsage {
  routineId: string;
  windows: Record<UsageWindow, UsageTotals>;
  /** Over the 30-day window, the most tokens first. */
  models: ModelUsage[];
}

export interface DayUsage extends UsageTotals {
  /** `YYYY-MM-DD`, in UTC. */
  day: string;
}

/**
 * One UTC-hour aggregate bucket `(hour, agentId, provider, model)`. Clients bucket `hour` into the
 * viewer's local timezone so midnight boundaries match the user's clock and all dimensions stay
 * linked across ranges, clicked days, and dimension filters.
 */
export interface UsageHourBucket {
  /** Start of the UTC hour in epoch milliseconds (`Math.floor(at / 3_600_000) * 3_600_000`). */
  hour: number;
  agentId: string | null;
  provider: string;
  model: string;
  requests: number;
  failed: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  reasoning: number;
  total: number;
  cacheReportedRequests: number;
  cacheReportedPrompt: number;
  cacheReportedRead: number;
  cost: number;
  providerCost: number;
  unpriced: number;
  unpricedTokens: number;
  cacheSavings: number;
}

/** One provider's rolling windows, all agents and routines together. */
export interface ProviderUsage {
  /** A provider's id, or an external runtime's (`claude`, `codex`, ...) for the runs it made. */
  provider: string;
  windows: Record<UsageWindow, UsageTotals>;
}

/** Per-member usage breakdown within a conversation. */
export interface ConversationMemberUsage {
  agentId: string | null;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  reasoning: number | null;
  total: number;
  /** USD cost summed from priced rows; null when no row was priced. */
  cost: number | null;
  providerCost?: number;
  unpriced: number;
  unpricedTokens?: number;
  cacheReportedPrompt?: number;
  cacheReportedRead?: number;
  cacheSavings?: number;
}

/** Aggregated usage for a single conversation (direct or group chat), summed across all its sessions. */
export interface ConversationUsage {
  conversationId: string;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
  reasoning: number | null;
  total: number;
  /** USD cost summed from priced rows; null when no row was priced. */
  cost: number | null;
  providerCost?: number;
  /** Count of requests whose model had no known price. */
  unpriced: number;
  unpricedTokens?: number;
  cacheReportedPrompt?: number;
  cacheReportedRead?: number;
  cacheSavings?: number;
  /** Per-member cumulative usage inside this conversation. Absent from older hosts. */
  members?: ConversationMemberUsage[];
}

/** User-configured custom model price override persisted on the host (USD per 1,000,000 tokens). */
export interface CustomModelPrice {
  /** Empty string matches any provider serving `model`; non-empty targets that provider. */
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  updatedAt: number;
}

/** Pricing catalog metadata published on the `usage` target. */
export interface UsagePricingStatus {
  models: number;
  updatedAt: number | null;
  /** Number of host-persisted custom price overrides currently active. */
  customCount?: number;
}
