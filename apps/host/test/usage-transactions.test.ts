import { afterEach, describe, expect, it } from "vitest";
import { Fold } from "../src/sessions/fold";
import { type SessionRecord, SessionStore } from "../src/sessions/store";
import { computeTaskUsage } from "../src/tasks/usage";
import { UsageLedger } from "../src/usage";
import { parseChargedBaseline, usageBetween } from "../src/usage/counters";
import { parseModelsDevApi, PriceCatalog } from "../src/usage/pricing";
import { charge, reconcileRequests } from "../src/usage/requests";
import { hostDatabase } from "./host-database";
import { projectRows } from "./project-rows";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    fn();
  }
});

function openUsageFixture(now: number) {
  const database = hostDatabase("yuki-usage-u1-");
  const { db, store } = database.open();
  cleanups.push(() => {
    db.close();
    database.cleanup();
  });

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

  store.run(
    "INSERT INTO machine (id, kind, name, created_at) VALUES ('m1', 'primary', 'local', ?)",
    now,
  );
  store.run(
    "INSERT INTO agent (id, name, runtime, model, created_at, updated_at) VALUES ('agent-1', 'Ada', 'claude', 'claude-opus-5', ?, ?)",
    now,
    now,
  );
  projectRows(db, {
    id: "proj-1",
    machineId: "m1",
    path: database.dir,
    name: "Project",
    at: now,
  });
  store.run(
    "INSERT INTO task (id, title, description, status, assignee_agent, created_at, updated_at) VALUES ('task-1', 'T1', '', 'in_progress', 'agent-1', ?, ?)",
    now,
    now,
  );
  store.run(
    "INSERT INTO conversation (id, project_id, task_id, kind, name, created_at, updated_at) VALUES ('chat-own', 'proj-1', 'task-1', 'group', 'Own', ?, ?)",
    now,
    now,
  );
  store.run(
    "INSERT INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES ('chat-active', 'proj-1', 'group', 'Active', ?, ?)",
    now,
    now,
  );

  let usageNotifications = 0;
  const sessionStore = new SessionStore(
    store,
    () => now,
    pricing,
    () => {
      usageNotifications += 1;
    },
  );

  const makeRecord = (
    overrides: Partial<SessionRecord> = {},
  ): SessionRecord => ({
    id: "sess-1",
    agentId: "agent-1",
    conversationId: "chat-own",
    projectId: null,
    taskId: "task-1",
    purpose: "chat",
    runtime: "claude",
    nativeId: "native-root-1",
    cwd: database.dir,
    model: "claude-opus-5",
    retired: false,
    createdAt: now,
    updatedAt: now,
    lastSeq: 0,
    context: null,
    remoteSeq: null,
    chargedUsage: { root: { input: 100, output: 10 } },
    ...overrides,
  });

  return {
    db,
    store,
    pricing,
    sessionStore,
    makeRecord,
    usageNotifications: () => usageNotifications,
  };
}

function makeFoldTurn(
  now: number,
  before: { input: number; output: number } | undefined,
  after: { input: number; output: number },
  seq = 1,
) {
  const fold = new Fold(
    "claude",
    "claude-opus-5",
    before === undefined ? undefined : { root: before },
  );
  fold.see({
    kind: "text_delta",
    sessionId: "native-root-1",
    agentPath: [],
    seq,
    receivedAt: now,
    text: "reply",
    messageId: `msg-${String(seq)}`,
  });
  fold.see({
    kind: "usage",
    sessionId: "native-root-1",
    agentPath: [],
    seq: seq + 1,
    receivedAt: now + 1,
    usage: { tokens: after },
  });
  fold.end({ status: "completed" });
  return { fold, rows: fold.take(), requests: fold.takeRequests() };
}

describe("usage attribution, idempotent replay, and append transaction atomicity", () => {
  it("resolves chat attribution via spokeIn on the session side without passing SessionRecord to usage", () => {
    const now = Date.UTC(2026, 11, 29, 10, 0, 0);
    const { store, pricing, sessionStore, makeRecord } = openUsageFixture(now);

    const sharedContext = makeRecord({
      id: "sess-shared",
      conversationId: null,
      projectId: "proj-1",
      taskId: null,
      spokeIn: "chat-active",
      chargedUsage: null,
    });
    sessionStore.insert(sharedContext);

    const { fold, rows, requests } = makeFoldTurn(
      now,
      undefined,
      { input: 500, output: 50 },
      1,
    );
    sessionStore.append(sharedContext, rows, fold, null, requests, null);

    const storedRow = store.get(
      "SELECT conversation_id, session_id, agent_id, provider, native_root, total FROM usage WHERE session_id = ?",
      sharedContext.id,
    );
    expect(storedRow).toMatchObject({
      conversation_id: "chat-active",
      session_id: "sess-shared",
      agent_id: "agent-1",
      provider: "claude",
      native_root: "native-root-1",
      total: 550,
    });

    const ledger = new UsageLedger(store, { pricing, now: () => now + 1000 });
    expect(ledger.conversation("chat-active")?.total).toBe(550);
  });

  it("charges duplicate request replays only once across charge, append, and reconcileRequests", () => {
    const now = Date.UTC(2026, 11, 29, 11, 0, 0);
    const { store, pricing, sessionStore, makeRecord } = openUsageFixture(now);

    const record = makeRecord({ chargedUsage: null });
    sessionStore.insert(record);
    store.run(
      "INSERT INTO task_run (id, task_id, status, session_id, created_at, started_at) VALUES ('run-1', 'task-1', 'running', ?, ?, ?)",
      record.id,
      now,
      now,
    );

    // 1. Direct `charge` replay with the same unique key charges once.
    const owner = {
      sessionId: record.id,
      agentId: record.agentId,
      conversationId: "chat-own",
      taskId: record.taskId,
      provider: record.runtime,
      nativeRoot: record.nativeId,
    };
    const directUsage = usageBetween(undefined, { input: 1000, output: 100 });
    const entry = {
      key: "direct-key-1",
      source: "live" as const,
      runId: "run-1",
      model: "claude-opus-5",
      usage: directUsage,
      cacheReported: false,
      cacheWrite1h: null,
      thread: "native-root-1",
      parent: null,
      turn: "turn-1",
      at: now,
    };
    expect(charge(store, pricing, owner, entry)).toBe(1);
    expect(charge(store, pricing, owner, entry)).toBe(0);

    // 2. Replaying the same Fold + requests through `SessionStore.append` charges once.
    const { fold, rows, requests } = makeFoldTurn(
      now + 10,
      undefined,
      { input: 2000, output: 200 },
      10,
    );
    sessionStore.append(record, rows, fold, null, requests, "run-1");
    sessionStore.append(record, [], fold, null, requests, "run-1");

    // 3. Replaying identical native requests through `reconcileRequests` charges once.
    const nativeBatch = [
      {
        key: "response:req-99",
        thread: "native-root-1",
        parent: null,
        turn: "turn-2",
        source: "response" as const,
        model: "claude-opus-5",
        tokens: { input: 300, output: 30 },
        at: now + 20,
      },
    ];
    const reconcileOwner = { ...owner, model: record.model };
    expect(
      reconcileRequests(store, pricing, reconcileOwner, nativeBatch, "run-1"),
    ).toBe(1);
    expect(
      reconcileRequests(store, pricing, reconcileOwner, nativeBatch, "run-1"),
    ).toBe(0);

    expect(
      store.value("SELECT count(*) FROM usage WHERE session_id = ?", record.id),
    ).toBe(3);

    const taskUsage = computeTaskUsage(store, "task-1", false, pricing);
    expect(taskUsage.totals.tokens).toMatchObject({
      requests: 3,
      total: 1100 + 2200 + 330,
    });
  });

  it("rolls back transcript, usage ledger, baseline, and in-memory record on mid-transaction failure", () => {
    const now = Date.UTC(2026, 11, 29, 12, 0, 0);
    const { db, store, sessionStore, makeRecord, usageNotifications } =
      openUsageFixture(now);

    const initialBaseline = { root: { input: 100, output: 10 } };
    const record = makeRecord({
      chargedUsage: initialBaseline,
      usageSeq: 0,
      lastSeq: 0,
      model: "claude-opus-5",
    });
    sessionStore.insert(record);

    // Fail right when `append` persists `charged_usage` / `last_seq` AFTER `session_entry`
    // and `usage` have already executed inside the same SQLite transaction.
    db.exec(`
      CREATE TRIGGER fail_session_baseline_update
      BEFORE UPDATE OF charged_usage ON session
      WHEN NEW.id = 'sess-1'
      BEGIN
        SELECT RAISE(ABORT, 'simulated mid-tx baseline failure');
      END;
    `);

    const { fold, rows, requests } = makeFoldTurn(
      now + 100,
      initialBaseline.root,
      { input: 350, output: 40 },
      5,
    );

    expect(() => {
      sessionStore.append(record, rows, fold, 77, requests, null);
    }).toThrow("simulated mid-tx baseline failure");

    // SQLite must have rolled back transcript, usage ledger, usage_seq, and baseline together.
    expect(
      store.value(
        "SELECT count(*) FROM session_entry WHERE session_id = ?",
        record.id,
      ),
    ).toBe(0);
    expect(
      store.value("SELECT count(*) FROM usage WHERE session_id = ?", record.id),
    ).toBe(0);
    const persisted = store.get(
      "SELECT last_seq, remote_seq, usage_seq, charged_usage FROM session WHERE id = ?",
      record.id,
    );
    expect(persisted?.last_seq).toBe(0);
    expect(persisted?.remote_seq).toBeNull();
    expect(persisted?.usage_seq).toBeNull();
    expect(parseChargedBaseline(persisted?.charged_usage)).toEqual(
      initialBaseline,
    );

    // In-memory SessionRecord and onUsage callback must stay untouched on rollback.
    expect(record.lastSeq).toBe(0);
    expect(record.remoteSeq).toBeNull();
    expect(record.usageSeq).toBe(0);
    expect(record.chargedUsage).toEqual(initialBaseline);
    expect(usageNotifications()).toBe(0);

    // Once the transient failure clears, retrying commits all three atomically.
    db.exec("DROP TRIGGER fail_session_baseline_update;");
    sessionStore.append(record, rows, fold, 77, requests, null);

    expect(
      store.value(
        "SELECT count(*) FROM session_entry WHERE session_id = ?",
        record.id,
      ),
    ).toBe(1);
    expect(
      store.value("SELECT total FROM usage WHERE session_id = ?", record.id),
    ).toBe(280);
    const committed = store.get(
      "SELECT last_seq, remote_seq, usage_seq, charged_usage FROM session WHERE id = ?",
      record.id,
    );
    expect(committed?.last_seq).toBe(1);
    expect(committed?.remote_seq).toBe(77);
    expect(committed?.usage_seq).toBe(6);
    expect(parseChargedBaseline(committed?.charged_usage)).toEqual({
      root: { input: 350, output: 40 },
    });
    expect(record.lastSeq).toBe(1);
    expect(record.remoteSeq).toBe(77);
    expect(record.usageSeq).toBe(6);
    expect(record.chargedUsage).toEqual({ root: { input: 350, output: 40 } });
    expect(usageNotifications()).toBe(1);
  });

  it("rolls back earlier usage inserts and transcript when a later usage insert fails mid-transaction", () => {
    const now = Date.UTC(2026, 11, 29, 13, 0, 0);
    const { db, store, sessionStore, makeRecord, usageNotifications } =
      openUsageFixture(now);

    const initialBaseline = { root: { input: 50, output: 5 } };
    const record = makeRecord({ chargedUsage: initialBaseline, lastSeq: 0 });
    sessionStore.insert(record);

    const fold = new Fold("claude", "claude-opus-5", initialBaseline);
    fold.see({
      kind: "text_delta",
      sessionId: "native-root-1",
      agentPath: [],
      seq: 1,
      receivedAt: now,
      text: "step",
      messageId: "m1",
    });
    fold.see({
      kind: "usage",
      sessionId: "native-root-1",
      agentPath: [],
      seq: 2,
      receivedAt: now + 1,
      usage: { tokens: { input: 150, output: 15 } },
    });
    fold.see({
      kind: "usage",
      sessionId: "native-root-1",
      agentPath: [],
      seq: 3,
      receivedAt: now + 2,
      usage: { tokens: { input: 250, output: 25 } },
    });
    fold.end({ status: "completed" });
    const rows = fold.take();
    const requests = fold.takeRequests();
    expect(requests).toHaveLength(2);

    // Abort on the 2nd request row (`seq: 3`, index 1) after the 1st usage row already inserted.
    db.exec(`
      CREATE TRIGGER fail_second_usage_insert
      BEFORE INSERT ON usage
      WHEN NEW.request_key LIKE '%:3:1'
      BEGIN
        SELECT RAISE(ABORT, 'simulated second usage insert failure');
      END;
    `);

    expect(() => {
      sessionStore.append(record, rows, fold, null, requests, null);
    }).toThrow("simulated second usage insert failure");

    expect(
      store.value(
        "SELECT count(*) FROM session_entry WHERE session_id = ?",
        record.id,
      ),
    ).toBe(0);
    expect(
      store.value("SELECT count(*) FROM usage WHERE session_id = ?", record.id),
    ).toBe(0);
    expect(
      parseChargedBaseline(
        store.get("SELECT charged_usage FROM session WHERE id = ?", record.id)
          ?.charged_usage,
      ),
    ).toEqual(initialBaseline);
    expect(record.chargedUsage).toEqual(initialBaseline);
    expect(usageNotifications()).toBe(0);
  });
});
