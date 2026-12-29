/*
 * Track S (Sessions) TS resilience & boundary regression tests.
 *
 * Covers:
 * - Atomic SQLite commit failure rollback (persisted cursor, charged_usage, and Live turn.rows)
 * - Commit-ok / ack-lost replay idempotency (zero duplicate rows, usage charges, or tool results)
 * - Parent turn ending while a background native child task continues running
 * - Stale SSH session replay protection across async resume & reconcile (postmortem #083)
 * - Stale daemon/instance cleanup & post-closing registration isolation (postmortem #099)
 * - Module dependency & ownership boundary invariants (S -> U only; zero S -> task SQL writes)
 *
 * Headless only; never touches `~/.yuki`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { scriptedRuntime } from "./fixtures/oar-free-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectPresent } from "../../../test/expect-present";
import { Fold } from "../src/sessions/fold";
import { SessionLifecycle } from "../src/sessions/lifecycle";
import { Live, type SessionRecord, Unavailable } from "../src/sessions";
import { resumeStream } from "../src/sessions/rejoin";
import {
  BASE_TIME,
  createFakeSession,
  insertReplaySession,
  openReplayStore,
} from "./session-fold-replay-fixtures";

function makeRemoteLive(record: SessionRecord): Live {
  const fake = createFakeSession(record.nativeId ?? record.id);
  return new Live({
    record,
    session: fake.session,
    resumed: true,
    instructed: true,
    remote: true,
    warn: () => {},
    onCommit: () => {},
    onChange: () => {},
    onIdle: () => {},
    onContext: () => {},
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Session resilience & recovery invariants", () => {
  it("rolls back SQLite transcript, cursor, charged_usage, and Live turn.rows atomically when commit fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    const { database, db, store, sessions } = openReplayStore();
    try {
      const record = insertReplaySession(sessions, {
        id: "sess-tx-fail",
        runtime: "claude",
        nativeId: "native-tx-fail",
        model: "claude-opus-5",
      });

      // Commit baseline seq=1 so we can verify rollback preserves prior persisted state.
      const seedFold = new Fold("claude", "claude-opus-5", undefined, false);
      const seedUser = seedFold.user("seed", BASE_TIME);
      sessions.append(record, [seedUser], seedFold, 10, [], null);
      expect(record.lastSeq).toBe(1);
      expect(record.remoteSeq).toBe(10);

      const warnings: string[] = [];
      const fake = createFakeSession("native-tx-fail");
      const live = new Live({
        record,
        session: fake.session,
        resumed: false,
        instructed: true,
        warn: (msg) => {
          warnings.push(msg);
        },
        onCommit: (open, rows, fold, seq, requests, runId) => {
          sessions.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });

      const outcomePromise = live.prompt("trigger commit failure");
      await Promise.resolve();
      // Prompt briefing committed cleanly at lastSeq=2.
      expect(record.lastSeq).toBe(2);

      // Inject a SQLite failure inside the transaction on the final `UPDATE session` step so
      // earlier INSERTs (session_entry + usage) within the same transaction MUST roll back atomically!
      db.exec(`
        CREATE TRIGGER fail_session_update
        BEFORE UPDATE ON session
        BEGIN
          SELECT RAISE(ABORT, 'simulated disk full on session commit');
        END;
      `);

      // Emit text + usage + tool_call_started + tool_call_ended -> triggers atomic commit & ABORT!
      fake.emit(
        { kind: "text_delta", text: "Uncommitted draft", messageId: "m1" },
        { seq: 11, receivedAt: BASE_TIME + 11 },
      );
      fake.emit(
        {
          kind: "usage",
          usage: { tokens: { input: 500, output: 100, cacheRead: 50 } },
        },
        { seq: 12, receivedAt: BASE_TIME + 12 },
      );
      fake.emit(
        { kind: "tool_call_started", callId: "c1", tool: "Bash", input: "{}" },
        { seq: 13, receivedAt: BASE_TIME + 13 },
      );
      fake.emit(
        {
          kind: "tool_call_ended",
          callId: "c1",
          result: "ok",
          content: [{ type: "text", text: "ran" }],
        },
        { seq: 14, receivedAt: BASE_TIME + 14 },
      );

      expect(
        warnings.some((w) =>
          w.includes("simulated disk full on session commit"),
        ),
      ).toBe(true);

      // Persisted SQLite state AND in-memory SessionRecord must remain untouched at pre-failure values.
      const persisted = expectPresent(sessions.get("sess-tx-fail"));
      expect(persisted.lastSeq).toBe(2);
      expect(persisted.remoteSeq).toBe(10);
      expect(persisted.usageSeq).toBeNull();
      expect(persisted.chargedUsage).toBeNull();
      expect(record.lastSeq).toBe(2);
      expect(record.remoteSeq).toBe(10);
      expect(store.value("SELECT COUNT(*) FROM usage")).toBe(0);
      expect(
        store.value(
          "SELECT COUNT(*) FROM session_entry WHERE session_id = 'sess-tx-fail'",
        ),
      ).toBe(2);

      // Drop trigger before turn_ended so DB recovers: because pending rows & usage requests were NOT
      // consumed when the earlier commit failed, turn_ended atomically commits ALL unsaved rows (seq 11..14)
      // + usage (seq 12) + remote_seq (15) + charged_usage together — zero dropped messages or usage!
      db.exec("DROP TRIGGER fail_session_update;");
      fake.emit(
        { kind: "turn_ended", outcome: { kind: "completed" } },
        { seq: 15, receivedAt: BASE_TIME + 15 },
      );
      const outcome = await outcomePromise;
      expect(outcome.end).toEqual({ status: "completed" });
      expect(outcome.rows.map((r) => r.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
      ]);
      const recovered = expectPresent(sessions.get("sess-tx-fail"));
      expect(recovered.lastSeq).toBe(4);
      expect(recovered.remoteSeq).toBe(15);
      expect(recovered.usageSeq).toBe(12);
      expect(recovered.chargedUsage).toEqual({
        root: { input: 500, output: 100, cacheRead: 50 },
      });
      expect(store.value("SELECT COUNT(*) FROM usage")).toBe(1);
      expect(
        store.value(
          "SELECT COUNT(*) FROM session_entry WHERE session_id = 'sess-tx-fail'",
        ),
      ).toBe(4);
      await live.release();
    } finally {
      db.close();
      database.cleanup();
    }
  });

  it("keeps persisted remote_seq and charged_usage frozen when commit fails through turn_ended so restart replay recovers events 11-15 cleanly", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    const { database, db, store, sessions } = openReplayStore();
    try {
      const record = insertReplaySession(sessions, {
        id: "sess-tx-restart",
        runtime: "claude",
        nativeId: "native-tx-restart",
        model: "claude-opus-5",
      });

      const seedFold = new Fold("claude", "claude-opus-5", undefined, false);
      sessions.append(
        record,
        [seedFold.user("seed", BASE_TIME)],
        seedFold,
        10,
        [],
        null,
      );
      expect(record.lastSeq).toBe(1);
      expect(record.remoteSeq).toBe(10);

      const warnings: string[] = [];
      const daemon = createFakeSession("native-tx-restart");
      const live1 = new Live({
        record,
        session: daemon.session,
        resumed: false,
        instructed: true,
        warn: (msg) => {
          warnings.push(msg);
        },
        onCommit: (open, rows, fold, seq, requests, runId) => {
          sessions.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });

      const run1 = live1.prompt("run during db outage");
      await Promise.resolve();
      expect(record.lastSeq).toBe(2);

      // DB outage lasts through the entire remainder of the turn (seq 11..15).
      db.exec(`
        CREATE TRIGGER fail_session_outage
        BEFORE UPDATE ON session
        BEGIN
          SELECT RAISE(ABORT, 'db unavailable through turn end');
        END;
      `);

      daemon.emit(
        { kind: "text_delta", text: "Checking files", messageId: "m1" },
        { seq: 11, receivedAt: BASE_TIME + 11 },
      );
      daemon.emit(
        {
          kind: "usage",
          usage: { tokens: { input: 500, output: 100, cacheRead: 50 } },
        },
        { seq: 12, receivedAt: BASE_TIME + 12 },
      );
      daemon.emit(
        { kind: "tool_call_started", callId: "c1", tool: "Bash", input: "{}" },
        { seq: 13, receivedAt: BASE_TIME + 13 },
      );
      daemon.emit(
        {
          kind: "tool_call_ended",
          callId: "c1",
          result: "ok",
          content: [{ type: "text", text: "ran" }],
        },
        { seq: 14, receivedAt: BASE_TIME + 14 },
      );
      daemon.emit(
        { kind: "turn_ended", outcome: { kind: "completed" } },
        { seq: 15, receivedAt: BASE_TIME + 15 },
      );

      const outcome1 = await run1;
      expect(outcome1.end).toEqual({ status: "completed" });
      // Failed commits must NEVER pollute outcome.rows or advance persisted cursor/baseline.
      expect(outcome1.rows).toHaveLength(1);
      expect(outcome1.rows[0]?.role).toBe("user");
      expect(
        warnings.some((w) => w.includes("db unavailable through turn end")),
      ).toBe(true);

      const frozen = expectPresent(sessions.get("sess-tx-restart"));
      expect(frozen.lastSeq).toBe(2);
      expect(frozen.remoteSeq).toBe(10);
      expect(frozen.usageSeq).toBeNull();
      expect(frozen.chargedUsage).toBeNull();
      expect(store.value("SELECT COUNT(*) FROM usage")).toBe(0);
      expect(
        store.value(
          "SELECT COUNT(*) FROM session_entry WHERE session_id = 'sess-tx-restart'",
        ),
      ).toBe(2);

      live1.detach();

      // DB recovers and host restarts/reattaches from persisted `remoteSeq` (10).
      db.exec("DROP TRIGGER fail_session_outage;");
      const reloaded = expectPresent(sessions.get("sess-tx-restart"));
      expect(reloaded.remoteSeq).toBe(10);

      const live2 = new Live({
        record: reloaded,
        session: daemon.session,
        resumed: true,
        instructed: true,
        skipBefore: reloaded.remoteSeq ?? -1,
        underWay: true,
        warn: () => {},
        onCommit: (open, rows, fold, seq, requests, runId) => {
          sessions.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });

      const resumedOutcome = await expectPresent(live2.rejoined);
      expect(resumedOutcome.end).toEqual({ status: "completed" });

      // All events 11..15 are recovered into SQLite with zero skipped messages and exactly 1 usage row.
      const finalRecord = expectPresent(sessions.get("sess-tx-restart"));
      expect(finalRecord.lastSeq).toBe(4);
      expect(finalRecord.remoteSeq).toBe(15);
      expect(finalRecord.usageSeq).toBe(12);
      expect(finalRecord.chargedUsage).toEqual({
        root: { input: 500, output: 100, cacheRead: 50 },
      });
      expect(
        sessions.turnRows("sess-tx-restart", 0).map((r) => r.role),
      ).toEqual(["user", "user", "assistant", "toolResult"]);
      expect(
        store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = 'sess-tx-restart'",
        ),
      ).toBe(1);
      const totalUsage = sessions.usage(finalRecord);
      expect(totalUsage.input + totalUsage.cacheRead).toBe(500);
      expect(totalUsage.output).toBe(100);

      await live2.release();
    } finally {
      db.close();
      database.cleanup();
    }
  });

  it("replays idempotently after commit-ok / ack-lost with zero duplicate rows, usage charges, or tool results", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    const { database, db, store, sessions } = openReplayStore();
    try {
      const record = insertReplaySession(sessions, {
        id: "sess-ack-lost",
        runtime: "claude",
        nativeId: "native-ack-lost",
        model: "claude-opus-5",
      });

      // Phase 1: Host receives seq 1..5, commits rows + usage + remote_seq=5, then detaches before daemon acks.
      const daemon = createFakeSession("native-ack-lost");
      const live1 = new Live({
        record,
        session: daemon.session,
        resumed: false,
        instructed: true,
        warn: () => {},
        onCommit: (open, rows, fold, seq, requests, runId) => {
          sessions.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });

      const run1 = live1.prompt("Run tool once");
      await Promise.resolve();
      daemon.emit(
        { kind: "text_delta", text: "Calling tool", messageId: "m1" },
        { seq: 1, receivedAt: BASE_TIME + 1 },
      );
      daemon.emit(
        {
          kind: "tool_call_started",
          callId: "tool-1",
          tool: "Read",
          input: '{"path":"a.ts"}',
        },
        { seq: 2, receivedAt: BASE_TIME + 2 },
      );
      daemon.emit(
        {
          kind: "usage",
          usage: { tokens: { input: 1000, output: 120, cacheRead: 200 } },
        },
        { seq: 3, receivedAt: BASE_TIME + 3 },
      );
      daemon.emit(
        {
          kind: "tool_call_ended",
          callId: "tool-1",
          result: "ok",
          content: [{ type: "text", text: "file-content" }],
        },
        { seq: 4, receivedAt: BASE_TIME + 4 },
      );

      // Host committed through seq 4, then disconnects/restarts (ack lost to daemon).
      expect(record.remoteSeq).toBe(4);
      const usageCountBefore = Number(
        store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = 'sess-ack-lost'",
        ),
      );
      expect(usageCountBefore).toBe(1);
      live1.detach();
      await run1;

      // Phase 2: Daemon keeps full retained prefix (seq 1..4) AND emits seq 5..7 while host was away.
      daemon.emit(
        { kind: "text_delta", text: "Done reading.", messageId: "m2" },
        { seq: 5, receivedAt: BASE_TIME + 5 },
      );
      daemon.emit(
        {
          kind: "usage",
          usage: { tokens: { input: 1400, output: 180, cacheRead: 200 } },
        },
        { seq: 6, receivedAt: BASE_TIME + 6 },
      );
      daemon.emit(
        { kind: "turn_ended", outcome: { kind: "completed" } },
        { seq: 7, receivedAt: BASE_TIME + 7 },
      );

      // Restarted host reattaches from persisted `record.remoteSeq` (4) and `chargedUsage`.
      const reloaded = expectPresent(sessions.get("sess-ack-lost"));
      expect(reloaded.remoteSeq).toBe(4);
      expect(reloaded.usageSeq).toBe(3);

      const live2 = new Live({
        record: reloaded,
        session: daemon.session,
        resumed: true,
        instructed: true,
        skipBefore: reloaded.remoteSeq ?? -1,
        underWay: true,
        warn: () => {},
        onCommit: (open, rows, fold, seq, requests, runId) => {
          sessions.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });

      const resumedOutcome = await expectPresent(live2.rejoined);
      expect(resumedOutcome.end).toEqual({ status: "completed" });

      // Transcript has exactly 4 rows: user, assistant(toolCall), toolResult(tool-1), assistant("Done reading.").
      const persistedRows = sessions.turnRows("sess-ack-lost", 0);
      expect(persistedRows.map((r) => r.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      const toolResults = persistedRows.filter((r) => r.role === "toolResult");
      expect(toolResults).toHaveLength(1);

      // Usage ledger has exactly 2 non-duplicated requests and total tokens match cumulative delta (1400 in, 180 out).
      const usageCountAfter = Number(
        store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = 'sess-ack-lost'",
        ),
      );
      expect(usageCountAfter).toBe(2);
      const totalUsage = sessions.usage(
        expectPresent(sessions.get("sess-ack-lost")),
      );
      expect(totalUsage.input + totalUsage.cacheRead).toBe(1400);
      expect(totalUsage.output).toBe(180);

      // Re-submitting an identical request key directly into `append` is also idempotent (0 extra charge).
      const dupFold = new Fold(
        "claude",
        "claude-opus-5",
        reloaded.chargedUsage ?? undefined,
      );
      const duplicateDelta = {
        model: "claude-opus-5",
        usage: {
          input: 800,
          output: 120,
          cacheRead: 200,
          cacheWrite: 0,
          totalTokens: 1120,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        cacheReported: true,
        cacheWrite1h: null,
        aggregate: false,
        thread: "native-ack-lost",
        parent: null,
        turn: null,
        seq: 99,
        at: BASE_TIME + 99,
      };
      sessions.append(reloaded, [], dupFold, 7, [duplicateDelta], null);
      const countOnce = Number(
        store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = 'sess-ack-lost'",
        ),
      );
      sessions.append(reloaded, [], dupFold, 7, [duplicateDelta], null);
      const countTwice = Number(
        store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = 'sess-ack-lost'",
        ),
      );
      expect(countTwice).toBe(countOnce);

      await live2.release();
    } finally {
      db.close();
      database.cleanup();
    }
  });

  it("allows a standard background native child to keep running after parent turn ends without polluting parent transcript", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);

    const { database, db, sessions } = openReplayStore();
    try {
      const record = insertReplaySession(sessions, {
        id: "sess-parent-child",
        runtime: "codex",
        nativeId: "root-thread",
        model: "gpt-5.4",
      });

      const fake = createFakeSession("root-thread");
      const live = new Live({
        record,
        session: fake.session,
        resumed: false,
        instructed: true,
        warn: () => {},
        onCommit: (open, rows, fold, seq, requests, runId) => {
          sessions.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });

      const turnPromise = live.prompt("Spawn background worker");
      await Promise.resolve();

      // Start a standard background child that emits its own task_ended after the parent turn completes.
      fake.emit(
        {
          kind: "task_started",
          taskType: "agent",
          taskId: "bg-normal",
          childSessionId: "child-thread-1",
          description: "Background reviewer",
          background: true,
        },
        { seq: 1, receivedAt: BASE_TIME + 1 },
      );
      fake.emit(
        { kind: "text_delta", text: "Parent finished.", messageId: "m1" },
        { seq: 2, receivedAt: BASE_TIME + 2 },
      );
      // Parent turn ends while `bg-normal` is still running!
      fake.emit(
        { kind: "turn_ended", outcome: { kind: "completed" } },
        { seq: 3, receivedAt: BASE_TIME + 3 },
      );

      const outcome = await turnPromise;
      expect(outcome.end).toEqual({ status: "completed" });
      expect(live.running).toBe(false);

      // Standard background child MUST still be running after parent turn ends.
      const childKey = JSON.stringify(["root-thread", "bg-normal"]);
      expect(
        live.nativeChildren.view().find((c) => c.id === childKey)?.status,
      ).toBe("running");

      // Background child keeps emitting output and finishes AFTER parent turn ended.
      fake.emit(
        { kind: "text_delta", text: "Post-parent finding." },
        { sessionId: "child-thread-1", seq: 4, receivedAt: BASE_TIME + 4 },
      );
      fake.emit(
        {
          kind: "task_ended",
          taskId: "bg-normal",
          status: "completed",
          output: "All checks green",
        },
        { seq: 5, receivedAt: BASE_TIME + 5 },
      );

      const finalChild = live.nativeChildren
        .view()
        .find((c) => c.id === childKey);
      expect(finalChild?.status).toBe("completed");
      expect(finalChild?.output).toBe("All checks green");

      // Child text MUST NOT pollute parent transcript.
      const parentTranscript = sessions.turnRows("sess-parent-child", 0);
      expect(
        parentTranscript.some(
          (row) =>
            row.role === "assistant" &&
            JSON.stringify(row).includes("Post-parent finding."),
        ),
      ).toBe(false);

      await live.release();
    } finally {
      db.close();
      database.cleanup();
    }
  });

  it("rejects stale SSH resume when session nativeId changes across await reconcile (postmortem #083)", async () => {
    const { database, db, store, sessions } = openReplayStore();
    try {
      const record = insertReplaySession(sessions, {
        id: "sess-stale-083",
        runtime: "codex",
        nativeId: "old-native-id",
        model: "gpt-5.4",
      });

      const fake = createFakeSession("old-native-id");
      const runtime = scriptedRuntime({
        id: "codex",
        brand: { name: "codex", icon: null },
        turn: () => {},
      });
      const remote: Parameters<typeof resumeStream>[1] = {
        get: () => runtime,
        servedOf: () => undefined,
        resume: async () => {
          await Promise.resolve();
          return {
            session: fake.session,
            underWay: false,
            dead: false,
            additionalDirectories: [],
            rustSignature: undefined,
            reason: null,
            pendingRequests: [],
          };
        },
      };

      const reconcileGate = Promise.withResolvers<void>();
      const resPromise = resumeStream(
        record,
        remote,
        {
          records: sessions,
          mcp: undefined,
          closing: () => false,
          isLeader: () => false,
          bugReview: () => false,
          reconcile: async () => {
            // While reconcile awaits, a newer connection takes over with a fresh nativeId.
            store.run(
              "UPDATE session SET native_id = ? WHERE id = ?",
              "new-native-id",
              record.id,
            );
            reconcileGate.resolve();
          },
          stopped: () => {},
        },
        {
          tools: undefined,
          taskRunId: null,
          observing: false,
          browserServer: undefined,
        },
      );

      await reconcileGate.promise;
      const result = await resPromise;
      expect(result).toEqual({
        gone: true,
        why: "the owner of the session changed",
      });
    } finally {
      db.close();
      database.cleanup();
    }
  });

  it("isolates stale instance release/detach callbacks and rejects post-closing registration (postmortem #099)", async () => {
    const { database, db, sessions } = openReplayStore();
    try {
      const record = insertReplaySession(sessions, {
        id: "sess-099",
        runtime: "codex",
        nativeId: "native-099",
        model: "gpt-5.4",
      });
      const lateRecord = insertReplaySession(sessions, {
        id: "sess-late-099",
        runtime: "codex",
        nativeId: "native-late-099",
        model: "gpt-5.4",
      });

      const flush = vi.fn();
      const changed = vi.fn();
      const lifecycle = new SessionLifecycle({
        changed: (id) => {
          changed(id);
        },
        pushChildren: () => {},
        flush: (live) => {
          flush(live);
        },
        drain: () => {},
        warn: () => {},
      });

      const oldLive = makeRemoteLive(record);
      const newLive = makeRemoteLive(record);
      const newReleaseSpy = vi.spyOn(newLive, "release");
      const newDetachSpy = vi.spyOn(newLive, "detach");

      lifecycle.register(oldLive);
      await lifecycle.release(oldLive);
      lifecycle.register(newLive);

      // Stale callback from `oldLive` MUST NOT evict or release `newLive`.
      flush.mockClear();
      changed.mockClear();
      await lifecycle.release(oldLive);
      expect(lifecycle.active.get("sess-099")).toBe(newLive);
      expect(newReleaseSpy).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();

      // Closing rejects late registrations (stale daemon handshake arriving after host shutdown begins).
      lifecycle.closing();
      const lateLive = makeRemoteLive(lateRecord);
      expect(() => {
        lifecycle.register(lateLive);
      }).toThrow(Unavailable);
      expect(lifecycle.active.has("sess-late-099")).toBe(false);

      await lifecycle.closeAll();
      expect(newDetachSpy).toHaveBeenCalledOnce();
      expect(lifecycle.active.size).toBe(0);
      await lateLive.release();
    } finally {
      db.close();
      database.cleanup();
    }
  });

  it("enforces Track S module boundaries: zero usage->sessions back-edges and zero sessions->task SQL writes", () => {
    const hostSrc = resolve(import.meta.dirname, "../src");

    // 1. usage/** must never import from sessions/
    const usageDir = join(hostSrc, "usage");
    for (const file of readdirSync(usageDir)) {
      if (!file.endsWith(".ts")) {
        continue;
      }
      const content = readFileSync(join(usageDir, file), "utf8");
      expect(content, `usage/${file} must not import sessions/`).not.toMatch(
        /from\s+["'][^"']*sessions\//u,
      );
    }

    // 2. sessions/** must never write to task or task_run tables
    const sessionsDir = join(hostSrc, "sessions");
    for (const file of readdirSync(sessionsDir)) {
      if (!file.endsWith(".ts")) {
        continue;
      }
      const content = readFileSync(join(sessionsDir, file), "utf8");
      expect(
        content,
        `sessions/${file} must not write task/task_run SQL tables`,
      ).not.toMatch(
        /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+task(?:_run)?\b/iu,
      );
    }
  });
});
