import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { Store } from "@yuki/host-core/store";
import { computeTaskUsage, computeTaskUsageBrief } from "../src/tasks/usage";
import { RETENTION_DAYS, UsageLedger } from "../src/usage";
import { parseModelsDevApi, PriceCatalog } from "../src/usage/pricing";

function openTestStore(): { store: Store; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "yuki-usage-ledger-"));
  const db = openDatabase(join(dir, "test.sqlite"));
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  return {
    store: new Store(db),
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("UsageLedger and task usage queries", () => {
  it("aggregates agents, days, hourly buckets, providers, models, and conversations with member breakdown", () => {
    const { store, cleanup } = openTestStore();
    try {
      const now = Date.UTC(2026, 11, 12, 12, 30, 0);
      const pricing = new PriceCatalog({
        catalog: parseModelsDevApi({
          anthropic: {
            models: {
              "claude-opus-5": {
                id: "claude-opus-5",
                cost: {
                  input: 5,
                  output: 25,
                  cache_read: 0.5,
                  cache_write: 6.25,
                },
              },
            },
          },
        }),
      });
      const ledger = new UsageLedger(store, { pricing, now: () => now });

      const insert = (
        at: number,
        agentId: string | null,
        convId: string | null,
        provider: string,
        model: string,
        input: number,
        output: number,
        cacheRead: number,
        cacheWrite: number,
        cacheReported: number,
        status: "ok" | "error" | "aborted" = "ok",
        providerCost: number | null = null,
      ) => {
        store.run(
          `INSERT INTO usage (at, session_id, agent_id, conversation_id, provider, model,
            input, output, cache_read, cache_write, reasoning, total, cache_reported, cost, price_known, provider_cost, status)
           VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, 0, ?, ?)`,
          at,
          agentId,
          convId,
          provider,
          model,
          input,
          output,
          cacheRead,
          cacheWrite,
          input + output + cacheRead + cacheWrite,
          cacheReported,
          providerCost,
          status,
        );
      };

      // Row 1: 2h ago (priced via catalog, cache_reported = 1)
      insert(
        now - 2 * 3_600_000,
        "agent-1",
        "conv-1",
        "claude",
        "claude-opus-5",
        10_000,
        2000,
        5000,
        1000,
        1,
      );
      // Row 2: 3d ago (unpriced, cache_reported = 0)
      insert(
        now - 3 * 86_400_000,
        "agent-1",
        "conv-1",
        "codex",
        "unknown-model",
        4000,
        1000,
        0,
        0,
        0,
      );
      // Row 3: 10d ago (priced via catalog, error)
      insert(
        now - 10 * 86_400_000,
        "agent-2",
        "conv-2",
        "claude",
        "claude-opus-5",
        20_000,
        4000,
        0,
        0,
        1,
        "error",
      );
      // Row 4: 1h ago in conv-1 by agent-2 with authoritative provider_cost
      insert(
        now - 3_600_000,
        "agent-2",
        "conv-1",
        "custom",
        "unknown-gateway-model",
        2000,
        500,
        0,
        0,
        0,
        "ok",
        0.042,
      );

      const agents = ledger.agents(now);
      expect(agents).toHaveLength(2);
      const a1 = expectPresent(agents.find((a) => a.agentId === "agent-1"));
      expect(a1.windows["5h"].total).toBe(18_000);
      expect(a1.windows["5h"].unpriced).toBe(0);
      expect(a1.windows["7d"].total).toBe(23_000);
      expect(a1.windows["7d"].unpriced).toBe(1);
      expect(a1.windows["7d"].unpricedTokens).toBe(5000);
      // Live-evaluated cost = (10k*5 + 2k*25 + 5k*0.5 + 1k*6.25)/1e6 = 0.10875
      expect(Math.abs(a1.windows["30d"].cost - 0.10875)).toBeLessThan(1e-9);
      expect(a1.models).toHaveLength(2);

      const days = ledger.days(now);
      expect(days).toHaveLength(3);
      expect(expectPresent(days[days.length - 1]).day).toBe("2026-12-12");

      // Hourly buckets carry UTC hour boundaries, cacheReportedPrompt/Read, and providerCost
      const hourly = ledger.hourly(now);
      expect(hourly).toHaveLength(4);
      const h1 = expectPresent(
        hourly.find(
          (h) => h.agentId === "agent-1" && h.model === "claude-opus-5",
        ),
      );
      expect(h1.hour).toBe(Date.UTC(2026, 11, 12, 10, 0, 0));
      expect(h1.cacheReportedRequests).toBe(1);
      expect(h1.cacheReportedPrompt).toBe(16_000);
      expect(h1.cacheReportedRead).toBe(5000);
      expect(h1.cacheSavings).toBeGreaterThan(0);

      const hAuth = expectPresent(
        hourly.find((h) => h.model === "unknown-gateway-model"),
      );
      expect(hAuth.cost).toBeCloseTo(0.042, 9);
      expect(hAuth.providerCost).toBeCloseTo(0.042, 9);
      expect(hAuth.unpriced).toBe(0);

      const providers = ledger.providers(now);
      expect(
        expectPresent(providers.find((p) => p.provider === "claude")).windows[
          "30d"
        ].failed,
      ).toBe(1);

      const models = ledger.models(now);
      expect(expectPresent(models[0]).model).toBe("claude-opus-5");
      expect(expectPresent(models[0]).total).toBe(42_000);

      // Conversation aggregation includes both members + cache hit counters + authoritative cost
      const c1 = expectPresent(ledger.conversation("conv-1"));
      expect(c1.requests).toBe(3);
      expect(c1.total).toBe(25_500);
      expect(c1.unpriced).toBe(1);
      expect(c1.unpricedTokens).toBe(5000);
      expect(c1.cacheReportedPrompt).toBe(16_000);
      expect(c1.cacheReportedRead).toBe(5000);
      expect(Math.abs(expectPresent(c1.cost) - (0.10875 + 0.042))).toBeLessThan(
        1e-9,
      );
      expect(c1.members).toHaveLength(2);
      expect(expectPresent(expectPresent(c1.members)[0]).agentId).toBe(
        "agent-1",
      );
      expect(expectPresent(expectPresent(c1.members)[1]).agentId).toBe(
        "agent-2",
      );
      expect(expectPresent(expectPresent(c1.members)[1]).cost).toBeCloseTo(
        0.042,
        9,
      );
      expect(ledger.conversation("conv-empty")).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("re-prices historical unpriced/changed rows immediately after catalog refresh or custom price changes", async () => {
    const { store, cleanup } = openTestStore();
    try {
      const now = Date.UTC(2026, 11, 14, 12, 0, 0);
      const pricing = new PriceCatalog({
        catalog: parseModelsDevApi({}),
      });
      let pricingChangedCalls = 0;
      const ledger = new UsageLedger(store, {
        pricing,
        now: () => now,
        onPricingChange: () => {
          pricingChangedCalls += 1;
        },
      });

      // Historical row written when the model was unpriced (cost = 0, price_known = 0).
      store.run(
        `INSERT INTO usage (at, session_id, agent_id, conversation_id, provider, model,
          input, output, cache_read, cache_write, reasoning, total, cache_reported, cost, price_known, provider_cost, status)
         VALUES (?, NULL, 'a1', 'c1', 'custom', 'new-model-x', 1000000, 100000, 0, 0, NULL, 1100000, 0, 0, 0, NULL, 'ok')`,
        now - 3 * 86_400_000,
      );

      // Initially unpriced.
      expect(expectPresent(ledger.models(now)[0]).unpriced).toBe(1);
      expect(expectPresent(ledger.models(now)[0]).cost).toBe(0);
      expect(expectPresent(ledger.conversation("c1")).cost).toBeNull();

      // 1. Add host custom price -> immediately reprices historical rows & persists in SQLite!
      ledger.setCustomPrice({
        provider: "",
        model: "new-model-x",
        input: 2,
        output: 10,
      });
      expect(pricingChangedCalls).toBe(1);
      expect(expectPresent(ledger.models(now)[0]).unpriced).toBe(0);
      expect(expectPresent(ledger.models(now)[0]).cost).toBeCloseTo(3, 9);
      expect(expectPresent(ledger.conversation("c1")).cost).toBeCloseTo(3, 9);

      // Survives reloading from SQLite (simulating host restart).
      const reloadedCatalog = new PriceCatalog({
        catalog: parseModelsDevApi({}),
      });
      const reloadedLedger = new UsageLedger(store, {
        pricing: reloadedCatalog,
        now: () => now,
      });
      expect(reloadedLedger.customPrices()).toHaveLength(1);
      expect(expectPresent(reloadedLedger.models(now)[0]).cost).toBeCloseTo(
        3,
        9,
      );

      // 2. Delete custom price -> returns to unpriced.
      expect(ledger.deleteCustomPrice("", "new-model-x")).toBe(true);
      expect(expectPresent(ledger.models(now)[0]).unpriced).toBe(1);
      expect(expectPresent(ledger.models(now)[0]).cost).toBe(0);

      // 3. Refresh models.dev catalog containing `new-model-x` -> immediately reprices historical row!
      const refreshRes = await pricing.refresh(
        async () =>
          new Response(
            JSON.stringify({
              custom: {
                models: {
                  "new-model-x": {
                    id: "new-model-x",
                    cost: { input: 4, output: 20 },
                  },
                },
              },
            }),
            { status: 200 },
          ),
        () => now,
      );
      expect(refreshRes.ok).toBe(true);
      expect(expectPresent(ledger.models(now)[0]).unpriced).toBe(0);
      expect(expectPresent(ledger.models(now)[0]).cost).toBeCloseTo(6, 9);
      expect(expectPresent(ledger.conversation("c1")).cost).toBeCloseTo(6, 9);
    } finally {
      cleanup();
    }
  });

  it("prunes rows older than 90 days while keeping 60d history for period comparisons", () => {
    expect(RETENTION_DAYS).toBe(90);
    const { store, cleanup } = openTestStore();
    try {
      const now = Date.UTC(2026, 11, 12, 12, 0, 0);
      const ledger = new UsageLedger(store, {
        pricing: new PriceCatalog({ catalog: parseModelsDevApi({}) }),
        now: () => now,
      });

      const add = (daysAgo: number, total: number) => {
        store.run(
          `INSERT INTO usage (at, session_id, agent_id, conversation_id, provider, model,
            input, output, cache_read, cache_write, reasoning, total, cache_reported, cost, price_known, status)
           VALUES (?, NULL, 'a1', NULL, 'claude', 'm1', ?, 0, 0, 0, NULL, ?, 0, 0, 0, 'ok')`,
          now - daysAgo * 86_400_000,
          total,
          total,
        );
      };

      add(91, 999_000); // older than 90d -> pruned
      add(45, 45_000); // within 90d & 65d hourly -> kept
      add(5, 5000);
      add(0.1, 1000);

      const before5h = expectPresent(ledger.agents(now)[0]).windows["5h"].total;
      const before24h = expectPresent(ledger.agents(now)[0]).windows["24h"]
        .total;
      const before7d = expectPresent(ledger.agents(now)[0]).windows["7d"].total;

      const pruned = ledger.prune(now);
      expect(pruned).toBe(1);

      const after = expectPresent(ledger.agents(now)[0]);
      expect(after.windows["5h"].total).toBe(before5h);
      expect(after.windows["24h"].total).toBe(before24h);
      expect(after.windows["7d"].total).toBe(before7d);
      expect(after.windows["30d"].total).toBe(6000);
      // 45-day-old row still present in hourly() for 30d period-over-period comparisons
      expect(ledger.hourly(now).reduce((s, b) => s + b.total, 0)).toBe(51_000);
    } finally {
      cleanup();
    }
  });

  it("attributes task usage directly by task_id/task_run_id and falls back to time windows for legacy rows", () => {
    const { store, cleanup } = openTestStore();
    try {
      const now = Date.UTC(2026, 11, 12, 12, 0, 0);
      const pricing = new PriceCatalog({
        catalog: parseModelsDevApi({
          anthropic: {
            models: {
              "claude-opus-5": {
                id: "claude-opus-5",
                cost: { input: 5, output: 25 },
              },
            },
          },
        }),
      });

      store.run(
        `INSERT INTO task (id, title, description, status, assignee_agent, created_at, updated_at)
         VALUES ('t-parent', 'Parent', '', 'in_progress', 'a1', ?, ?)`,
        now,
        now,
      );
      store.run(
        `INSERT INTO task (id, title, description, status, parent_id, assignee_agent, created_at, updated_at)
         VALUES ('t-child', 'Child', '', 'done', 't-parent', 'a1', ?, ?)`,
        now,
        now,
      );
      // Two runs on parent sharing session s1, one run on child with session s2
      store.run(
        `INSERT INTO task_run (id, task_id, status, session_id, created_at, started_at, finished_at)
         VALUES ('r1', 't-parent', 'completed', 's1', ?, ?, ?)`,
        now - 10_000,
        now - 10_000,
        now - 5000,
      );
      store.run(
        `INSERT INTO task_run (id, task_id, status, session_id, continues_run_id, created_at, started_at, finished_at)
         VALUES ('r2', 't-parent', 'completed', 's1', 'r1', ?, ?, ?)`,
        now - 4000,
        now - 4000,
        now - 1000,
      );
      store.run(
        `INSERT INTO task_run (id, task_id, status, session_id, created_at, started_at, finished_at)
         VALUES ('r3', 't-child', 'completed', 's2', ?, ?, ?)`,
        now - 8000,
        now - 8000,
        now - 6000,
      );
      store.run(
        `INSERT INTO agent (id, name, runtime, created_at, updated_at)
         VALUES ('a1', 'Agent 1', 'claude', ?, ?)`,
        now,
        now,
      );
      store.run(
        `INSERT INTO session (id, agent_id, runtime, cwd, created_at, updated_at)
         VALUES ('s1', 'a1', 'claude', '/tmp', ?, ?), ('s2', 'a1', 'claude', '/tmp', ?, ?)`,
        now,
        now,
        now,
        now,
      );

      // Legacy row (no task_id / task_run_id) in r1's time window
      store.run(
        `INSERT INTO usage (at, session_id, agent_id, conversation_id, provider, model,
          input, output, cache_read, cache_write, reasoning, total, cache_reported, cost, price_known, status)
         VALUES (?, 's1', 'a1', NULL, 'claude', 'claude-opus-5', 1000, 200, 0, 0, NULL, 1200, 0, 0, 0, 'ok')`,
        now - 8000,
      );
      // Direct row with explicit task_id + task_run_id = 'r2' EVEN THOUGH `at` is slightly outside r2's window
      store.run(
        `INSERT INTO usage (at, session_id, agent_id, conversation_id, task_id, task_run_id, provider, model,
          input, output, cache_read, cache_write, reasoning, total, cache_reported, cost, price_known, status)
         VALUES (?, 's1', 'a1', NULL, 't-parent', 'r2', 'claude', 'claude-opus-5', 2000, 300, 0, 0, NULL, 2300, 0, 0, 0, 'ok')`,
        now - 6000,
      );
      // Direct row on child task r3
      store.run(
        `INSERT INTO usage (at, session_id, agent_id, conversation_id, task_id, task_run_id, provider, model,
          input, output, cache_read, cache_write, reasoning, total, cache_reported, cost, price_known, status)
         VALUES (?, 's2', 'a1', NULL, 't-child', 'r3', 'claude', 'claude-opus-5', 500, 100, 0, 0, NULL, 600, 0, 0, 0, 'ok')`,
        now - 7000,
      );

      const parentOnly = computeTaskUsage(store, "t-parent", false, pricing);
      expect(parentOnly.totals.tokens?.total).toBe(3500);
      expect(parentOnly.runs).toHaveLength(2);
      // Legacy row went to r1, direct task_run_id row went strictly to r2 despite timestamp!
      expect(expectPresent(parentOnly.runs[0]).tokens?.total).toBe(1200);
      expect(expectPresent(parentOnly.runs[1]).tokens?.total).toBe(2300);
      // Live-evaluated cost across r1 (1k*5 + 200*25 = 0.01) + r2 (2k*5 + 300*25 = 0.0175) = 0.0275
      expect(parentOnly.totals.tokens?.cost).toBeCloseTo(0.0275, 9);

      const withSubtasks = computeTaskUsage(store, "t-parent", true, pricing);
      expect(withSubtasks.totals.tokens?.total).toBe(4100);
      expect(withSubtasks.taskIds).toEqual(["t-parent", "t-child"]);

      const brief = computeTaskUsageBrief(store, "t-parent", true, pricing);
      expect(brief?.tokens?.total).toBe(4100);
      expect(brief?.model).toBe("claude-opus-5");

      // Legacy row from before either run of the shared session falls back to the first run.
      store.run(
        `INSERT INTO usage (at, session_id, agent_id, conversation_id, provider, model,
          input, output, cache_read, cache_write, reasoning, total, cache_reported, cost, price_known, status)
         VALUES (?, 's1', 'a1', NULL, 'claude', 'claude-opus-5', 50, 50, 0, 0, NULL, 100, 0, 0, 0, 'ok')`,
        now - 20_000,
      );
      const early = computeTaskUsage(store, "t-parent", false, pricing);
      expect(expectPresent(early.runs[0]).tokens?.total).toBe(1300);
      expect(expectPresent(early.runs[1]).tokens?.total).toBe(2300);
      expect(early.totals.tokens?.total).toBe(3600);
    } finally {
      cleanup();
    }
  });
});

it("projects both usage windows from one read and refreshes on the next snapshot", () => {
  const { store, cleanup } = openTestStore();
  try {
    const now = Date.UTC(2026, 11, 12, 12);
    const pricing = new PriceCatalog({
      catalog: parseModelsDevApi({
        anthropic: {
          models: {
            "claude-opus-5": {
              id: "claude-opus-5",
              cost: { input: 5, output: 25 },
            },
          },
        },
      }),
    });
    const ledger = new UsageLedger(store, { pricing, now: () => now });
    const day = 86_400_000;
    const insert = (age: number) =>
      store.run(
        `INSERT INTO usage(at,agent_id,provider,model,input,output,cache_read,cache_write,total,cache_reported,cost,price_known,status)
       VALUES (?,'a1','claude','claude-opus-5',50,10,0,0,60,1,0,0,'ok')`,
        now - age,
      );
    for (const age of [30 * day, 30 * day + 1, 65 * day, 65 * day + 1]) {
      insert(age);
    }
    const wire = createWire();
    const unregister = ledger.register(wire, { timer: false });
    const spy = vi.spyOn(store, "all");
    try {
      for (const age of [0, day]) {
        insert(age);
        spy.mockClear();
        const sections = wire.snapshot("usage")?.sections;
        expect(
          spy.mock.calls.filter(([sql]) =>
            sql.includes("FROM usage WHERE at >="),
          ),
        ).toHaveLength(1);
        expect(sections).toMatchObject({
          agents: ledger.agents(),
          days: ledger.days(),
          providers: ledger.providers(),
          models: ledger.models(),
          hourly: ledger.hourly(),
        });
      }
    } finally {
      spy.mockRestore();
      unregister();
      wire.dispose();
    }
  } finally {
    cleanup();
  }
});

it("links each usage model to the exact saved override chosen by the catalog", () => {
  const { store, cleanup } = openTestStore();
  const wire = createWire();
  const now = Date.UTC(2026, 11, 14);
  const ledger = new UsageLedger(store, {
    pricing: new PriceCatalog({ catalog: parseModelsDevApi({}) }),
    now: () => now,
  });
  const unregister = ledger.register(wire, { timer: false });
  try {
    const model = "Claude-Opus-5";
    const specific = ledger.setCustomPrice({
      provider: "anthropic",
      model,
      input: 2,
      output: 10,
    });
    const fallback = ledger.setCustomPrice({
      provider: "",
      model,
      input: 3,
      output: 10,
    });
    const usage = { provider: "claude", model: "claude-opus-5[1m]" };
    const other = { provider: "gateway", model: usage.model };
    for (const row of [
      usage,
      usage,
      other,
      { provider: "claude", model: "claude-opus-50" },
    ]) {
      store.run(
        `INSERT INTO usage(at, provider, model, input, output, cache_read, cache_write,
          total, cache_reported, cost, price_known, status)
         VALUES (?, ?, ?, 1000000, 0, 0, 0, 1000000, 0, 0, 0, 'ok')`,
        now,
        row.provider,
        row.model,
      );
    }
    expect(
      ledger
        .models()
        .find(
          (item) => item.provider === "claude" && item.model === usage.model,
        )?.cost,
    ).toBe(4);
    expect(wire.snapshot("usage")?.sections.customPrices).toEqual(
      expect.arrayContaining([
        { ...specific, appliesTo: [usage] },
        { ...fallback, appliesTo: [other] },
      ]),
    );
    expect(ledger.deleteCustomPrice(specific.provider, specific.model)).toBe(
      true,
    );
    expect(wire.snapshot("usage")?.sections.customPrices).toEqual([
      { ...fallback, appliesTo: [usage, other] },
    ]);
  } finally {
    unregister();
    wire.dispose();
    cleanup();
  }
});
