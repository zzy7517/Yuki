import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { UsageLedger } from "../src/usage";
import { PriceCatalog } from "../src/usage/pricing";
import {
  bloodServerBin,
  Cp1Sandbox,
  insertSessionRow,
} from "./blood-cp1-harness";

const sandbox = new Cp1Sandbox();
afterEach(async () => {
  await sandbox.cleanup();
});

const required =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const bloodTest = it.skipIf(
  process.platform === "win32" || (!required && !existsSync(bloodServerBin)),
);

bloodTest.each([false, true])(
  "ACP model increments reach SQLite once with epoch time and quotes (text=%s)",
  async (withText) => {
    const dir = sandbox.makeTempDir("yuki-meter-");
    const host = sandbox.openHost(dir, join(dir, "host.sqlite"), "meter");
    const program = await host.daemon.ensureConnected();
    sandbox.trackPid(program.hello.pid);
    const record = insertSessionRow(host.store, {
      id: "ledger",
      agentId: "agent-acp",
      runtime: "acp.mock",
      purpose: "chat",
      cwd: dir,
      conversationId: "conv-chat-1",
    });
    await host.sessions.blood.drivers.start(record, {
      driverProtocol: "acp",
      acpCommand: process.execPath,
      acpArgs: [join(import.meta.dirname, "fixtures/acp-extensions/agent.mjs")],
    });
    const ledger = new UsageLedger(host.store, { pricing: new PriceCatalog() });
    for (const model of ["amber", "blue", "coral"]) {
      ledger.setCustomPrice({ model, input: 1000, output: 1000 });
    }
    const modelUsage = {
      amber: {
        inputTokens: 47,
        outputTokens: 5,
        cacheReadInputTokens: 7,
        costUSD: 0.375,
      },
      blue: {
        inputTokens: 29,
        outputTokens: 2,
        cacheReadInputTokens: 3,
        costUSD: 0,
      },
      coral: { inputTokens: 11, outputTokens: 6, cacheReadInputTokens: 0 },
    };
    const usage = {
      method: "_lody/session/usage_update",
      params: {
        sessionId: "native",
        _meta: { lody: { usageScopeId: "main" } },
        modelUsage,
        delta: { modelUsage },
      },
    };
    const text = {
      method: "session/update",
      params: {
        sessionId: "native",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "done" },
        },
      },
    };
    const frames = join(dir, "frames.json");
    writeFileSync(
      frames,
      JSON.stringify(withText ? [text, usage, usage] : [usage, usage]),
    );
    const before = Date.now();
    const result = await host.sessions.blood.prompt(record, "replay");
    const after = Date.now();
    expect(result.end.status).toBe("completed");
    expect(
      host.store.value(
        "SELECT COUNT(*) FROM session_entry WHERE json_extract(message, '$.role') = 'assistant'",
      ),
    ).toBe(Number(withText));
    const rows = host.store.all(
      "SELECT model, total, provider_cost, price_known, cost FROM usage ORDER BY model",
    );
    expect.soft(rows).toHaveLength(3);
    expect.soft(rows).toEqual([
      {
        model: "amber",
        total: 59,
        provider_cost: 0.375,
        price_known: 1,
        cost: 0.375,
      },
      { model: "blue", total: 34, provider_cost: 0, price_known: 1, cost: 0 },
      {
        model: "coral",
        total: 17,
        provider_cost: null,
        price_known: 0,
        cost: 0,
      },
    ]);
    expect.soft(host.store.value("SELECT SUM(total) FROM usage")).toBe(110);
    expect
      .soft(host.store.value("SELECT MIN(at) FROM usage"))
      .toBeGreaterThanOrEqual(before);
    expect
      .soft(host.store.value("SELECT MAX(at) FROM usage"))
      .toBeLessThanOrEqual(after);
    const days = ledger.days(after);
    expect.soft(days.reduce((sum, day) => sum + day.total, 0)).toBe(110);
    expect
      .soft(days.reduce((sum, day) => sum + day.cost, 0))
      .toBeCloseTo(0.392);
    expect.soft(ledger.prune(after)).toBe(0);

    // Replay the prior scope across turns, then advance one model's counters and price.
    const next = {
      ...usage,
      params: {
        ...usage.params,
        modelUsage: {
          ...modelUsage,
          amber: { ...modelUsage.amber, inputTokens: 60, costUSD: 0.5 },
        },
      },
    };
    writeFileSync(frames, JSON.stringify([usage, next, next]));
    const second = await host.sessions.blood.prompt(record, "replay");
    expect(second.end.status).toBe("completed");
    expect(
      host.store.get(
        "SELECT model, total, provider_cost FROM usage ORDER BY id DESC LIMIT 1",
      ),
    ).toEqual({ model: "amber", total: 13, provider_cost: 0.125 });
    expect(host.store.value("SELECT COUNT(*) FROM usage")).toBe(4);
    expect(host.store.value("SELECT SUM(total) FROM usage")).toBe(123);

    // An operation may advance search counts and cost without producing tokens.
    const search = {
      ...usage,
      params: {
        ...usage.params,
        modelUsage: {
          amber: {
            ...next.params.modelUsage.amber,
            webSearchRequests: 1,
            costUSD: 0.5625,
          },
          blue: { ...modelUsage.blue, webSearchRequests: 1 },
        },
      },
    };
    writeFileSync(frames, JSON.stringify([search, search]));
    const third = await host.sessions.blood.prompt(record, "replay");
    expect(third.end.status).toBe("completed");
    expect(
      host.store.all(
        "SELECT model, provider_cost FROM usage WHERE total = 0 ORDER BY model",
      ),
    ).toEqual([
      { model: "amber", provider_cost: 0.0625 },
      { model: "blue", provider_cost: 0 },
    ]);
  },
  20_000,
);
