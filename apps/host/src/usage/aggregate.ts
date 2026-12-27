/*
 * Single host-side usage evaluation and aggregation layer.
 *
 * Shared by `UsageLedger`, `tasks/usage.ts`, and `Sessions.usage/spend` so every surface applies
 * the exact same read-time pricing (authoritative `provider_cost` > user custom override >
 * normalized catalog match), cache-reporting exclusion rules, and null-vs-zero semantics.
 */
import type {
  ConversationMemberUsage,
  ConversationUsage,
  CustomModelPrice,
  MemberSpend,
  TaskTokenTotals,
  Usage,
  UsageHourBucket,
  UsageTotals,
} from "@yuki/client-contracts";
import type { Row, Store } from "@yuki/host-core/store";
import { emptyUsage } from "../sessions/fold";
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
    unpriced: 0,
    unpricedTokens: 0,
    cacheReportedRequests: 0,
    cacheReportedPrompt: 0,
    cacheReportedRead: 0,
    cacheSavings: 0,
  };
}

export class UsageAccumulator {
  requests = 0;
  estimated = 0;
  childTokens = 0;
  childCost = 0;
  childRequests = 0;
  childUnpriced = 0;
  failed = 0;
  input = 0;
  output = 0;
  cacheRead = 0;
  cacheWrite = 0;
  cacheWrite1h = 0;
  reasoning = 0;
  hasReasoning = false;
  total = 0;
  cost = 0;
  providerCost = 0;
  pricedRequests = 0;
  unpriced = 0;
  unpricedTokens = 0;
  cacheReportedRequests = 0;
  cacheReportedPrompt = 0;
  cacheReportedRead = 0;
  cacheSavings = 0;

  add(row: RawUsageRow, evaluated: EvaluatedUsage): void {
    this.requests += 1;
    if (
      row.source === "legacy" ||
      row.source === "delta" ||
      row.source === "live"
    ) {
      this.estimated++;
    }
    if (row.parent !== null && row.parent !== "") {
      this.childTokens += row.total;
      this.childRequests++;
      if (evaluated.priceKnown) {
        this.childCost += evaluated.cost;
      } else {
        this.childUnpriced++;
      }
    }
    if (row.status === "error") {
      this.failed += 1;
    }
    this.input += row.input;
    this.output += row.output;
    this.cacheRead += row.cacheRead;
    this.cacheWrite += row.cacheWrite;
    this.cacheWrite1h += Math.max(0, row.cacheWrite1h ?? 0);
    if (row.reasoning !== null) {
      this.reasoning += row.reasoning;
      this.hasReasoning = true;
    }
    this.total += row.total;
    if (evaluated.priceKnown) {
      this.pricedRequests += 1;
      this.cost += evaluated.cost;
      this.providerCost += evaluated.providerCost;
      this.cacheSavings += evaluated.cacheSavings;
    } else {
      this.unpriced += 1;
      this.unpricedTokens += row.total;
    }
    if (row.cacheReported) {
      this.cacheReportedRequests += 1;
      this.cacheReportedPrompt += row.input + row.cacheRead + row.cacheWrite;
      this.cacheReportedRead += row.cacheRead;
    }
  }

  toUsageTotals(): UsageTotals {
    return {
      requests: this.requests,
      failed: this.failed,
      input: this.input,
      output: this.output,
      cacheRead: this.cacheRead,
      cacheWrite: this.cacheWrite,
      cacheWrite1h: this.cacheWrite1h,
      reasoning: this.reasoning,
      total: this.total,
      cost: this.cost,
      providerCost: this.providerCost,
      unpriced: this.unpriced,
      unpricedTokens: this.unpricedTokens,
      cacheReportedRequests: this.cacheReportedRequests,
      cacheReportedPrompt: this.cacheReportedPrompt,
      cacheReportedRead: this.cacheReportedRead,
      cacheSavings: this.cacheSavings,
    };
  }

  toHourBucket(
    hour: number,
    agentId: string | null,
    provider: string,
    model: string,
  ): UsageHourBucket {
    return {
      hour,
      agentId,
      provider,
      model,
      requests: this.requests,
      failed: this.failed,
      input: this.input,
      output: this.output,
      cacheRead: this.cacheRead,
      cacheWrite: this.cacheWrite,
      cacheWrite1h: this.cacheWrite1h,
      reasoning: this.reasoning,
      total: this.total,
      cacheReportedRequests: this.cacheReportedRequests,
      cacheReportedPrompt: this.cacheReportedPrompt,
      cacheReportedRead: this.cacheReportedRead,
      cost: this.cost,
      providerCost: this.providerCost,
      unpriced: this.unpriced,
      unpricedTokens: this.unpricedTokens,
      cacheSavings: this.cacheSavings,
    };
  }

  toTaskTokenTotals(): TaskTokenTotals | null {
    if (this.requests === 0) {
      return null;
    }
    return {
      requests: this.requests,
      estimatedRequests: this.estimated,
      childRequests: this.childRequests,
      childTokens: this.childTokens,
      childCost:
        this.childRequests > this.childUnpriced ? this.childCost : null,
      childUnpriced: this.childUnpriced,
      input: this.input,
      output: this.output,
      cacheRead: this.cacheRead,
      cacheWrite: this.cacheWrite,
      cacheWrite1h: this.cacheWrite1h,
      reasoning: this.hasReasoning ? this.reasoning : null,
      total: this.total,
      cost: this.pricedRequests > 0 ? this.cost : null,
      providerCost: this.providerCost,
      unpriced: this.unpriced,
      unpricedTokens: this.unpricedTokens,
      cacheReportedPrompt: this.cacheReportedPrompt,
      cacheReportedRead: this.cacheReportedRead,
      cacheSavings: this.cacheSavings,
    };
  }

  toConversationMemberUsage(agentId: string | null): ConversationMemberUsage {
    return {
      agentId,
      requests: this.requests,
      input: this.input,
      output: this.output,
      cacheRead: this.cacheRead,
      cacheWrite: this.cacheWrite,
      cacheWrite1h: this.cacheWrite1h,
      reasoning: this.hasReasoning ? this.reasoning : null,
      total: this.total,
      cost: this.pricedRequests > 0 ? this.cost : null,
      providerCost: this.providerCost,
      unpriced: this.unpriced,
      unpricedTokens: this.unpricedTokens,
      cacheReportedPrompt: this.cacheReportedPrompt,
      cacheReportedRead: this.cacheReportedRead,
      cacheSavings: this.cacheSavings,
    };
  }

  toConversationUsage(
    conversationId: string,
    members: ConversationMemberUsage[],
  ): ConversationUsage | null {
    if (this.requests === 0) {
      return null;
    }
    return {
      conversationId,
      requests: this.requests,
      input: this.input,
      output: this.output,
      cacheRead: this.cacheRead,
      cacheWrite: this.cacheWrite,
      cacheWrite1h: this.cacheWrite1h,
      reasoning: this.hasReasoning ? this.reasoning : null,
      total: this.total,
      cost: this.pricedRequests > 0 ? this.cost : null,
      providerCost: this.providerCost,
      unpriced: this.unpriced,
      unpricedTokens: this.unpricedTokens,
      cacheReportedPrompt: this.cacheReportedPrompt,
      cacheReportedRead: this.cacheReportedRead,
      cacheSavings: this.cacheSavings,
      members,
    };
  }

  toSessionUsage(): Usage {
    return {
      ...emptyUsage(),
      input: this.input,
      output: this.output,
      cacheRead: this.cacheRead,
      cacheWrite: this.cacheWrite,
      ...(this.hasReasoning ? { reasoning: this.reasoning } : {}),
      totalTokens:
        this.total ||
        this.input + this.output + this.cacheRead + this.cacheWrite,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: this.cost,
      },
    };
  }

  toMemberSpend(): MemberSpend {
    if (this.requests === 0) {
      return { input: null, output: null, cache: null };
    }
    return {
      input: { value: this.input, coverage: "complete" },
      output: { value: this.output, coverage: "complete" },
      cache:
        this.cacheReportedRequests === 0
          ? null
          : {
              value: this.cacheRead + this.cacheWrite,
              coverage:
                this.cacheReportedRequests === this.requests
                  ? "complete"
                  : "partial",
            },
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
  const rows = store.all(
    `SELECT ${RAW_USAGE_COLUMNS} FROM usage WHERE session_id = ?`,
    sessionId,
  );
  for (const raw of rows) {
    const row = parseRawUsageRow(raw);
    acc.add(row, evaluateUsageRow(row, pricing));
  }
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
