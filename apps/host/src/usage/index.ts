/*
 * Host-side usage aggregation, custom pricing, and retention ledger.
 *
 * Reads the `usage` table through the single shared evaluator (`aggregate.ts`) and publishes:
 * - the `usage` target (`agents`, `days`, `providers`, `models`, `routines`, `hourly`, `since`,
 *   `customPrices`, `pricing`),
 * - `usage.refreshPricing` to refresh the models.dev catalog on demand (immediately re-pricing
 *   historical rows on read),
 * - `usage.setCustomPrice` / `usage.deleteCustomPrice` to manage host-persisted custom model rates,
 * - per-conversation totals with per-member breakdown (`conversation(id)`),
 * - periodic 90-day retention pruning (`prune()`).
 */
import {
  USAGE_WINDOWS,
  type AgentUsage,
  type ConversationUsage,
  type CustomModelPrice,
  type DayUsage,
  type ModelUsage,
  type ProviderUsage,
  type RoutineUsage,
  type UsageHourBucket,
  type UsagePricingStatus,
  type UsageTotals,
  type UsageWindow,
} from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Store } from "@yuki/host-core/store";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import {
  deleteCustomPrice,
  emptyUsageTotals,
  evaluateUsageRow,
  loadCustomPrices,
  parseRawUsageRow,
  RAW_USAGE_COLUMNS,
  upsertCustomPrice,
  UsageAccumulator,
  type RawUsageRow,
} from "./aggregate";
import type { PriceCatalog, RefreshResult } from "./pricing";

export const RETENTION_DAYS = 90;
export const RETENTION_MS = RETENTION_DAYS * 86_400_000;

/** Hourly buckets published on the `usage` target: 65 days covers 30d + 30d prior + TZ offsets. */
export const HOURLY_WINDOW_DAYS = 65;
export const HOURLY_WINDOW_MS = HOURLY_WINDOW_DAYS * 86_400_000;

const WINDOW_MS: Readonly<Record<UsageWindow, number>> = {
  "5h": 5 * 3_600_000,
  "24h": 24 * 3_600_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

function emptyWindows(): Record<UsageWindow, UsageTotals> {
  return {
    "5h": emptyUsageTotals(),
    "24h": emptyUsageTotals(),
    "7d": emptyUsageTotals(),
    "30d": emptyUsageTotals(),
  };
}

function utcDayOf(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function finiteNonNegative(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Refusal(
      "invalid_price",
      `${name} must be a non-negative number`,
      { field: name },
    );
  }
  return value;
}

export class UsageLedger {
  readonly #store: Store;
  readonly #pricing: PriceCatalog;
  readonly #now: () => number;
  readonly #onPricingChange: (() => void) | undefined;

  constructor(
    store: Store,
    options: {
      pricing: PriceCatalog;
      now?: (() => number) | undefined;
      /** Called after catalog refresh or custom price edits so task/chat/session views re-push. */
      onPricingChange?: (() => void) | undefined;
    },
  ) {
    this.#store = store;
    this.#pricing = options.pricing;
    this.#now = options.now ?? Date.now;
    this.#onPricingChange = options.onPricingChange;
    this.reloadCustomPrices();
  }

  get pricing(): PriceCatalog {
    return this.#pricing;
  }

  /** Sync persisted custom prices from SQLite into the live `PriceCatalog`. */
  reloadCustomPrices(): CustomModelPrice[] {
    const list = loadCustomPrices(this.#store);
    this.#pricing.setCustomPrices(list);
    return list;
  }

  customPrices(): CustomModelPrice[] {
    return this.#pricing.customPrices();
  }

  setCustomPrice(input: {
    provider?: string | undefined;
    model: string;
    input: number;
    output: number;
    cacheRead?: number | undefined;
    cacheWrite?: number | undefined;
    cacheWrite1h?: number | undefined;
  }): CustomModelPrice {
    const model = input.model.trim();
    if (model === "") {
      throw new Refusal("invalid_model", "model must not be empty");
    }
    const provider = (input.provider ?? "").trim().toLowerCase();
    const saved = upsertCustomPrice(
      this.#store,
      {
        provider,
        model,
        input: finiteNonNegative(input.input, "input"),
        output: finiteNonNegative(input.output, "output"),
        cacheRead:
          input.cacheRead === undefined
            ? 0
            : finiteNonNegative(input.cacheRead, "cacheRead"),
        cacheWrite:
          input.cacheWrite === undefined
            ? 0
            : finiteNonNegative(input.cacheWrite, "cacheWrite"),
        cacheWrite1h:
          input.cacheWrite1h === undefined
            ? 0
            : finiteNonNegative(input.cacheWrite1h, "cacheWrite1h"),
      },
      this.#now(),
    );
    this.reloadCustomPrices();
    this.#onPricingChange?.();
    return saved;
  }

  deleteCustomPrice(provider: string, model: string): boolean {
    const removed = deleteCustomPrice(this.#store, provider, model);
    if (removed) {
      this.reloadCustomPrices();
      this.#onPricingChange?.();
    }
    return removed;
  }

  pricingStatus(): UsagePricingStatus {
    return {
      models: this.#pricing.modelCount,
      updatedAt: this.#pricing.updatedAt,
      customCount: this.#pricing.customCount,
    };
  }

  /** Earliest recorded usage timestamp in epoch ms, or null when no usage exists yet. */
  since(): number | null {
    const row = this.#store.get("SELECT MIN(at) AS first_at FROM usage");
    return typeof row?.first_at === "number" ? row.first_at : null;
  }

  /** Delete usage rows older than 90 days. */
  prune(now = this.#now()): number {
    const cutoff = now - RETENTION_MS;
    return this.#store.run("DELETE FROM usage WHERE at < ?", cutoff).changes;
  }

  #rowsSince(sinceMs: number): RawUsageRow[] {
    const rows = this.#store.all(
      `SELECT ${RAW_USAGE_COLUMNS} FROM usage WHERE at >= ? ORDER BY at ASC, id ASC`,
      sinceMs,
    );
    return rows.map(parseRawUsageRow);
  }

  /**
   * UTC hourly buckets `(hour, agentId, provider, model)` over the last 65 days so clients can
   * slice days in the viewer's local timezone and compute same-basis period-over-period changes.
   */
  hourly(now = this.#now()): UsageHourBucket[] {
    return this.#hourly(this.#rowsSince(now - HOURLY_WINDOW_MS));
  }

  #hourly(rows: readonly RawUsageRow[]): UsageHourBucket[] {
    const buckets = new Map<
      string,
      {
        hour: number;
        agentId: string | null;
        provider: string;
        model: string;
        acc: UsageAccumulator;
      }
    >();

    for (const row of rows) {
      const hour = Math.floor(row.at / 3_600_000) * 3_600_000;
      const key = `${hour}\u0000${row.agentId ?? ""}\u0000${row.agentId === null ? "0" : "1"}\u0000${row.provider}\u0000${row.model}`;
      let entry = buckets.get(key);
      if (entry === undefined) {
        entry = {
          hour,
          agentId: row.agentId,
          provider: row.provider,
          model: row.model,
          acc: new UsageAccumulator(),
        };
        buckets.set(key, entry);
      }
      entry.acc.add(row, evaluateUsageRow(row, this.#pricing));
    }

    return [...buckets.values()]
      .sort((a, b) => a.hour - b.hour)
      .map((entry) =>
        entry.acc.toHourBucket(
          entry.hour,
          entry.agentId,
          entry.provider,
          entry.model,
        ),
      );
  }

  /** Rolling windows + per-model breakdown for every agent with rows in the 30-day window. */
  agents(now = this.#now()): AgentUsage[] {
    return this.#agents(this.#rowsSince(now - WINDOW_MS["30d"]), now);
  }

  #agents(rows: readonly RawUsageRow[], now: number): AgentUsage[] {
    interface AgentBuild {
      agentId: string | null;
      windows: Record<UsageWindow, UsageAccumulator>;
      models: Map<
        string,
        { provider: string; model: string; acc: UsageAccumulator }
      >;
    }
    const byAgent = new Map<string, AgentBuild>();
    const ensure = (agentId: string | null): AgentBuild => {
      const k = agentId === null ? "\u0000null" : agentId;
      let entry = byAgent.get(k);
      if (entry === undefined) {
        entry = {
          agentId,
          windows: {
            "5h": new UsageAccumulator(),
            "24h": new UsageAccumulator(),
            "7d": new UsageAccumulator(),
            "30d": new UsageAccumulator(),
          },
          models: new Map(),
        };
        byAgent.set(k, entry);
      }
      return entry;
    };

    for (const row of rows) {
      const evaluated = evaluateUsageRow(row, this.#pricing);
      const entry = ensure(row.agentId);
      for (const win of USAGE_WINDOWS) {
        if (row.at >= now - WINDOW_MS[win]) {
          entry.windows[win].add(row, evaluated);
        }
      }
      const mk = `${row.provider}\u0000${row.model}`;
      let m = entry.models.get(mk);
      if (m === undefined) {
        m = {
          provider: row.provider,
          model: row.model,
          acc: new UsageAccumulator(),
        };
        entry.models.set(mk, m);
      }
      m.acc.add(row, evaluated);
    }

    return [...byAgent.values()]
      .map((entry): AgentUsage => {
        const windows = emptyWindows();
        for (const win of USAGE_WINDOWS) {
          windows[win] = entry.windows[win].toUsageTotals();
        }
        const models: ModelUsage[] = [...entry.models.values()]
          .map((m) => ({
            provider: m.provider,
            model: m.model,
            ...m.acc.toUsageTotals(),
          }))
          .sort((a, b) => b.total - a.total);
        return { agentId: entry.agentId, windows, models };
      })
      .sort((a, b) => b.windows["30d"].total - a.windows["30d"].total);
  }

  /** Daily totals in UTC (`YYYY-MM-DD`), oldest first, over the 30-day window (backwards-compat). */
  days(now = this.#now()): DayUsage[] {
    return this.#days(this.#rowsSince(now - WINDOW_MS["30d"]));
  }

  #days(rows: readonly RawUsageRow[]): DayUsage[] {
    const byDay = new Map<string, UsageAccumulator>();
    for (const row of rows) {
      const day = utcDayOf(row.at);
      let acc = byDay.get(day);
      if (acc === undefined) {
        acc = new UsageAccumulator();
        byDay.set(day, acc);
      }
      acc.add(row, evaluateUsageRow(row, this.#pricing));
    }
    return [...byDay.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, acc]) => ({ day, ...acc.toUsageTotals() }));
  }

  /** Rolling windows by provider/runtime over the 30-day window. */
  providers(now = this.#now()): ProviderUsage[] {
    return this.#providers(this.#rowsSince(now - WINDOW_MS["30d"]), now);
  }

  #providers(rows: readonly RawUsageRow[], now: number): ProviderUsage[] {
    const byProvider = new Map<string, Record<UsageWindow, UsageAccumulator>>();
    const ensure = (
      provider: string,
    ): Record<"5h" | "24h" | "7d" | "30d", UsageAccumulator> => {
      let entry = byProvider.get(provider);
      if (entry === undefined) {
        entry = {
          "5h": new UsageAccumulator(),
          "24h": new UsageAccumulator(),
          "7d": new UsageAccumulator(),
          "30d": new UsageAccumulator(),
        };
        byProvider.set(provider, entry);
      }
      return entry;
    };

    for (const row of rows) {
      const evaluated = evaluateUsageRow(row, this.#pricing);
      const entry = ensure(row.provider);
      for (const win of USAGE_WINDOWS) {
        if (row.at >= now - WINDOW_MS[win]) {
          entry[win].add(row, evaluated);
        }
      }
    }

    return [...byProvider.entries()]
      .map(([provider, wins]): ProviderUsage => {
        const windows = emptyWindows();
        for (const win of USAGE_WINDOWS) {
          windows[win] = wins[win].toUsageTotals();
        }
        return { provider, windows };
      })
      .sort((a, b) => b.windows["30d"].total - a.windows["30d"].total);
  }

  /** Per-model totals over the 30-day window, most tokens first. */
  models(now = this.#now()): ModelUsage[] {
    return this.#models(this.#rowsSince(now - WINDOW_MS["30d"]));
  }

  #models(rows: readonly RawUsageRow[]): ModelUsage[] {
    const byModel = new Map<
      string,
      { provider: string; model: string; acc: UsageAccumulator }
    >();
    for (const row of rows) {
      const mk = `${row.provider}\u0000${row.model}`;
      let entry = byModel.get(mk);
      if (entry === undefined) {
        entry = {
          provider: row.provider,
          model: row.model,
          acc: new UsageAccumulator(),
        };
        byModel.set(mk, entry);
      }
      entry.acc.add(row, evaluateUsageRow(row, this.#pricing));
    }
    return [...byModel.values()]
      .map((entry) => ({
        provider: entry.provider,
        model: entry.model,
        ...entry.acc.toUsageTotals(),
      }))
      .sort((a, b) => b.total - a.total);
  }

  routines(): RoutineUsage[] {
    return [];
  }

  /**
   * Aggregated usage for one conversation (direct or group chat), including per-member breakdown.
   * Returns null when no usage rows exist for this conversation.
   */
  conversation(conversationId: string): ConversationUsage | null {
    const rows = this.#store
      .all(
        `SELECT ${RAW_USAGE_COLUMNS} FROM usage WHERE conversation_id = ? ORDER BY at ASC, id ASC`,
        conversationId,
      )
      .map(parseRawUsageRow);
    if (rows.length === 0) {
      return null;
    }

    const totalAcc = new UsageAccumulator();
    const byMember = new Map<
      string,
      { agentId: string | null; acc: UsageAccumulator }
    >();

    for (const row of rows) {
      const evaluated = evaluateUsageRow(row, this.#pricing);
      totalAcc.add(row, evaluated);
      const mk = row.agentId === null ? "\u0000null" : row.agentId;
      let member = byMember.get(mk);
      if (member === undefined) {
        member = { agentId: row.agentId, acc: new UsageAccumulator() };
        byMember.set(mk, member);
      }
      member.acc.add(row, evaluated);
    }

    const members = [...byMember.values()]
      .map((m) => m.acc.toConversationMemberUsage(m.agentId))
      .sort((a, b) => b.total - a.total);
    return totalAcc.toConversationUsage(conversationId, members);
  }

  /** Include only matches for models the ranking can display in this snapshot. */
  #pricesFor(hourly: readonly UsageHourBucket[]): CustomModelPrice[] {
    const prices = this.customPrices();
    if (prices.length === 0) {
      return prices;
    }
    for (const price of prices) {
      price.appliesTo = [];
    }
    const seen = new Set<string>();
    for (const { provider, model } of hourly) {
      const key = `${provider}\u0000${model}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const index = this.#pricing.customPriceIndex(provider, model);
      if (index !== undefined) {
        prices[index]?.appliesTo?.push({ provider, model });
      }
    }
    return prices;
  }

  /** Publish the `usage` target and actions on `wire`. Returns a teardown function. */
  register(wire: Wire, options?: { timer?: boolean | undefined }): () => void {
    const offs: Array<() => void> = [
      publish(wire, "usage", () => {
        const now = this.#now();
        const hourlyRows = this.#rowsSince(now - HOURLY_WINDOW_MS);
        const hourly = this.#hourly(hourlyRows);
        const cutoff = now - WINDOW_MS["30d"];
        const recent = hourlyRows.filter((row) => row.at >= cutoff);
        return {
          agents: () => this.#agents(recent, now),
          days: () => this.#days(recent),
          providers: () => this.#providers(recent, now),
          models: () => this.#models(recent),
          routines: () => this.routines(),
          hourly: () => hourly,
          since: () => this.since(),
          customPrices: () => this.#pricesFor(hourly),
          pricing: () => this.pricingStatus(),
        };
      }),
      op(wire, "usage", "refreshPricing", async (): Promise<RefreshResult> => {
        const res = await this.#pricing.refresh(fetch, this.#now);
        wire.pushNow("usage");
        if (res.ok) {
          this.#onPricingChange?.();
        }
        return res;
      }),
      op(wire, "usage", "setCustomPrice", (args): CustomModelPrice => {
        const model = args.optionalString("model") ?? "";
        const provider = args.optionalString("provider") ?? "";
        const input = args.raw("input");
        const output = args.raw("output");
        const cacheRead = args.raw("cacheRead");
        const cacheWrite = args.raw("cacheWrite");
        const cacheWrite1h = args.raw("cacheWrite1h");
        const saved = this.setCustomPrice({
          provider,
          model,
          input: finiteNonNegative(input, "input"),
          output: finiteNonNegative(output, "output"),
          cacheRead:
            cacheRead === undefined
              ? 0
              : finiteNonNegative(cacheRead, "cacheRead"),
          cacheWrite:
            cacheWrite === undefined
              ? 0
              : finiteNonNegative(cacheWrite, "cacheWrite"),
          cacheWrite1h:
            cacheWrite1h === undefined
              ? 0
              : finiteNonNegative(cacheWrite1h, "cacheWrite1h"),
        });
        wire.pushNow("usage");
        return saved;
      }),
      op(wire, "usage", "deleteCustomPrice", (args): { removed: boolean } => {
        const provider = args.optionalString("provider") ?? "";
        const model = args.optionalString("model") ?? "";
        if (model.trim() === "") {
          throw new Refusal("invalid_model", "model must not be empty");
        }
        const removed = this.deleteCustomPrice(provider, model);
        if (removed) {
          wire.pushNow("usage");
        }
        return { removed };
      }),
    ];

    let pruneTimer: ReturnType<typeof setInterval> | undefined;
    if (options?.timer !== false) {
      // Prune once on startup, then every hour.
      this.prune();
      pruneTimer = setInterval(
        () => {
          if (this.prune() > 0) {
            wire.pushNow("usage");
          }
        },
        60 * 60 * 1000,
      );
      pruneTimer.unref();
    }

    return () => {
      if (pruneTimer !== undefined) {
        clearInterval(pruneTimer);
      }
      for (const off of offs) {
        off();
      }
    };
  }
}
