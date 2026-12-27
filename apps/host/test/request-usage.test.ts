import { expectPresent } from "../../../test/expect-present";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, it, expect, vi } from "vitest";
import { nativeUsage, offered } from "@yuki/runtimes";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import { Sessions } from "../src/sessions";
import { Store } from "@yuki/host-core/store";
import { projectRows } from "./project-rows";
import { computeTaskUsage, computeTaskUsageBrief } from "../src/tasks/usage";
import { UsageLedger } from "../src/usage";
import { PriceCatalog, parseModelsDevApi } from "../src/usage/pricing";
import { puppet, registryOf } from "./world";
import samples from "./fixtures/request-counts.json";

const model = "gpt-6.3-astra";
const root = "native-1";
const now = Date.UTC(2026, 11, 14, 12);
const entry = (type: string, payload: unknown, i = 0) =>
  `${JSON.stringify({ timestamp: new Date(now + i), type, payload })}\n`;
const tokens = (
  input_tokens: number,
  output_tokens: number,
  cached_input_tokens = 0,
  cache_write_input_tokens = 0,
) => ({
  input_tokens,
  output_tokens,
  cached_input_tokens,
  cache_write_input_tokens,
});
const context = (thread: string) =>
  entry("session_meta", { id: thread }) +
  entry("turn_context", { model, turn_id: "turn" });
const response = (id: string, usage: unknown, thread = root) => ({
  thread_id: thread,
  response_id: id,
  turn_id: "turn",
  usage,
});
const count = (total: unknown, last?: unknown) =>
  entry("event_msg", {
    type: "token_count",
    info: { total_token_usage: total, last_token_usage: last },
  });
const dirs: string[] = [];
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) {
    await close();
  }
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "request-test-"));
  dirs.push(dir);
  vi.stubEnv("CODEX_HOME", dir);
  const db = openDatabase(":memory:");
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations", import.meta.url)),
    ),
  );
  const store = new Store(db);
  const pricing = new PriceCatalog({
    catalog: parseModelsDevApi({
      openai: {
        models: {
          [model]: {
            cost: {
              input: 8,
              cache_read: 0.4,
              cache_write: 10,
              output: 40,
              tiers: [
                {
                  tier: { type: "context", size: 272_000 },
                  input: 16,
                  cache_read: 0.8,
                  cache_write: 20,
                  output: 60,
                },
              ],
            },
          },
        },
      },
    }),
  });
  const p = puppet("codex");
  const wire = createWire();
  const agent = {
    id: "a",
    name: "a",
    instructions: "",
    persona: "",
    runtime: "codex",
    model: `codex:${model}`,
    thinkingLevel: null,
    machineId: null,
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    createdAt: now,
    updatedAt: now,
  };
  store.run(
    "INSERT INTO agent(id,name,runtime,created_at,updated_at) VALUES('a','a','codex',?,?)",
    now,
    now,
  );
  store.run(
    "INSERT INTO task(id,title,description,status,assignee_agent,created_at,updated_at) VALUES('t','t','','in_progress','a',?,?)",
    now,
    now,
  );
  const sessions = new Sessions(store, {
    wire,
    runtimes: offered({ registry: registryOf(p.runtime) }),
    pricing,
    primary: { id: "here" },
    agentOf: () => agent,
    remote: () => {
      throw Error("unexpected remote");
    },
    warn: () => {},
    now: () => now,
    conversationTools: async () => ({
      server: { type: "http", name: "tools", url: "http://localhost" },
      close: async () => {},
    }),
  });
  cleanup.push(async () => {
    await sessions.releaseAgent(agent.id);
    wire.dispose();
    db.close();
  });
  db.exec(
    `INSERT INTO machine(id,kind,name,created_at) VALUES('m','primary','local',1);`,
  );
  projectRows(db, {
    id: "p",
    machineId: "m",
    path: ".",
    name: "Project",
    at: 1,
  });
  db.exec(
    `INSERT INTO conversation(id,project_id,task_id,name,kind,created_at,updated_at) VALUES('chat','p','t','Task','group',1,1);`,
  );
  const record = sessions.ensure(agent, "chat", dir);
  expect(record.taskId).toBe("t");
  expect(sessions.of(agent.id, "chat")?.id).toBe(record.id);
  store.run(
    "INSERT INTO task_run(id,task_id,status,session_id,created_at,started_at) VALUES('r','t','running',?,?,?)",
    record.id,
    now,
    now,
  );
  const run = () =>
    sessions.run(record, agent, "go", "test", { taskRunId: "r" });
  const task = () => computeTaskUsage(store, "t", false, pricing);
  const replay = () => sessions.recoverUsage(record.id, "r", null);
  const index = openDatabase(join(dir, "state_5.sqlite"));
  index.exec(
    "CREATE TABLE threads(id TEXT,rollout_path TEXT); CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT)",
  );
  const file = (thread: string) => join(dir, `${thread}.jsonl`);
  for (const id of [root, "b", "c", "d", "other"]) {
    index.prepare("INSERT INTO threads VALUES(?,?)").run(id, file(id));
    if (id !== root && id !== "other") {
      index.prepare("INSERT INTO thread_spawn_edges VALUES(?,?)").run(root, id);
    }
  }
  index.close();
  return {
    p,
    store,
    pricing,
    record,
    sessions,
    run,
    task,
    replay,
    file,
    agent,
  };
}

it("reconciles #79 through live accounting, interrupted native replay, SQLite and every rollup", async () => {
  const { p, store, pricing, record, sessions, run, task, replay, file } =
    setup();
  const ids = [root, "b", "c", "d"];
  const edges = ids
    .slice(1)
    .map((child) => ({ parent: root, child, via: "tool_call" as const }));
  p.session.graph = () => ({ nodes: ids.map((id) => ({ id })), edges });
  const totals = ids.map(() => ({ input: 0, cacheRead: 0, output: 0 }));
  for (const id of ids) {
    writeFileSync(file(id), context(id));
  }
  writeFileSync(
    file("other"),
    context("other") +
      entry(
        "token_usage_record",
        response("foreign", tokens(100, 30), "other"),
      ),
  );
  // Anonymous numeric tuples only: thread ordinal, uncached, read, output, checkpoint present.
  const updates: Record<string, unknown>[] = [];
  for (const [i, tuple] of samples.entries()) {
    const [n, input, read, out, reported] = tuple as [
      number,
      number,
      number,
      number,
      number,
    ];
    const id = expectPresent(ids[n]);
    const u = tokens(input + read, out, read);
    const total = expectPresent(totals[n]);
    if (reported) {
      total.input += input + read;
      total.cacheRead += read;
      total.output += out;
      updates.push({
        kind: "usage",
        sessionId: id,
        spanId: "turn",
        receivedAt: now + i,
        usage: { tokens: { ...total } },
      });
      appendFileSync(
        file(id),
        count(tokens(total.input, total.output, total.cacheRead), u),
      );
    }
    const line = entry("token_usage_record", response(String(i), u, id), i);
    appendFileSync(file(id), line + line);
  }
  const before: ReturnType<typeof task>[] = [];
  p.play((emit) => {
    emit({ kind: "text_delta", text: "x", messageId: "one" });
    for (const event of updates) {
      emit(event);
    }
    emit({
      kind: "usage",
      sessionId: "other",
      usage: { tokens: { input: 999, output: 1 } },
    });
    emit({
      kind: "turn_ended",
      sessionId: "b",
      outcome: { kind: "completed" },
    });
    before.push(task());
    emit({ kind: "turn_ended", outcome: { kind: "aborted" } });
  });
  await run();
  expect(before[0]?.totals.tokens).toMatchObject({
    requests: 152,
    total: 15_242_262,
    cost: expect.closeTo(10.8022752, 8),
  });
  const expected = {
    requests: 153,
    input: 444_843,
    cacheRead: 14_899_840,
    cacheWrite: 0,
    output: 34_222,
    total: 15_378_905,
    cost: expect.closeTo(10.88756, 9),
  };
  for (let i = 0; i < 3; i++) {
    expect(task().totals.tokens).toMatchObject({
      ...expected,
      childRequests: 60,
      childTokens: 4_952_258,
      estimatedRequests: 0,
    });
    expect(task().runs[0]?.tokens).toMatchObject(expected);
    expect(
      computeTaskUsageBrief(store, "t", false, pricing)?.tokens,
    ).toMatchObject(expected);
    await replay();
  }
  expect(
    store.value(
      "SELECT count(*) FROM usage WHERE usage_source='response' AND task_run_id='r'",
    ),
  ).toBe(153);
  expect(sessions.usage(record).cost.total).toBeCloseTo(10.88756, 9);
  const ledger = new UsageLedger(store, { pricing, now: () => now + 1000 });
  expect(ledger.days()[0]).toMatchObject(expected);
  expect(ledger.agents()[0]?.windows["5h"]).toMatchObject(expected);
  expect(ledger.hourly()[0]).toMatchObject(expected);
  store.run("UPDATE usage SET conversation_id='chat'");
  expect(ledger.conversation("chat")).toMatchObject(expected);
  expect(ledger.conversation("chat")?.members?.[0]).toMatchObject(expected);
  ledger.setCustomPrice({ model, input: 1, output: 1, cacheRead: 1 });
  expect(task().totals.tokens?.cost).toBeCloseTo(15.378905, 8);
  expect(ledger.days()[0]?.cost).toBeCloseTo(15.378905, 8);
});

it("prices each observation in one message, splits cache, and ignores context and duplicate reports", async () => {
  const { p, run, task, pricing } = setup();
  const a = {
    input: 183_332,
    output: 50,
    cacheRead: 5000,
    cacheWrite: 1000,
    reasoning: 42,
  };
  const b = {
    input: 367_140,
    output: 100,
    cacheRead: 5000,
    cacheWrite: 1000,
    reasoning: 54,
  };
  p.play((emit) => {
    emit({ kind: "text_delta", text: "x", messageId: "one" });
    for (const t of [
      a,
      b,
      b,
      { ...b, input: b.input + 272_001, output: 110, cacheRead: 277_000 },
    ]) {
      emit({ kind: "usage", usage: { tokens: t } });
    }
    emit({
      kind: "usage",
      usage: {
        context: { tokens: 990_000, contextWindow: 1_000_000, percent: 99 },
      },
    });
    emit({ kind: "model", model: "unknown-model" });
    emit({ kind: "usage", usage: { tokens: { input: 1, output: 5 } } });
    emit({ kind: "turn_ended", outcome: { kind: "completed" } });
  });
  const result = await run();
  expect(result.rows.filter((m) => m.role === "assistant")).toHaveLength(1);
  const cost =
    (361_140 * 8 +
      5000 * 0.4 +
      1000 * 10 +
      100 * 40 +
      16 +
      272_000 * 0.8 +
      10 * 60) /
    1e6;
  expect(task().totals.tokens).toMatchObject({
    requests: 4,
    cacheRead: 277_000,
    cacheWrite: 1000,
    output: 115,
    reasoning: 54,
    unpriced: 1,
    unpricedTokens: 6,
    cost: expect.closeTo(cost, 9),
  });
  expect(task().models).toHaveLength(2);
  expect(
    pricing.price("codex", model, {
      input: 272_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    }).cost,
  ).toBeCloseTo(2.176, 8);
});

it("keeps partial legacy totals, promotes late responses and counts compaction only once", async () => {
  const { p, run, task, replay, file, store } = setup();
  p.play((emit) => {
    emit({
      kind: "usage",
      spanId: "turn",
      usage: { tokens: { input: 300_000, output: 20 } },
    });
    emit({ kind: "turn_ended", outcome: { kind: "completed" } });
  });
  await run();
  store.run(
    "UPDATE usage SET usage_source='legacy',request_key=NULL,native_root=NULL,thread_id=NULL,turn_id=NULL",
  );
  expect(task().totals.tokens?.cost).toBeCloseTo(2.4008, 9);
  const u = tokens(150_000, 10);
  writeFileSync(file(root), context(root) + count(u, u));
  await replay();
  expect(task().totals.tokens?.total).toBe(300_020);
  const compaction = response("compact", tokens(15, 2, 5, 4));
  appendFileSync(
    file(root),
    `${
      entry("compacted", {
        compaction_response_id: "compact",
        latest_token_usage_record: compaction,
      }) +
      entry("token_usage_record", response("first", u)) +
      entry("token_usage_record", compaction) +
      entry("token_usage_record", response("second", u)) +
      count(tokens(300000, 20), u)
    }{`,
  );
  await replay();
  await replay();
  expect(task().totals.tokens).toMatchObject({
    total: 300_037,
    requests: 3,
    cacheRead: 5,
    cacheWrite: 4,
    estimatedRequests: 0,
  });
  rmSync(file(root));
  await replay();
  expect(task().totals.tokens?.total).toBe(300_037);
});

it("keeps reset deltas, ignores restored snapshots and rejects unrelated thread identities", async () => {
  const { file } = setup();
  writeFileSync(
    file(root),
    context(root) +
      count(tokens(100, 10), tokens(0, 0)) +
      count(tokens(150, 15)) +
      count(tokens(210, 30), tokens(210, 30)) +
      count(tokens(210, 30), tokens(210, 30)) +
      entry("token_usage_record", response("bad", tokens(4, 1), "other")),
  );
  writeFileSync(file("b"), context("unrelated") + count(tokens(600, 30)));
  const entries = await nativeUsage("codex", root);
  expect(entries.map((u) => [u.source, u.tokens.input])).toEqual([
    ["delta", 50],
    ["last", 210],
  ]);
  expect(await nativeUsage("claude", root)).toEqual([]);
});

it("splits a missed live interval and keeps the original run when a response arrives after resuming", async () => {
  const { p, record, sessions, file, run, store, task, replay, agent } =
    setup();
  const a = tokens(183_332, 4);
  const b = tokens(183_808, 6);
  writeFileSync(
    file(root),
    context(root) +
      entry("token_usage_record", response("a", a)) +
      entry("token_usage_record", response("b", b)) +
      count(tokens(367_140, 10)),
  );
  p.play((emit) => {
    emit({
      kind: "usage",
      spanId: "turn",
      usage: { tokens: { input: 367_140, output: 10 } },
    });
    emit({
      kind: "turn_ended",
      spanId: "turn",
      outcome: { kind: "completed" },
    });
  });
  await run();
  expect(task().totals.tokens).toMatchObject({
    requests: 2,
    total: 367_150,
    cost: expect.closeTo((367_140 * 8 + 10 * 40) / 1e6, 9),
  });
  await sessions.releaseAgent("a");
  store.run(
    "UPDATE task_run SET status='completed',finished_at=? WHERE id='r'",
    now + 5,
  );
  store.run(
    "INSERT INTO task_run(id,task_id,status,session_id,created_at,started_at) VALUES('next','t','running',?,?,?)",
    record.id,
    now + 10,
    now + 10,
  );
  appendFileSync(
    file(root),
    entry("token_usage_record", response("late", tokens(20, 2)), 20),
  );
  p.play((emit) => {
    emit({
      kind: "usage",
      spanId: "next-turn",
      usage: { tokens: { input: 400_000, output: 20 } },
    });
    emit({
      kind: "turn_ended",
      spanId: "next-turn",
      outcome: { kind: "completed" },
    });
  });
  await sessions.run(
    expectPresent(sessions.get(record.id)),
    agent,
    "go",
    "test",
    {
      taskRunId: "next",
    },
  );
  await replay();
  expect(task().runs.map((r) => r.tokens?.total)).toEqual([367_172, 400_020]);
});

it("upgrades a cumulative-only checkpoint as detail arrives and keeps real provider charges", async () => {
  const { p, run, task, replay, file, store } = setup();
  writeFileSync(file(root), context(root) + count(tokens(310_000, 10)));
  p.play((emit) => {
    emit({ kind: "turn_ended", outcome: { kind: "completed" } });
  });
  await run();
  expect(task().totals.tokens).toMatchObject({
    total: 310_010,
    estimatedRequests: 1,
    cost: expect.closeTo(2.4804, 9),
  });
  appendFileSync(
    file(root),
    entry("token_usage_record", response("a", tokens(160_000, 5))),
  );
  await replay();
  expect(task().totals.tokens).toMatchObject({
    total: 310_010,
    estimatedRequests: 1,
    requests: 2,
  });
  appendFileSync(
    file(root),
    entry("token_usage_record", response("b", tokens(150_000, 5))),
  );
  await replay();
  await replay();
  expect(task().totals.tokens).toMatchObject({
    total: 310_010,
    estimatedRequests: 0,
    requests: 2,
  });
  store.run(
    "UPDATE usage SET provider_cost=0.25 WHERE request_key='response:a'",
  );
  await replay();
  expect(task().totals.tokens?.cost).toBeCloseTo(1.4502, 9);
});
