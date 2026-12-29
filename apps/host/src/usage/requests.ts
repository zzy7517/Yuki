import type { NativeUsage } from "@yuki/runtimes";
import type { Usage } from "@yuki/client-contracts";
import type { Store } from "@yuki/host-core/store";
import { usageBetween, type UsageDelta } from "./counters";
import type { PriceCatalog } from "./pricing";
import {
  parseRawUsageRow,
  RAW_USAGE_COLUMNS,
  type RawUsageRow,
} from "./aggregate";

/**
 * Ownership and attribution fields needed to record a usage row.
 * Chat attribution (`conversationId`) is resolved on the session side before calling into usage.
 */
export interface UsageAttribution {
  readonly sessionId: string;
  readonly agentId: string;
  readonly conversationId: string | null;
  readonly taskId: string | null;
  readonly provider: string;
  readonly nativeRoot: string | null;
}

/** Attribution fields needed to reconcile native per-request logs against live/legacy rows. */
export interface ReconcileAttribution extends UsageAttribution {
  readonly model: string | null;
}

export type UsageCharge = Omit<UsageDelta, "seq"> & {
  key: string;
  source: NativeUsage["source"] | "live";
  runId: string | null;
  status?: string;
  error?: string | null;
  providerCost?: number | null;
};

/**
 * Only a single native/live request row represents an exact API request boundary that can
 * trigger long-context pricing tiers. Cumulative `"delta"` gaps and `"legacy"` remainders split
 * from an aggregate fallback row cannot prove a single long-context call.
 */
function isRequestBoundary(source: UsageCharge["source"] | "legacy"): boolean {
  return source !== "delta" && source !== "legacy";
}

export function charge(
  store: Store,
  pricing: PriceCatalog,
  owner: UsageAttribution,
  entry: UsageCharge,
): number {
  const u = entry.usage;
  const providerCost =
    entry.providerCost ?? (u.cost.total > 0 ? u.cost.total : null);
  const priced = pricing.price(
    owner.provider,
    entry.model,
    { ...u, cacheWrite1h: entry.cacheWrite1h ?? undefined },
    providerCost ?? undefined,
    isRequestBoundary(entry.source),
  );
  return store.run(
    `INSERT INTO usage (at, session_id, agent_id, conversation_id, task_id, task_run_id,
    provider, model, input, output, cache_read, cache_write, cache_write_1h, reasoning, total, cache_reported,
    cost, price_known, provider_cost, status, error, native_root, thread_id, parent_thread_id, turn_id,request_key,usage_source)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(session_id,native_root,thread_id,request_key) DO NOTHING`,
    entry.at,
    owner.sessionId,
    owner.agentId,
    owner.conversationId,
    owner.taskId,
    entry.runId,
    owner.provider,
    entry.model,
    u.input,
    u.output,
    u.cacheRead,
    u.cacheWrite,
    entry.cacheWrite1h,
    u.reasoning ?? null,
    u.totalTokens,
    Number(entry.cacheReported),
    priced.cost,
    Number(priced.priceKnown),
    providerCost,
    entry.status ?? "ok",
    entry.error ?? null,
    owner.nativeRoot,
    entry.thread,
    entry.parent,
    entry.turn,
    entry.key,
    entry.source,
  ).changes;
}

function sameTokens(a: ReturnType<typeof parseRawUsageRow>, b: Usage): boolean {
  return (
    a.output === b.output &&
    a.total === b.totalTokens &&
    (!a.cacheReported ||
      (a.cacheRead === b.cacheRead && a.cacheWrite === b.cacheWrite))
  );
}

const identity = (thread: string, key: string): string =>
  JSON.stringify([thread, key]);

// Reconcile in a single SQLite transaction. Each new identity consumes at
// most one live observation. Missing files never invalidate prior evidence.
// An old merged row can cover several requests: keep its unobserved remainder.
export function reconcileRequests(
  store: Store,
  pricing: PriceCatalog,
  owner: ReconcileAttribution,
  batch: readonly NativeUsage[],
  runId: string | null,
): number {
  if (
    batch.length === 0 ||
    owner.nativeRoot === null ||
    owner.nativeRoot === ""
  ) {
    return 0;
  }
  return store.transaction(() => {
    const rows = store
      .all(
        `SELECT ${RAW_USAGE_COLUMNS} FROM usage WHERE session_id = ?
      AND (native_root = ? OR native_root IS NULL) ORDER BY id`,
        owner.sessionId,
        owner.nativeRoot,
      )
      .map(parseRawUsageRow);
    const known = new Map(
      rows
        .filter((r) => r.requestKey && r.thread)
        .map((r) => [identity(r.thread!, r.requestKey!), r]),
    );
    const fallback = rows.filter(
      (r) =>
        r.source === "legacy" || r.source === "live" || r.source === "delta",
    );
    const owners = new Map(
      store
        .all(
          "SELECT thread_id,turn_id,task_run_id FROM usage_turn WHERE session_id=?",
          owner.sessionId,
        )
        .map((r) => [
          identity(String(r.thread_id), String(r.turn_id)),
          String(r.task_run_id),
        ]),
    );
    const runs = store.all(
      "SELECT id,COALESCE(started_at,created_at) AS start,finished_at FROM task_run WHERE session_id = ? ORDER BY created_at",
      owner.sessionId,
    );
    let added = 0;
    // Reserve exact matches first so a missing response can never eat a
    // larger live observation belonging to another request in the same turn.
    const eligible = (request: NativeUsage): RawUsageRow[] =>
      fallback.filter(
        (r) =>
          (r.thread ?? owner.nativeRoot) === request.thread &&
          (request.turn === null ||
            request.turn === "" ||
            r.turn === null ||
            r.turn === "" ||
            request.turn === r.turn),
      );
    const fresh = batch.filter((r) => !known.has(identity(r.thread, r.key)));
    const exactMatches = new Map<NativeUsage, (typeof rows)[number]>();
    const reserved = new Set<number>();
    for (const request of fresh) {
      const checkpoint =
        request.checkpoint &&
        known.get(identity(request.thread, request.checkpoint));
      const usage = usageBetween(undefined, request.tokens);
      const exact =
        checkpoint ||
        eligible(request).find(
          (r) => !reserved.has(r.id) && sameTokens(r, usage),
        );
      if (exact) {
        exactMatches.set(request, exact);
        reserved.add(exact.id);
      }
    }
    for (const request of fresh) {
      const { key, thread, turn, parent, tokens, at, source } = request;
      const usage = usageBetween(undefined, tokens);
      const candidates = eligible(request).filter((r) => !reserved.has(r.id));
      const match =
        exactMatches.get(request) ??
        candidates.find((r) => sameTokens(r, usage)) ??
        candidates.find(
          (r) =>
            (r.source !== "live" || (turn && turn === r.turn)) &&
            r.providerCost === null &&
            r.total > usage.totalTokens &&
            r.input >= usage.input &&
            r.cacheRead >= usage.cacheRead &&
            r.cacheWrite >= usage.cacheWrite &&
            r.output >= usage.output,
        );
      // Provider totals cannot safely be prorated across unknown request boundaries.
      if (
        !match &&
        candidates.some(
          (r) => r.providerCost !== null && r.total >= usage.totalTokens,
        )
      ) {
        continue;
      }
      const ownerRunId =
        (turn && owners.get(identity(thread, turn))) ??
        match?.taskRunId ??
        runs.find(
          (r) =>
            Number(r.start) <= at &&
            (r.finished_at === null || Number(r.finished_at) >= at),
        )?.id ??
        runId;
      const providerCost = match?.providerCost;
      const status = match?.status;
      const error = match?.error;
      const inserted = charge(store, pricing, owner, {
        key,
        thread,
        parent,
        turn,
        source,
        usage,
        at,
        model:
          request.model ??
          match?.model ??
          (parent !== null && parent !== "" ? "" : (owner.model ?? "")),
        runId: typeof ownerRunId === "string" ? ownerRunId : null,
        cacheReported:
          tokens.cacheRead !== undefined || tokens.cacheWrite !== undefined,
        cacheWrite1h: match?.cacheWrite1h ?? null,
        ...(providerCost !== undefined ? { providerCost } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(error !== undefined ? { error } : {}),
      });
      if (!inserted) {
        continue;
      }
      added++;
      if (!match) {
        continue;
      }
      if (match.total === usage.totalTokens) {
        store.run("DELETE FROM usage WHERE id=?", match.id);
        const i = fallback.indexOf(match);
        if (i !== -1) {
          fallback.splice(i, 1);
        }
      } else {
        const rest = {
          ...match,
          input: match.input - usage.input,
          output: match.output - usage.output,
          cacheRead: match.cacheRead - usage.cacheRead,
          cacheWrite: match.cacheWrite - usage.cacheWrite,
          total: match.total - usage.totalTokens,
          reasoning:
            match.reasoning === null
              ? null
              : Math.max(0, match.reasoning - (usage.reasoning ?? 0)),
        };
        const price = pricing.price(
          rest.provider,
          rest.model,
          {
            ...rest,
            reasoning: rest.reasoning ?? undefined,
            cacheWrite1h: rest.cacheWrite1h ?? undefined,
          },
          undefined,
          isRequestBoundary("legacy"),
        );
        store.run(
          `UPDATE usage SET input=?,output=?,cache_read=?,cache_write=?,total=?,reasoning=?,cost=?,price_known=?,usage_source='legacy' WHERE id=?`,
          rest.input,
          rest.output,
          rest.cacheRead,
          rest.cacheWrite,
          rest.total,
          rest.reasoning,
          price.cost,
          Number(price.priceKnown),
          rest.id,
        );
        fallback[fallback.indexOf(match)] = rest;
      }
    }
    return added;
  });
}
