/*
 * Single host-side usage evaluation and aggregation layer.
 *
 * Shared by `UsageLedger`, `tasks/usage.ts`, and `Sessions.usage/spend` so every surface applies
 * the exact same read-time pricing (authoritative `provider_cost` > user custom override >
 * normalized catalog match), cache-reporting exclusion rules, and null-vs-zero semantics.
 */
import type {
  ConversationMemberUsage,
  ConversationUsageTotals,
  ConversationUsage,
  CustomModelPrice,
  DayUsage,
  MemberSpend,
  ModelUsage,
  TaskTokenTotals,
  Usage,
  UsageHourBucket,
  UsageTotals,
} from "@yuki/client-contracts";
import type { Row, Store } from "@yuki/host-core/store";
import { addUsage, aggregateUsageBatch } from "@yuki/native";
import { emptyUsage } from "./counters";
import type { PriceCatalog } from "./pricing";

export const RAW_USAGE_COLUMNS = `
  id,
  at,
  session_id,
  agent_id,
  conversation_id,
  task_id,
  task_run_id,
  thread_id, parent_thread_id, turn_id, request_key, usage_source,
  provider,
  model,
  COALESCE(input, 0) AS input,
  COALESCE(output, 0) AS output,
  COALESCE(cache_read, 0) AS cache_read,
  COALESCE(cache_write, 0) AS cache_write,
  cache_write_1h,
  reasoning,
  COALESCE(total, 0) AS total,
  COALESCE(cache_reported, 0) AS cache_reported,
  COALESCE(cost, 0) AS cost,
  COALESCE(price_known, 0) AS price_known,
  provider_cost,
  status,
  error
`;

export interface RawUsageRow {
  readonly thread: string | null;
  readonly parent: string | null;
  readonly turn: string | null;
  readonly requestKey: string | null;
  readonly source: string;
  readonly id: number;
  readonly at: number;
  readonly sessionId: string | null;
  readonly agentId: string | null;
  readonly conversationId: string | null;
  readonly taskId: string | null;
  readonly taskRunId: string | null;
  readonly provider: string;
  readonly model: string;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h: number | null;
  readonly reasoning: number | null;
  readonly total: number;
  readonly cacheReported: boolean;
  readonly storedCost: number;
  readonly storedPriceKnown: boolean;
  readonly providerCost: number | null;
  readonly status: "ok" | "error" | "aborted";
  readonly error: string | null;
}

export interface EvaluatedUsage {
  readonly cost: number;
  readonly providerCost: number;
  readonly priceKnown: boolean;
  readonly cacheSavings: number;
}

export function parseRawUsageRow(row: Row): RawUsageRow {
  const input = Number(row.input ?? 0);
  const output = Number(row.output ?? 0);
  const cacheRead = Number(row.cache_read ?? 0);
  const cacheWrite = Number(row.cache_write ?? 0);
  const rawTotal = Number(row.total ?? 0);
  const total =
    rawTotal > 0 ? rawTotal : input + output + cacheRead + cacheWrite;
  const statusRaw = String(row.status ?? "ok");
  const status: "ok" | "error" | "aborted" =
    statusRaw === "error"
      ? "error"
      : statusRaw === "aborted"
        ? "aborted"
        : "ok";
  return {
    thread: typeof row.thread_id === "string" ? row.thread_id : null,
    parent:
      typeof row.parent_thread_id === "string" ? row.parent_thread_id : null,
    turn: typeof row.turn_id === "string" ? row.turn_id : null,
    requestKey: typeof row.request_key === "string" ? row.request_key : null,
    source: String(row.usage_source ?? "legacy"),
    id: Number(row.id ?? 0),
    at: Number(row.at ?? 0),
    sessionId: typeof row.session_id === "string" ? row.session_id : null,
    agentId: typeof row.agent_id === "string" ? row.agent_id : null,
    conversationId:
      typeof row.conversation_id === "string" ? row.conversation_id : null,
    taskId: typeof row.task_id === "string" ? row.task_id : null,
    taskRunId: typeof row.task_run_id === "string" ? row.task_run_id : null,
    provider: String(row.provider ?? ""),
    model: String(row.model ?? ""),
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWrite1h:
      typeof row.cache_write_1h === "number" ? row.cache_write_1h : null,
    reasoning: typeof row.reasoning === "number" ? row.reasoning : null,
    total,
    cacheReported: Number(row.cache_reported ?? 0) === 1,
    storedCost: Number(row.cost ?? 0),
    storedPriceKnown: Number(row.price_known ?? 0) === 1,
    providerCost:
      typeof row.provider_cost === "number" &&
      Number.isFinite(row.provider_cost) &&
      row.provider_cost > 0
        ? row.provider_cost
        : null,
    status,
    error: typeof row.error === "string" ? row.error : null,
  };
}

/**
 * Evaluate one usage row against the live `PriceCatalog` (custom overrides + models.dev snapshot).
 * Authoritative `provider_cost` always takes precedence over catalog pricing; unpriced rows stay
 * strictly `cost = 0, priceKnown = false`.
 */
export function evaluateUsageRow(
  row: RawUsageRow,
  pricing: PriceCatalog,
): EvaluatedUsage {
  const authoritative =
    row.providerCost !== null &&
    Number.isFinite(row.providerCost) &&
    row.providerCost > 0
      ? row.providerCost
      : undefined;
  const priced = pricing.price(
    row.provider,
    row.model,
    {
      input: row.input,
      output: row.output,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      cacheWrite1h: row.cacheWrite1h ?? undefined,
      reasoning: row.reasoning ?? undefined,
    },
    authoritative,
    row.source !== "legacy" && row.source !== "delta",
  );
  return {
    cost: priced.cost,
    providerCost: authoritative ?? 0,
    priceKnown: priced.priceKnown,
    cacheSavings: priced.cacheSavings,
  };
}

export function emptyUsageTotals(): UsageTotals {
  return new UsageAccumulator().toUsageTotals();
}

const ACCUMULATOR_WORDS = 23;

export class UsageAccumulator {
  // Layout of native/core/usage.blood. The first 17 words are the dense
  // hourly counters, followed by reasoning presence and child statistics.
  readonly #values: Float64Array;

  constructor(values?: Float64Array) {
    this.#values = values ?? new Float64Array(ACCUMULATOR_WORDS);
  }

  static fromValues(values: Float64Array): UsageAccumulator {
    return new UsageAccumulator(values);
  }

  add(row: RawUsageRow, evaluated: EvaluatedUsage): void {
    addUsage(this.#values, row, evaluated);
  }

  addBatch(
    rows: readonly RawUsageRow[],
    evaluated: readonly EvaluatedUsage[],
  ): void {
    aggregateUsageBatch(this.#values, rows, evaluated);
  }

  toUsageTotals(): Required<UsageTotals> {
    const v = this.#values;
    return {
      requests: v[0] ?? 0,
      failed: v[1] ?? 0,
      input: v[2] ?? 0,
      output: v[3] ?? 0,
      cacheRead: v[4] ?? 0,
      cacheWrite: v[5] ?? 0,
      cacheWrite1h: v[6] ?? 0,
      reasoning: v[7] ?? 0,
      total: v[8] ?? 0,
      cost: v[9] ?? 0,
      providerCost: v[10] ?? 0,
      unpriced: v[11] ?? 0,
      unpricedTokens: v[12] ?? 0,
      cacheReportedRequests: v[13] ?? 0,
      cacheReportedPrompt: v[14] ?? 0,
      cacheReportedRead: v[15] ?? 0,
      cacheSavings: v[16] ?? 0,
    };
  }

  toHourBucket(
    hour: number,
    agentId: string | null,
    provider: string,
    model: string,
  ): UsageHourBucket {
    return { hour, agentId, provider, model, ...this.toUsageTotals() };
  }

  toDayUsage(day: string): DayUsage {
    return { day, ...this.toUsageTotals() };
  }

  toModelUsage(provider: string, model: string): ModelUsage {
    return { provider, model, ...this.toUsageTotals() };
  }

  #conversation(): ConversationUsageTotals {
    const t = this.toUsageTotals();
    return {
      requests: t.requests,
      input: t.input,
      output: t.output,
      cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite,
      cacheWrite1h: t.cacheWrite1h,
      reasoning: this.#values[17] === 1 ? t.reasoning : null,
      total: t.total,
      cost: t.requests > t.unpriced ? t.cost : null,
      providerCost: t.providerCost,
      unpriced: t.unpriced,
      unpricedTokens: t.unpricedTokens,
      cacheReportedPrompt: t.cacheReportedPrompt,
      cacheReportedRead: t.cacheReportedRead,
      cacheSavings: t.cacheSavings,
    };
  }
  toTaskTokenTotals(): TaskTokenTotals | null {
    const totals = this.#conversation();
    if (totals.requests === 0) {
      return null;
    }
    const childRequests = this.#values[19] ?? 0;
    const childUnpriced = this.#values[22] ?? 0;
    return {
      ...totals,
      estimatedRequests: this.#values[18] ?? 0,
      childRequests,
      childTokens: this.#values[20] ?? 0,
      childCost: childRequests > childUnpriced ? (this.#values[21] ?? 0) : null,
      childUnpriced,
    };
  }
  toConversationMemberUsage(agentId: string | null): ConversationMemberUsage {
    return { agentId, ...this.#conversation() };
  }
  toConversationUsage(
    conversationId: string,
    members: ConversationMemberUsage[],
  ): ConversationUsage | null {
    const totals = this.#conversation();
    return totals.requests === 0
      ? null
      : { conversationId, ...totals, members };
  }
  toSessionUsage(): Usage {
    const t = this.toUsageTotals();
    return {
      ...emptyUsage(),
      input: t.input,
      output: t.output,
      cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite,
      ...(this.#values[17] === 1 ? { reasoning: t.reasoning } : {}),
      totalTokens: t.total || t.input + t.output + t.cacheRead + t.cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: t.cost },
    };
  }
  toMemberSpend(): MemberSpend {
    const t = this.toUsageTotals();
    if (t.requests === 0) {
      return { input: null, output: null, cache: null };
    }
    return {
      input: { value: t.input, coverage: "complete" },
      output: { value: t.output, coverage: "complete" },
      cache:
        t.cacheReportedRequests === 0
          ? null
          : {
              value: t.cacheRead + t.cacheWrite,
              coverage:
                t.cacheReportedRequests === t.requests ? "complete" : "partial",
            },
    };
  }
}

/**
 * Collects group assignments for a batch of usage rows and executes multi-group accumulation
 * in Blood via `aggregateUsageBatch`, returning a fail-fast group lookup.
 */
export class UsageGroupBatch {
  #groupCount = 0;
  readonly #targets: number[] = [];

  createGroup(): number {
    const index = this.#groupCount;
    this.#groupCount += 1;
    return index;
  }

  assign(rowIndex: number, groupIndex: number): void {
    this.#targets.push(rowIndex, groupIndex);
  }

  run(
    rows: readonly RawUsageRow[],
    evaluated: readonly EvaluatedUsage[],
  ): (groupIndex: number) => UsageAccumulator {
    const groupCount = this.#groupCount;
    const totals = new Float64Array(groupCount * ACCUMULATOR_WORDS);
    if (rows.length > 0 && this.#targets.length > 0) {
      aggregateUsageBatch(totals, rows, evaluated, this.#targets);
    }
    return (groupIndex: number): UsageAccumulator => {
      if (groupIndex < 0 || groupIndex >= groupCount) {
        throw new RangeError(
          `Invalid usage group index: ${String(groupIndex)}`,
        );
      }
      return UsageAccumulator.fromValues(
        totals.subarray(
          groupIndex * ACCUMULATOR_WORDS,
          (groupIndex + 1) * ACCUMULATOR_WORDS,
        ),
      );
    };
  }
}

/** Read and aggregate all usage rows for one session using the unified evaluator. */
export function aggregateSessionUsage(
  store: Store,
  sessionId: string,
  pricing: PriceCatalog,
): UsageAccumulator {
  const acc = new UsageAccumulator();
  const rows = store
    .all(
      `SELECT ${RAW_USAGE_COLUMNS} FROM usage WHERE session_id = ?`,
      sessionId,
    )
    .map((raw) => parseRawUsageRow(raw));
  if (rows.length === 0) {
    return acc;
  }
  const evaluated = rows.map((row) => evaluateUsageRow(row, pricing));
  acc.addBatch(rows, evaluated);
  return acc;
}

/** Load all persisted custom model price overrides from SQLite. */
export function loadCustomPrices(store: Store): CustomModelPrice[] {
  const rows = store.all(
    `SELECT provider, model, input, output, cache_read, cache_write, cache_write_1h, updated_at
     FROM usage_custom_price
     ORDER BY model ASC, provider ASC`,
  );
  return rows.map((r) => ({
    provider: String(r.provider ?? ""),
    model: String(r.model ?? ""),
    input: Number(r.input ?? 0),
    output: Number(r.output ?? 0),
    cacheRead: Number(r.cache_read ?? 0),
    cacheWrite: Number(r.cache_write ?? 0),
    cacheWrite1h: Number(r.cache_write_1h ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  }));
}

export function upsertCustomPrice(
  store: Store,
  entry: Omit<CustomModelPrice, "updatedAt">,
  now: number,
): CustomModelPrice {
  const provider = entry.provider.trim().toLowerCase();
  const model = entry.model.trim();
  const saved: CustomModelPrice = {
    provider,
    model,
    input: entry.input,
    output: entry.output,
    cacheRead: entry.cacheRead,
    cacheWrite: entry.cacheWrite,
    cacheWrite1h: entry.cacheWrite1h,
    updatedAt: now,
  };
  store.run(
    `INSERT INTO usage_custom_price
       (provider, model, input, output, cache_read, cache_write, cache_write_1h, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider, model) DO UPDATE SET
       input = excluded.input,
       output = excluded.output,
       cache_read = excluded.cache_read,
       cache_write = excluded.cache_write,
       cache_write_1h = excluded.cache_write_1h,
       updated_at = excluded.updated_at`,
    saved.provider,
    saved.model,
    saved.input,
    saved.output,
    saved.cacheRead,
    saved.cacheWrite,
    saved.cacheWrite1h,
    saved.updatedAt,
  );
  return saved;
}

export function deleteCustomPrice(
  store: Store,
  provider: string,
  model: string,
): boolean {
  const res = store.run(
    "DELETE FROM usage_custom_price WHERE provider = ? AND model = ?",
    provider.trim().toLowerCase(),
    model.trim(),
  );
  return res.changes > 0;
}
