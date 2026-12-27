import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Event, TokenTotals, UsageReport } from "@botiverse/oar";
import type { AssistantMessage } from "@yuki/client-contracts";
import { offered } from "@yuki/runtimes";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import {
  Fold,
  isCounterReset,
  parseChargedBaseline,
  usageBetween,
} from "../src/sessions/fold";
import { Sessions } from "../src/sessions";
import { Store } from "@yuki/host-core/store";
import { parseModelsDevApi, PriceCatalog } from "../src/usage/pricing";
import { projectRows } from "./project-rows";
import { puppet } from "./world";

function usageEvent(
  usage: UsageReport,
  agentPath: readonly string[] = [],
): Event {
  return {
    kind: "usage",
    agentPath,
    usage,
  } as unknown as Event;
}

function textEvent(text: string, messageId: string): Event {
  return {
    kind: "text_delta",
    agentPath: [],
    text,
    messageId,
  } as unknown as Event;
}

function toolStartEvent(callId: string, tool: string): Event {
  return {
    kind: "tool_call_started",
    agentPath: [],
    callId,
    tool,
    input: "{}",
  } as unknown as Event;
}

function toolEndEvent(callId: string): Event {
  return {
    kind: "tool_call_ended",
    agentPath: [],
    callId,
    result: "completed",
    content: [{ type: "text", text: "ok" }],
  } as unknown as Event;
}

function runTurn(
  charged: TokenTotals | undefined,
  text: string,
  tokens: TokenTotals,
  messageId: string,
): { message: AssistantMessage; charged: TokenTotals | undefined } {
  const fold = new Fold("claude", "claude-opus-5", charged);
  fold.see(textEvent(text, messageId));
  fold.see(usageEvent({ tokens }));
  fold.end({ status: "completed" });
  const rows = fold.take();
  const message = rows[0] as AssistantMessage;
  return { message, charged: fold.charged };
}

describe("fold usage across normal rounds, compaction, and counter resets", () => {
  it("sums two normal cumulative rounds accurately", () => {
    // Round 1: 100k input (incl 20k cacheRead), 5k output
    const r1 = runTurn(
      undefined,
      "round 1",
      { input: 100_000, output: 5000, cacheRead: 20_000, cacheWrite: 0 },
      "m1",
    );
    expect(r1.message.usage.input).toBe(80_000);
    expect(r1.message.usage.cacheRead).toBe(20_000);
    expect(r1.message.usage.output).toBe(5000);
    expect(r1.message.usage.totalTokens).toBe(105_000);

    // Round 2: cumulative 200k input (incl 80k cacheRead), 12k output
    const r2 = runTurn(
      r1.charged,
      "round 2",
      { input: 200_000, output: 12_000, cacheRead: 80_000, cacheWrite: 0 },
      "m2",
    );
    expect(r2.message.usage.input).toBe(40_000);
    expect(r2.message.usage.cacheRead).toBe(60_000);
    expect(r2.message.usage.output).toBe(7000);
    expect(r2.message.usage.totalTokens).toBe(107_000);

    const total = r1.message.usage.totalTokens + r2.message.usage.totalTokens;
    expect(total).toBe(212_000);
  });

  it("accumulates a post-compaction round without subtracting prior tokens", () => {
    // Before compaction: 200k total
    const r1 = runTurn(
      undefined,
      "before compaction",
      { input: 190_000, output: 10_000, cacheRead: 0, cacheWrite: 0 },
      "m1",
    );
    expect(r1.message.usage.totalTokens).toBe(200_000);

    // Compaction summary request (cumulative continues growing by 5k)
    const compact = runTurn(
      r1.charged,
      "summary",
      { input: 194_000, output: 11_000, cacheRead: 0, cacheWrite: 0 },
      "m2",
    );
    expect(compact.message.usage.totalTokens).toBe(5000);

    // Post-compaction turn: runtime resets its cumulative counter to 10k
    const r2 = runTurn(
      compact.charged,
      "after compaction",
      { input: 9000, output: 1000, cacheRead: 0, cacheWrite: 0 },
      "m3",
    );
    expect(r2.message.usage.input).toBe(9000);
    expect(r2.message.usage.output).toBe(1000);
    expect(r2.message.usage.totalTokens).toBe(10_000);

    const grandTotal =
      r1.message.usage.totalTokens +
      compact.message.usage.totalTokens +
      r2.message.usage.totalTokens;
    expect(grandTotal).toBe(215_000);
  });

  it("treats a counter reset as a fresh delta and continues accumulating afterwards", () => {
    expect(
      isCounterReset(
        { input: 200_000, output: 5000 },
        { input: 10_000, output: 1000 },
      ),
    ).toBe(true);

    const delta = usageBetween(
      { input: 200_000, output: 5000, cacheRead: 100_000, cacheWrite: 10_000 },
      { input: 10_000, output: 1000, cacheRead: 4000, cacheWrite: 0 },
    );
    expect(delta).toBeDefined();
    expect(expectPresent(delta).input).toBe(6000);
    expect(expectPresent(delta).cacheRead).toBe(4000);
    expect(expectPresent(delta).output).toBe(1000);
    expect(expectPresent(delta).totalTokens).toBe(11_000);

    // Subsequent turn after reset grows from the reset baseline.
    const r1 = runTurn(
      undefined,
      "pre-reset",
      { input: 200_000, output: 5000, cacheRead: 100_000, cacheWrite: 10_000 },
      "m1",
    );
    const r2 = runTurn(
      r1.charged,
      "post-reset-1",
      { input: 10_000, output: 1000, cacheRead: 4000, cacheWrite: 0 },
      "m2",
    );
    const r3 = runTurn(
      r2.charged,
      "post-reset-2",
      { input: 25_000, output: 3000, cacheRead: 12_000, cacheWrite: 0 },
      "m3",
    );
    expect(r3.message.usage.input).toBe(7000);
    expect(r3.message.usage.cacheRead).toBe(8000);
    expect(r3.message.usage.output).toBe(2000);
    expect(r3.message.usage.totalTokens).toBe(17_000);

    const sum =
      r1.message.usage.totalTokens +
      r2.message.usage.totalTokens +
      r3.message.usage.totalTokens;
    expect(sum).toBe(205_000 + 11_000 + 17_000);
  });

  it("does not treat an expired cache as a reset while the running total still grows", () => {
    expect(
      isCounterReset(
        { input: 100_000, output: 5000, cacheRead: 20_000, cacheWrite: 4000 },
        { input: 120_000, output: 8000, cacheRead: 10_000, cacheWrite: 1000 },
      ),
    ).toBe(false);

    const delta = usageBetween(
      { input: 100_000, output: 5000, cacheRead: 20_000, cacheWrite: 4000 },
      { input: 120_000, output: 8000, cacheRead: 10_000, cacheWrite: 1000 },
    );
    expect(delta).toBeDefined();
    // Input grew by 20k and still includes the cache that remains; the expired cache is not
    // a new write, and the whole previous context is not counted again.
    expect(expectPresent(delta).input).toBe(20_000);
    expect(expectPresent(delta).cacheRead).toBe(0);
    expect(expectPresent(delta).cacheWrite).toBe(0);
    expect(expectPresent(delta).output).toBe(3000);
    expect(expectPresent(delta).totalTokens).toBe(23_000);
  });

  it("commits trailing usage arriving after the last open assistant message closed (#open === undefined)", () => {
    const fold = new Fold("claude", "claude-opus-5", undefined);
    fold.see(toolStartEvent("call-1", "Bash"));
    fold.see(toolEndEvent("call-1"));
    // The assistant message closed on tool_call_ended before any usage frame arrived.
    const rows = fold.take();
    expect(rows).toHaveLength(2);
    expect(fold.reported(expectPresent(rows[0]))).toBe(false);
    expect(fold.open).toBeUndefined();

    // Now Claude's turn-end `result` frame arrives with usage + 1h cache write split.
    fold.see(
      usageEvent({
        tokens: {
          input: 50_000,
          output: 2000,
          cacheRead: 30_000,
          cacheWrite: 10_000,
        },
        cacheWriteByTtl: { "5m": 4000, "1h": 6000 },
      }),
    );
    fold.end({ status: "completed" });
    expect(fold.take()).toHaveLength(0);
    const extra = fold.takeExtraUsage();
    expect(extra).toHaveLength(1);
    expect(expectPresent(extra[0]).usage).toMatchObject({
      input: 10_000,
      cacheRead: 30_000,
      cacheWrite: 10_000,
      output: 2000,
      totalTokens: 52_000,
    });
    expect(expectPresent(extra[0]).cacheReported).toBe(true);
    expect(expectPresent(extra[0]).cacheWrite1h).toBe(6000);
    expect(expectPresent(extra[0]).status).toBe("ok");
  });

  it("accounts for UsageReport.total excess (subagents/compaction) and child path usage without double-counting", () => {
    // Turn 1: root message 1 reports tokens (100k/5k), child reports 25k/2k, and turn-end
    // `result` reports total (145k/10k, meaning an extra 20k/3k of compaction/sidechain).
    const t1 = new Fold("claude", "claude-opus-5", undefined);
    t1.see(textEvent("working", "m1"));
    t1.see(toolStartEvent("call-sub", "Agent"));
    t1.see(
      usageEvent(
        { tokens: { input: 25_000, output: 2000, cacheRead: 10_000 } },
        ["call-sub"],
      ),
    );
    t1.see(toolEndEvent("call-sub"));
    // Assistant message closed with child usage (25k/2k) already folded in.
    const msg1 = t1.take()[0] as AssistantMessage;
    expect(t1.reported(msg1)).toBe(true);
    expect(msg1.usage.totalTokens).toBe(27_000);

    // Turn finishes with root tokens (100k/5k) + session total (145k/10k).
    t1.see(
      usageEvent({
        tokens: { input: 100_000, output: 5000, cacheRead: 40_000 },
        total: { input: 145_000, output: 10_000, cacheRead: 50_000 },
      }),
    );
    t1.end({ status: "completed" });
    const extra1 = t1.takeExtraUsage();
    expect(extra1).toHaveLength(1);
    // Total across turn 1 = 27k (child) + 128k (root 105k + unattributed 23k) = 155k (= 145k + 10k).
    expect(
      msg1.usage.totalTokens + expectPresent(extra1[0]).usage.totalTokens,
    ).toBe(155_000);
    expect(msg1.usage.output + expectPresent(extra1[0]).usage.output).toBe(
      10_000,
    );
    expect(
      msg1.usage.cacheRead + expectPresent(extra1[0]).usage.cacheRead,
    ).toBe(50_000);

    // Turn 2 continues from persisted baseline: root grows to 160k/8k, total grows to 220k/15k.
    const t2 = new Fold("claude", "claude-opus-5", t1.chargedBaseline);
    t2.see(textEvent("done", "m2"));
    t2.see(
      usageEvent({
        tokens: { input: 160_000, output: 8000, cacheRead: 80_000 },
        total: { input: 220_000, output: 15_000, cacheRead: 100_000 },
      }),
    );
    t2.end({ status: "completed" });
    const msg2 = t2.take()[0] as AssistantMessage;
    expect(t2.takeExtraUsage()).toHaveLength(0);
    // Turn 2 billed delta = (220k - 145k) + (15k - 10k) = 75k + 5k = 80k.
    expect(msg2.usage.totalTokens).toBe(80_000);
    expect(msg2.usage.output).toBe(5000);
    expect(msg2.usage.cacheRead).toBe(50_000);
    // Grand total across Turn 1 + Turn 2 = 155k + 80k = 235k (= 220k + 15k).
    expect(
      msg1.usage.totalTokens +
        expectPresent(extra1[0]).usage.totalTokens +
        msg2.usage.totalTokens,
    ).toBe(235_000);
  });

  it("starts each counter where it says it stands, counting nothing, when what was counted before is not known", () => {
    // The session's kept baseline could not be read, so where each counter stood is not known.
    // The runtime sums the session's whole past: none of that is this run's to count again.
    const lost = new Fold("claude", "claude-opus-5", undefined, true);
    lost.see(textEvent("after a lost baseline", "m1"));
    lost.see(
      usageEvent({
        tokens: {
          input: 230_000,
          output: 15_000,
          cacheRead: 0,
          cacheWrite: 10_000,
        },
        total: {
          input: 260_000,
          output: 17_000,
          cacheRead: 0,
          cacheWrite: 10_000,
        },
      }),
    );
    lost.end({ status: "completed" });
    const afterLoss = lost.take()[0] as AssistantMessage;
    expect(lost.reported(afterLoss)).toBe(true);
    expect(afterLoss.usage.totalTokens).toBe(0);
    expect(lost.takeRequests()).toEqual([]);
    expect(lost.takeExtraUsage()).toHaveLength(0);
    expect(lost.chargedBaseline).toEqual({
      root: {
        input: 230_000,
        output: 15_000,
        cacheRead: 0,
        cacheWrite: 10_000,
      },
      total: {
        input: 260_000,
        output: 17_000,
        cacheRead: 0,
        cacheWrite: 10_000,
      },
    });

    // From there the count goes on as it always does: only what grew is this run's.
    const onward = new Fold("claude", "claude-opus-5", lost.chargedBaseline);
    onward.see(textEvent("and on", "m2"));
    onward.see(
      usageEvent({
        tokens: {
          input: 260_000,
          output: 20_000,
          cacheRead: 0,
          cacheWrite: 10_000,
        },
        total: {
          input: 290_000,
          output: 22_000,
          cacheRead: 0,
          cacheWrite: 10_000,
        },
      }),
    );
    onward.end({ status: "completed" });
    const afterOnward = onward.take()[0] as AssistantMessage;
    expect(afterOnward.usage.totalTokens).toBe(35_000);
    expect(
      onward.takeRequests().map((delta) => delta.usage.totalTokens),
    ).toEqual([35_000]);

    // Without being told, a fold with no baseline counts a first report in full: a session's
    // first turn is all its own.
    const fresh = new Fold("claude", "claude-opus-5", undefined);
    fresh.see(textEvent("a first turn", "m3"));
    fresh.see(
      usageEvent({
        tokens: { input: 230_000, output: 15_000, cacheRead: 0, cacheWrite: 0 },
      }),
    );
    fresh.end({ status: "completed" });
    expect((fresh.take()[0] as AssistantMessage).usage.totalTokens).toBe(
      245_000,
    );
  });

  it("propagates cacheWriteByTtl['1h'] on open assistant messages and prices 1h cache writes at 2x input", () => {
    const fold = new Fold("claude", "claude-opus-5", undefined);
    fold.see(textEvent("hello", "m1"));
    fold.see(
      usageEvent({
        tokens: {
          input: 100_000,
          output: 10_000,
          cacheRead: 20_000,
          cacheWrite: 30_000,
        },
        cacheWriteByTtl: { "5m": 10_000, "1h": 20_000 },
      }),
    );
    fold.end({ status: "completed" });
    const msg = fold.take()[0] as AssistantMessage;
    expect(fold.cacheWrite1h(msg)).toBe(20_000);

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
    const priced = pricing.price("claude", "claude-opus-5", {
      input: msg.usage.input,
      output: msg.usage.output,
      cacheRead: msg.usage.cacheRead,
      cacheWrite: msg.usage.cacheWrite,
      cacheWrite1h: fold.cacheWrite1h(msg) ?? undefined,
    });
    // input=50k*5, output=10k*25, cacheRead=20k*0.5, 5m write=10k*6.25, 1h write=20k*10 (2*5)
    const expected =
      (50_000 * 5 + 10_000 * 25 + 20_000 * 0.5 + 10_000 * 6.25 + 20_000 * 10) /
      1e6;
    expect(priced.priceKnown).toBe(true);
    expect(Math.abs(priced.cost - expected)).toBeLessThan(1e-9);
  });

  it("persists session charged_usage across restart/resume, avoids double-billing, and handles counter reset (200k + 10k = 210k)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-session-baseline-"));
    const dbPath = join(dir, "test.sqlite");
    const now = Date.UTC(2026, 11, 14, 10, 0, 0);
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

    const p = puppet("claude");
    const warnings: string[] = [];
    const makeSessions = () => {
      const db = openDatabase(dbPath);
      applyMigrations(
        db,
        loadMigrations(
          fileURLToPath(new URL("../src/migrations/", import.meta.url)),
        ),
      );
      const store = new Store(db);
      const wire = createWire();
      const registry = {
        get: (id: string) => (id === "claude" ? p.runtime : undefined),
        list: () => [p.runtime],
      };
      const runtimes = offered({ registry });
      const agent = {
        id: "agent-1",
        name: "Ada",
        instructions: "",
        persona: "",
        runtime: "claude",
        model: "claude:claude-opus-5",
        thinkingLevel: null,
        machineId: null,
        systemRole: null,
        avatarSeed: null,
        avatarSeeds: [],
        createdAt: now,
        updatedAt: now,
      };
      const primary = {
        id: "m1",
        kind: "primary" as const,
        name: "here",
        status: "online" as const,
        fingerprint: null,
        home: dir,
        os: "linux",
        createdAt: now,
        lastSeenAt: now,
      };
      store.run(
        "INSERT OR IGNORE INTO machine (id, kind, name, created_at) VALUES ('m1', 'primary', 'here', ?)",
        now,
      );
      store.run(
        "INSERT OR IGNORE INTO agent (id, name, runtime, model, created_at, updated_at) VALUES ('agent-1', 'Ada', 'claude', 'claude:claude-opus-5', ?, ?)",
        now,
        now,
      );
      projectRows(db, {
        id: "proj-1",
        machineId: "m1",
        path: dir,
        name: "p1",
        at: now,
      });
      store.run(
        "INSERT OR IGNORE INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES ('conv-1', 'proj-1', 'group', 'Chat', ?, ?)",
        now,
        now,
      );
      const sessions = new Sessions(store, {
        wire,
        runtimes,
        agentOf: (id) => (id === "agent-1" ? agent : undefined),
        primary,
        remote: () => {
          throw new Error("no remote");
        },
        warn: (line: string) => {
          warnings.push(line);
        },
        pricing,
        now: () => now,
      });
      return { db, store, wire, sessions, agent };
    };

    try {
      // Boot 1: Turn 1 uses 190k input + 10k output = 200k tokens (incl. 10k 1h cache write).
      const boot1 = makeSessions();
      const rec1 = boot1.sessions.ensure(boot1.agent, "conv-1", dir);
      p.play((emit) => {
        emit({ kind: "model", model: "claude-opus-5" });
        emit({ kind: "text_delta", text: "turn 1", messageId: "m1" });
        emit({
          kind: "usage",
          usage: {
            tokens: {
              input: 190_000,
              output: 10_000,
              cacheRead: 0,
              cacheWrite: 10_000,
            },
            cacheWriteByTtl: { "1h": 10_000 },
          },
        });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      await boot1.sessions.run(rec1, boot1.agent, "hi", "Chat");

      // Verify baseline persisted on `session` and `cache_write_1h` stored on `usage`.
      const savedRow = boot1.store.get(
        "SELECT charged_usage FROM session WHERE id = ?",
        rec1.id,
      );
      expect(parseChargedBaseline(savedRow?.charged_usage)).toEqual({
        root: {
          input: 190_000,
          output: 10_000,
          cacheRead: 0,
          cacheWrite: 10_000,
        },
      });
      const firstUsage = boot1.store.get(
        "SELECT total, cache_write_1h FROM usage WHERE session_id = ?",
        rec1.id,
      );
      expect(firstUsage?.total).toBe(200_000);
      expect(firstUsage?.cache_write_1h).toBe(10_000);

      // Simulate host restart (close DB, drop in-memory Sessions/Live).
      await boot1.sessions.releaseAgent("agent-1");
      boot1.wire.dispose();
      boot1.db.close();

      // Boot 2: Resume same session. Runtime reports cumulative 230k/15k (contains Turn 1's 190k/10k!).
      const boot2 = makeSessions();
      const rec2 = expectPresent(boot2.sessions.of("agent-1", "conv-1"));
      expect(rec2.id).toBe(rec1.id);
      p.play((emit) => {
        emit({ kind: "model", model: "claude-opus-5" });
        emit({ kind: "text_delta", text: "turn 2", messageId: "m2" });
        emit({
          kind: "usage",
          usage: {
            tokens: {
              input: 230_000,
              output: 15_000,
              cacheRead: 0,
              cacheWrite: 10_000,
            },
          },
        });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      await boot2.sessions.run(rec2, boot2.agent, "continue", "Chat");

      // Should only bill the delta (40k + 5k = 45k), NOT 245k!
      const rowsAfter2 = boot2.store.all(
        "SELECT total FROM usage WHERE session_id = ? ORDER BY id ASC",
        rec1.id,
      );
      expect(rowsAfter2.map((r) => r.total)).toEqual([200_000, 45_000]);

      // Boot 3: Restart again; this time runtime resets counter to 9k/1k (= 10k).
      await boot2.sessions.releaseAgent("agent-1");
      boot2.wire.dispose();
      boot2.db.close();

      const boot3 = makeSessions();
      const rec3 = expectPresent(boot3.sessions.of("agent-1", "conv-1"));
      p.play((emit) => {
        emit({ kind: "model", model: "claude-opus-5" });
        emit({ kind: "text_delta", text: "turn 3", messageId: "m3" });
        emit({
          kind: "usage",
          usage: {
            tokens: {
              input: 9000,
              output: 1000,
              cacheRead: 0,
              cacheWrite: 0,
            },
          },
        });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      await boot3.sessions.run(rec3, boot3.agent, "after reset", "Chat");

      const rowsAfter3 = boot3.store.all(
        "SELECT total FROM usage WHERE session_id = ? ORDER BY id ASC",
        rec1.id,
      );
      expect(rowsAfter3.map((r) => r.total)).toEqual([200_000, 45_000, 10_000]);
      // Total across turns 1 (200k) + 2 (45k) + reset turn 3 (10k) = 255k (no loss, no double-count).
      const sum = rowsAfter3.reduce((acc, r) => acc + Number(r.total), 0);
      expect(sum).toBe(255_000);
      await boot3.sessions.releaseAgent("agent-1");
      boot3.wire.dispose();
      boot3.db.close();

      // The kept baseline goes bad on disk (a write cut short). What was counted before is
      // then not known, and the next turn's report, which sums the counter's whole past
      // (9k + 11k in, 1k + 3k out), is where the counter stands: nothing of it is counted.
      const rawDb = openDatabase(dbPath);
      new Store(rawDb).run(
        "UPDATE session SET charged_usage = ? WHERE id = ?",
        '{"root":{"input":9000,"out',
        rec1.id,
      );
      rawDb.close();
      const boot4 = makeSessions();
      const rec4 = expectPresent(boot4.sessions.of("agent-1", "conv-1"));
      p.play((emit) => {
        emit({ kind: "model", model: "claude-opus-5" });
        emit({ kind: "text_delta", text: "turn 4", messageId: "m4" });
        emit({
          kind: "usage",
          usage: {
            tokens: {
              input: 20_000,
              output: 4000,
              cacheRead: 0,
              cacheWrite: 0,
            },
          },
        });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      await boot4.sessions.run(
        rec4,
        boot4.agent,
        "after the bad write",
        "Chat",
      );
      const rowsAfter4 = boot4.store.all(
        "SELECT total FROM usage WHERE session_id = ? ORDER BY id ASC",
        rec1.id,
      );
      expect(rowsAfter4.map((r) => r.total)).toEqual([200_000, 45_000, 10_000]);
      expect(
        warnings.filter((line) => line.includes("could not be read")),
      ).toHaveLength(1);
      // What the runtime said is kept as where the count stands, so the turns after go on from it.
      expect(
        parseChargedBaseline(
          boot4.store.get(
            "SELECT charged_usage FROM session WHERE id = ?",
            rec1.id,
          )?.charged_usage,
        ),
      ).toEqual({
        root: { input: 20_000, output: 4000, cacheRead: 0, cacheWrite: 0 },
      });
      await boot4.sessions.releaseAgent("agent-1");
      boot4.wire.dispose();
      boot4.db.close();

      const boot5 = makeSessions();
      const rec5 = expectPresent(boot5.sessions.of("agent-1", "conv-1"));
      p.play((emit) => {
        emit({ kind: "model", model: "claude-opus-5" });
        emit({ kind: "text_delta", text: "turn 5", messageId: "m5" });
        emit({
          kind: "usage",
          usage: {
            tokens: {
              input: 30_000,
              output: 6000,
              cacheRead: 0,
              cacheWrite: 0,
            },
          },
        });
        emit({ kind: "turn_ended", outcome: { kind: "completed" } });
      });
      await boot5.sessions.run(rec5, boot5.agent, "and on", "Chat");
      const rowsAfter5 = boot5.store.all(
        "SELECT total FROM usage WHERE session_id = ? ORDER BY id ASC",
        rec1.id,
      );
      expect(rowsAfter5.map((r) => r.total)).toEqual([
        200_000, 45_000, 10_000, 12_000,
      ]);
      // Said once, for the one turn that could not know: not again once the count stands on something read.
      expect(
        warnings.filter((line) => line.includes("could not be read")),
      ).toHaveLength(1);
      await boot5.sessions.releaseAgent("agent-1");
      boot5.wire.dispose();
      boot5.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
