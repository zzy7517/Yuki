import type { TokenTotals } from "@botiverse/oar";
import type { Usage } from "@yuki/client-contracts";

/**
 * Persisted cumulative usage baseline for a session across turns, idle releases, and restarts.
 * Keeps root-agent `tokens` and session-wide `total` baselines separately so reconciling
 * `UsageReport.total` neither drops nor double-counts subagents/compaction.
 */
export interface ChargedBaseline {
  readonly root?: TokenTotals | undefined;
  readonly total?: TokenTotals | undefined;
  readonly children?: Record<string, TokenTotals>;
}

/** One attributed usage delta emitted by `Fold` for request-level ledger charging. */
export interface UsageDelta {
  aggregate?: boolean;
  model: string;
  usage: Usage;
  cacheReported: boolean;
  cacheWrite1h: number | null;
  thread: string;
  parent: string | null;
  turn: string | null;
  seq: number;
  at: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Whether an unknown value carries numeric cumulative `input` and `output` counters. */
export function isTokenTotals(value: unknown): value is TokenTotals {
  if (!isRecord(value)) {
    return false;
  }
  return typeof value.input === "number" && typeof value.output === "number";
}

/** Parse a persisted `session.charged_usage` JSON column back into a `ChargedBaseline`. */
export function parseChargedBaseline(raw: unknown): ChargedBaseline | null {
  if (typeof raw !== "string" || raw.trim() === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isTokenTotals(parsed)) {
      return { root: parsed };
    }
    if (!isRecord(parsed)) {
      return null;
    }
    const root = isTokenTotals(parsed.root) ? parsed.root : undefined;
    const total = isTokenTotals(parsed.total) ? parsed.total : undefined;
    const children: Record<string, TokenTotals> = {};
    let hasChildren = false;
    if (isRecord(parsed.children)) {
      for (const [key, value] of Object.entries(parsed.children)) {
        if (isTokenTotals(value)) {
          children[key] = value;
          hasChildren = true;
        }
      }
    }
    if (root === undefined && total === undefined && !hasChildren) {
      return null;
    }
    return {
      ...(root === undefined ? {} : { root }),
      ...(hasChildren ? { children } : {}),
      ...(total === undefined ? {} : { total }),
    };
  } catch {
    return null;
  }
}

/**
 * Whether a session's kept `charged_usage` is there and says nothing: it cannot be read as a
 * baseline. Nothing kept is not that: a session's first turn, or a runtime whose count starts
 * over at each opening. One that cannot be read leaves unknown what was counted before, which is
 * not the same as nothing having been.
 */
export function chargedBaselineUnreadable(raw: unknown): boolean {
  if (typeof raw !== "string") {
    return raw !== null && raw !== undefined;
  }
  return raw.trim() !== "" && parseChargedBaseline(raw) === null;
}

/** Zero-valued usage snapshot with fresh mutable nested `cost` fields. */
export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * Whether a cumulative token report has reset below the previous baseline (for example after
 * context compaction or switching to a fresh native session).
 *
 * Only input and output decide it. Cache read and write fall when a prefix expires, while the
 * running total keeps growing; treating that dip as a reset would count the whole context again.
 */
export function isCounterReset(
  before: TokenTotals | undefined,
  after: TokenTotals | undefined,
): boolean {
  if (before === undefined || after === undefined) {
    return false;
  }
  return after.input < before.input || after.output < before.output;
}

/**
 * What the running total grew by: the usage of whatever happened in between. A runtime that has
 * not reported a total yet has said nothing (`undefined`), which is told apart from zero.
 *
 * When a runtime's cumulative counter resets (e.g. after compaction or a fresh native session),
 * `after` is treated as a fresh delta from zero rather than clamped to 0, so tokens spent after
 * compaction are never lost.
 */
export function usageBetween(
  before: TokenTotals | undefined,
  after: TokenTotals,
): Usage;
export function usageBetween(
  before: TokenTotals | undefined,
  after: TokenTotals | undefined,
): Usage | undefined;
export function usageBetween(
  before: TokenTotals | undefined,
  after: TokenTotals | undefined,
): Usage | undefined {
  if (after === undefined) {
    return undefined;
  }
  const base = isCounterReset(before, after) ? undefined : before;
  const grew = (
    key: "input" | "output" | "reasoning" | "cacheRead" | "cacheWrite",
  ): number => Math.max(0, (after[key] ?? 0) - (base?.[key] ?? 0));
  const cacheRead = grew("cacheRead");
  const cacheWrite = grew("cacheWrite");
  // oar counts cache reads and writes as part of input; the clients count them beside it.
  const input = Math.max(0, grew("input") - cacheRead - cacheWrite);
  const output = grew("output");
  return {
    ...emptyUsage(),
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(after.reasoning === undefined ? {} : { reasoning: grew("reasoning") }),
    totalTokens: input + output + cacheRead + cacheWrite,
  };
}
