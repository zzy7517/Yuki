/*
 * Phase 2 P6 top cross-module acceptance replay suite:
 *
 * Task running on an SSH machine disconnects at:
 *   (a) right after start,
 *   (b) mid-tool execution,
 *   (c) before SQLite commit (tx rollback) and after SQLite commit (commit-ok / ack-lost),
 * then Host restarts and reattaches to the original session.
 *
 * Verifies exact identical run/session/native identity, idempotent request keys, monotonic
 * cursors, message order, cumulative usage (zero double-charge), exact launch/reattach/commit/
 * settlement counts, and unknown-outcome branches refusing blind retry & unsafe cleanup.
 *
 * Headless temp dirs only; never touches `~/.yuki`.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  sshAttemptFailure,
  sshConnectionDrop,
  sshIsRetryableFailureKind,
  workspaceCleanupVerdict,
  workspaceManualVerdict,
} from "@yuki/native";
import { describe, expect, it } from "vitest";
import { Live } from "../src/sessions";
import { Fold } from "../src/sessions/fold";
import { TaskRunStore } from "../src/tasks/runs";
import {
  BASE_AT,
  createRemoteDaemon,
  createRemoteRunner,
  createTestSessionStore,
  mustBeDefined,
  REMOTE_MACHINE_ID,
  seedRemoteTaskSession,
} from "./p6-ssh-disconnect-harness";
import { CLAUDE, registryOf, until, World } from "./world";

interface CreatedTasks {
  readonly tasks: readonly {
    readonly id: string;
    readonly executionConversationId?: string | null;
  }[];
}

describe("P6 top acceptance replay: SSH disconnect + host restart + reattach", () => {
  it("(a) disconnects right after start, restarts host, reattaches to identical run/session with 1 launch and 0 double-charge", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "repo-p6-after-start");
      mkdirSync(repoDir, { recursive: true });
      const { project } = await world.project(repoDir);
      const worker = await world.agent("RemoteWorker", "claude");
      const { tasks } = await world.call<CreatedTasks>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Disconnect after start",
            status: "backlog",
            assignee: worker.id,
          },
        ],
      });
      const task = mustBeDefined(tasks[0], "task");
      const conversationId = mustBeDefined(
        task.executionConversationId,
        "executionConversationId",
      );

      const sessionsStore = createTestSessionStore(world);
      const sessionId = "sess-p6-after-start";
      const nativeId = "native-p6-after-start";
      const record = seedRemoteTaskSession(sessionsStore, {
        sessionId,
        nativeId,
        taskId: task.id,
        conversationId,
        agentId: worker.id,
        cwd: repoDir,
      });

      const runs = new TaskRunStore(world.host.store);
      const run = runs.create(task.id, REMOTE_MACHINE_ID, null, null, false);
      runs.start(run.id);
      runs.setSession(run.id, sessionId, repoDir);
      runs.running(run.id);

      const daemon = createRemoteDaemon(nativeId);
      const counters = {
        launches: 1,
        reattaches: 0,
        commits: 0,
        settlements: 0,
      };

      // Phase 1: Initial live session sends prompt on SSH, commits user prompt row, then SSH drops immediately.
      const live1 = new Live({
        record,
        session: daemon.session,
        resumed: false,
        instructed: true,
        remote: true,
        warn: () => {},
        onCommit: (open, rows, fold, seq, requests, runId) => {
          counters.commits += 1;
          sessionsStore.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });
      const turn1 = live1.prompt("Execute remote task");
      await until(
        () => mustBeDefined(sessionsStore.get(sessionId)).lastSeq === 1,
        "initial user prompt commit",
      );
      expect(daemon.getPromptCalls()).toBe(1);
      expect(mustBeDefined(sessionsStore.get(sessionId)).remoteSeq).toBeNull();

      // Blood SSH connection drop policy schedules reconnect (not silent abort).
      expect(
        sshConnectionDrop({
          eventGeneration: 1,
          currentGeneration: 1,
          want: true,
          delayIndex: 0,
          ladder: [1000, 2000, 5000],
        }),
      ).toEqual({
        action: "retry",
        nextGeneration: 2,
        nextDelayIndex: 1,
        waitMs: 1000,
      });

      live1.detach();
      await turn1;

      // Remote daemon completes the turn while host is offline.
      daemon.emit(
        {
          kind: "text_delta",
          text: "Completed after reconnect.",
          messageId: "m1",
        },
        10,
      );
      daemon.emit(
        {
          kind: "usage",
          usage: { tokens: { input: 600, output: 80, cacheRead: 100 } },
        },
        11,
      );
      daemon.emit({ kind: "turn_ended", outcome: { kind: "completed" } }, 12);

      // Phase 2: Restarted Host recovers running remote run while SSH is "trying", then reattaches on "online".
      let standing: "online" | "trying" | "down" = "trying";
      const standingListeners = new Set<() => void>();
      const { runner: restartedRunner, activeLives } = createRemoteRunner({
        world,
        sessionsStore,
        projectId: project.id,
        projectName: project.name,
        repoDir,
        workerId: worker.id,
        daemon,
        counters,
        getStanding: () => standing,
        standingListeners,
      });

      restartedRunner.recover();
      restartedRunner.attach();
      expect(runs.get(run.id)?.status).toBe("running");
      expect(counters.reattaches).toBe(0);

      standing = "online";
      for (const listener of standingListeners) {
        listener();
      }
      await restartedRunner.settled(run.id);

      const finalRun = mustBeDefined(runs.get(run.id), "finalRun");
      expect(finalRun.id).toBe(run.id);
      expect(finalRun.sessionId).toBe(sessionId);
      expect(finalRun.status).toBe("completed");
      expect(counters.launches).toBe(1);
      expect(daemon.getPromptCalls()).toBe(1);
      expect(counters.reattaches).toBe(1);
      expect(counters.settlements).toBe(1);

      const persisted = mustBeDefined(sessionsStore.get(sessionId));
      expect(persisted.nativeId).toBe(nativeId);
      expect(persisted.remoteSeq).toBe(12);
      const rows = sessionsStore.turnRows(sessionId, 0);
      expect(rows.map((r) => r.role)).toEqual(["user", "assistant"]);
      expect(
        world.host.store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = ?",
          sessionId,
        ),
      ).toBe(1);
      const usage = sessionsStore.usage(persisted);
      expect(usage.input + usage.cacheRead).toBe(600);
      expect(usage.output).toBe(80);

      for (const live of activeLives) {
        await live.release();
      }
      await restartedRunner.detach();
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("(b) disconnects mid-tool execution, restarts host, reattaches with exact single toolResult, cursors, and cumulative usage", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "repo-p6-mid-tool");
      mkdirSync(repoDir, { recursive: true });
      const { project } = await world.project(repoDir);
      const worker = await world.agent("RemoteWorker", "claude");
      const { tasks } = await world.call<CreatedTasks>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Disconnect mid-tool",
            status: "backlog",
            assignee: worker.id,
          },
        ],
      });
      const task = mustBeDefined(tasks[0], "task");
      const conversationId = mustBeDefined(
        task.executionConversationId,
        "executionConversationId",
      );

      const sessionsStore = createTestSessionStore(world);
      const sessionId = "sess-p6-mid-tool";
      const nativeId = "native-p6-mid-tool";
      const record = seedRemoteTaskSession(sessionsStore, {
        sessionId,
        nativeId,
        taskId: task.id,
        conversationId,
        agentId: worker.id,
        cwd: repoDir,
      });

      const runs = new TaskRunStore(world.host.store);
      const run = runs.create(task.id, REMOTE_MACHINE_ID, null, null, false);
      runs.start(run.id);
      runs.setSession(run.id, sessionId, repoDir);
      runs.running(run.id);

      const daemon = createRemoteDaemon(nativeId);
      const counters = {
        launches: 1,
        reattaches: 0,
        commits: 0,
        settlements: 0,
      };

      const live1 = new Live({
        record,
        session: daemon.session,
        resumed: false,
        instructed: true,
        remote: true,
        warn: () => {},
        onCommit: (open, rows, fold, seq, requests, runId) => {
          counters.commits += 1;
          sessionsStore.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });
      const turn1 = live1.prompt("Run test tool");
      await until(
        () => mustBeDefined(sessionsStore.get(sessionId)).lastSeq === 1,
        "initial user prompt commit",
      );

      // Emit text + tool_call_started + first usage, then SSH disconnects MID-TOOL.
      daemon.emit(
        { kind: "text_delta", text: "Running tool...", messageId: "m1" },
        10,
      );
      daemon.emit(
        {
          kind: "tool_call_started",
          callId: "call-mid-1",
          tool: "Read",
          input: '{"path":"README.md"}',
        },
        11,
      );
      daemon.emit(
        {
          kind: "usage",
          usage: { tokens: { input: 1000, output: 120, cacheRead: 200 } },
        },
        12,
      );

      live1.detach();
      await turn1;

      // While host is down, tool finishes on remote + final text + cumulative usage + turn_ended.
      daemon.emit(
        {
          kind: "tool_call_ended",
          callId: "call-mid-1",
          result: "ok",
          content: [{ type: "text", text: "README contents" }],
        },
        13,
      );
      daemon.emit(
        {
          kind: "text_delta",
          text: "Tool completed cleanly.",
          messageId: "m2",
        },
        14,
      );
      daemon.emit(
        {
          kind: "usage",
          usage: { tokens: { input: 1400, output: 180, cacheRead: 200 } },
        },
        15,
      );
      daemon.emit({ kind: "turn_ended", outcome: { kind: "completed" } }, 16);

      const standingListeners = new Set<() => void>();
      const { runner: restartedRunner, activeLives } = createRemoteRunner({
        world,
        sessionsStore,
        projectId: project.id,
        projectName: project.name,
        repoDir,
        workerId: worker.id,
        daemon,
        counters,
        getStanding: () => "online",
        standingListeners,
      });
      restartedRunner.recover();
      restartedRunner.attach();
      await restartedRunner.settled(run.id);

      const finalRun = mustBeDefined(runs.get(run.id), "finalRun");
      expect(finalRun.id).toBe(run.id);
      expect(finalRun.sessionId).toBe(sessionId);
      expect(finalRun.status).toBe("completed");
      expect(counters.launches).toBe(1);
      expect(daemon.getPromptCalls()).toBe(1);
      expect(counters.reattaches).toBe(1);
      expect(counters.settlements).toBe(1);

      const persisted = mustBeDefined(sessionsStore.get(sessionId));
      expect(persisted.remoteSeq).toBe(16);
      const rows = sessionsStore.turnRows(sessionId, 0);
      expect(rows.map((r) => r.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      expect(rows.filter((r) => r.role === "toolResult")).toHaveLength(1);
      expect(
        world.host.store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = ?",
          sessionId,
        ),
      ).toBe(2);
      const totalUsage = sessionsStore.usage(persisted);
      expect(totalUsage.input + totalUsage.cacheRead).toBe(1400);
      expect(totalUsage.output).toBe(180);

      for (const live of activeLives) {
        await live.release();
      }
      await restartedRunner.detach();
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("(c) survives disconnect both BEFORE SQLite commit (tx rollback) and AFTER SQLite commit (ack-lost) with 0 duplicates and 0 double-charge", async () => {
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "repo-p6-commit-boundary");
      mkdirSync(repoDir, { recursive: true });
      const { project } = await world.project(repoDir);
      const worker = await world.agent("RemoteWorker", "claude");
      const { tasks } = await world.call<CreatedTasks>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Before and after commit",
            status: "backlog",
            assignee: worker.id,
          },
        ],
      });
      const task = mustBeDefined(tasks[0], "task");
      const conversationId = mustBeDefined(
        task.executionConversationId,
        "executionConversationId",
      );

      const sessionsStore = createTestSessionStore(world);
      const sessionId = "sess-p6-commit-boundary";
      const nativeId = "native-p6-commit-boundary";
      const record = seedRemoteTaskSession(sessionsStore, {
        sessionId,
        nativeId,
        taskId: task.id,
        conversationId,
        agentId: worker.id,
        cwd: repoDir,
      });

      const runs = new TaskRunStore(world.host.store);
      const run = runs.create(task.id, REMOTE_MACHINE_ID, null, null, false);
      runs.start(run.id);
      runs.setSession(run.id, sessionId, repoDir);
      runs.running(run.id);

      const daemon = createRemoteDaemon(nativeId);
      const counters = {
        launches: 1,
        reattaches: 0,
        commits: 0,
        settlements: 0,
      };

      // Part 1: Disconnect BEFORE SQLite commit succeeds (simulated rollback on session UPDATE).
      const live1 = new Live({
        record,
        session: daemon.session,
        resumed: false,
        instructed: true,
        remote: true,
        warn: () => {},
        onCommit: (open, rows, fold, seq, requests, runId) => {
          counters.commits += 1;
          sessionsStore.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });
      const turn1 = live1.prompt("Commit boundary test");
      await until(
        () => mustBeDefined(sessionsStore.get(sessionId)).lastSeq === 1,
        "initial user prompt commit",
      );

      world.host.store.run(`
        CREATE TRIGGER p6_fail_commit
        BEFORE UPDATE ON session
        BEGIN
          SELECT RAISE(ABORT, 'simulated crash before SQLite commit');
        END;
      `);

      daemon.emit({ kind: "text_delta", text: "Step 1", messageId: "m1" }, 10);
      daemon.emit(
        {
          kind: "tool_call_started",
          callId: "c-before",
          tool: "Read",
          input: "{}",
        },
        11,
      );
      daemon.emit(
        {
          kind: "usage",
          usage: { tokens: { input: 500, output: 50, cacheRead: 100 } },
        },
        12,
      );
      daemon.emit(
        {
          kind: "tool_call_ended",
          callId: "c-before",
          result: "ok",
          content: [{ type: "text", text: "step1-ok" }],
        },
        13,
      );

      expect(mustBeDefined(sessionsStore.get(sessionId)).remoteSeq).toBeNull();
      expect(mustBeDefined(sessionsStore.get(sessionId)).lastSeq).toBe(1);
      expect(
        world.host.store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = ?",
          sessionId,
        ),
      ).toBe(0);

      live1.detach();
      await turn1;
      world.host.store.run("DROP TRIGGER p6_fail_commit;");

      // Part 2: Restarted host #1 replays seq 10..13, commits atomically (remote_seq=13), then disconnects AFTER commit (ack-lost).
      const afterRollback = mustBeDefined(sessionsStore.get(sessionId));
      const live2 = new Live({
        record: afterRollback,
        session: daemon.session,
        resumed: true,
        instructed: true,
        remote: true,
        skipBefore: afterRollback.remoteSeq ?? -1,
        underWay: true,
        warn: () => {},
        onCommit: (open, rows, fold, seq, requests, runId) => {
          counters.commits += 1;
          sessionsStore.append(open.record, rows, fold, seq, requests, runId);
        },
        onChange: () => {},
        onIdle: () => {},
        onContext: () => {},
      });
      await until(
        () => mustBeDefined(sessionsStore.get(sessionId)).remoteSeq === 13,
        "post-rollback replay to commit seq 13",
      );
      expect(
        world.host.store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = ?",
          sessionId,
        ),
      ).toBe(1);

      live2.detach();
      await mustBeDefined(live2.rejoined);

      // Daemon emits remaining turn events seq 14..16 while host restarts again.
      daemon.emit(
        { kind: "text_delta", text: "Step 2 finished.", messageId: "m2" },
        14,
      );
      daemon.emit(
        {
          kind: "usage",
          usage: { tokens: { input: 900, output: 110, cacheRead: 100 } },
        },
        15,
      );
      daemon.emit({ kind: "turn_ended", outcome: { kind: "completed" } }, 16);

      // Part 3: Restarted host #2 reattaches via TaskRunner from remote_seq=13.
      const standingListeners = new Set<() => void>();
      const { runner: finalRunner, activeLives } = createRemoteRunner({
        world,
        sessionsStore,
        projectId: project.id,
        projectName: project.name,
        repoDir,
        workerId: worker.id,
        daemon,
        counters,
        getStanding: () => "online",
        standingListeners,
      });
      finalRunner.recover();
      finalRunner.attach();
      await finalRunner.settled(run.id);

      expect(runs.get(run.id)?.status).toBe("completed");
      expect(counters.launches).toBe(1);
      expect(daemon.getPromptCalls()).toBe(1);
      expect(counters.reattaches).toBe(1);
      expect(counters.settlements).toBe(1);

      const persisted = mustBeDefined(sessionsStore.get(sessionId));
      expect(persisted.remoteSeq).toBe(16);
      const rows = sessionsStore.turnRows(sessionId, 0);
      expect(rows.map((r) => r.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      expect(rows.filter((r) => r.role === "toolResult")).toHaveLength(1);
      expect(
        world.host.store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = ?",
          sessionId,
        ),
      ).toBe(2);
      const usage = sessionsStore.usage(persisted);
      expect(usage.input + usage.cacheRead).toBe(900);
      expect(usage.output).toBe(110);

      // Direct requestKey idempotency check: re-submitting the same request key charges 0 extra rows.
      const dupFold = new Fold(
        "claude",
        "claude-opus-5",
        persisted.chargedUsage ?? undefined,
      );
      const sameRequestKeyDelta = {
        model: "claude-opus-5",
        usage: {
          input: 400,
          output: 60,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 460,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        cacheReported: true,
        cacheWrite1h: null,
        aggregate: false,
        thread: nativeId,
        parent: null,
        turn: null,
        seq: 777,
        at: BASE_AT + 7770,
      };
      sessionsStore.append(
        persisted,
        [],
        dupFold,
        16,
        [sameRequestKeyDelta],
        run.id,
      );
      const usageAfterFirst = Number(
        world.host.store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = ?",
          sessionId,
        ),
      );
      sessionsStore.append(
        persisted,
        [],
        dupFold,
        16,
        [sameRequestKeyDelta],
        run.id,
      );
      const usageAfterDup = Number(
        world.host.store.value(
          "SELECT COUNT(*) FROM usage WHERE session_id = ?",
          sessionId,
        ),
      );
      expect(usageAfterDup).toBe(usageAfterFirst);

      for (const live of activeLives) {
        await live.release();
      }
      await finalRunner.detach();
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("(d) refuses blind retry on unknown remote outcome or auth/host-key rejection, and refuses unsafe workspace cleanup", async () => {
    // 1. Auth and host-key rejections NEVER retry and NEVER fall back to public relay.
    expect(sshIsRetryableFailureKind("auth")).toBe(false);
    expect(sshIsRetryableFailureKind("host-key")).toBe(false);
    expect(
      sshAttemptFailure({
        attempts: 0,
        delayIndex: 0,
        retryable: true,
        kind: "auth",
        ladder: [1000, 2000],
      }),
    ).toEqual({ action: "stop", nextStatus: "auth-failed", attempts: 1 });
    expect(
      sshAttemptFailure({
        attempts: 0,
        delayIndex: 0,
        retryable: true,
        kind: "host-key",
        ladder: [1000, 2000],
      }),
    ).toEqual({ action: "stop", nextStatus: "error", attempts: 1 });

    // 2. Unreachable SSH machine (unknown remote outcome) settles honestly as interrupted — ZERO blind relaunch!
    const world = await World.start({
      runtimes: registryOf(CLAUDE),
      taskRuns: false,
    });
    try {
      const repoDir = join(world.dataDir, "repo-p6-unknown");
      mkdirSync(repoDir, { recursive: true });
      const { project } = await world.project(repoDir);
      const worker = await world.agent("RemoteWorker", "claude");
      const firstCreate = await world.call<CreatedTasks>("tasks", "create", {
        projectId: project.id,
        clientMutationId: "p6-idempotent-key-1",
        tasks: [
          {
            title: "Unknown outcome task",
            status: "backlog",
            assignee: worker.id,
          },
        ],
      });
      const dupCreate = await world.call<CreatedTasks>("tasks", "create", {
        projectId: project.id,
        clientMutationId: "p6-idempotent-key-1",
        tasks: [
          {
            title: "Unknown outcome task",
            status: "backlog",
            assignee: worker.id,
          },
        ],
      });
      const task = mustBeDefined(firstCreate.tasks[0], "firstCreate task");
      expect(mustBeDefined(dupCreate.tasks[0], "dupCreate task").id).toBe(
        task.id,
      );

      const sessionsStore = createTestSessionStore(world);
      const sessionId = "sess-p6-unknown";
      const nativeId = "native-p6-unknown";
      seedRemoteTaskSession(sessionsStore, {
        sessionId,
        nativeId,
        taskId: task.id,
        conversationId: mustBeDefined(
          task.executionConversationId,
          "executionConversationId",
        ),
        agentId: worker.id,
        cwd: repoDir,
      });

      const runs = new TaskRunStore(world.host.store);
      const run = runs.create(task.id, REMOTE_MACHINE_ID, null, null, false);
      runs.start(run.id);
      runs.setSession(run.id, sessionId, repoDir);
      runs.running(run.id);

      const daemon = createRemoteDaemon(nativeId);
      const counters = {
        launches: 1,
        reattaches: 0,
        commits: 0,
        settlements: 0,
      };
      let standing: "online" | "trying" | "down" = "trying";
      const standingListeners = new Set<() => void>();
      const { runner } = createRemoteRunner({
        world,
        sessionsStore,
        projectId: project.id,
        projectName: project.name,
        repoDir,
        workerId: worker.id,
        daemon,
        counters,
        getStanding: () => standing,
        standingListeners,
      });

      runner.recover();
      runner.attach();
      expect(runs.get(run.id)?.status).toBe("running");

      standing = "down";
      for (const listener of standingListeners) {
        listener();
      }
      await runner.settled(run.id);

      expect(runs.get(run.id)?.status).toBe("interrupted");
      expect(runs.get(run.id)?.finishedAt).not.toBeNull();
      expect(runs.ofTask(task.id)).toHaveLength(1);
      expect(counters.launches).toBe(1);
      expect(daemon.getPromptCalls()).toBe(0);
      expect(counters.reattaches).toBe(0);
      expect(counters.settlements).toBe(0);
      await runner.detach();
    } finally {
      await world.stop();
    }

    // 3. Unknown workspace facts, non-finite timestamps, or unknown identity fail closed (keep workspace).
    expect(
      workspaceCleanupVerdict({
        isLeftover: false,
        machineOnline: true,
        factsState: "unreadable",
        hasTask: true,
        taskStatus: "done",
        archived: false,
        hasChildren: false,
        running: false,
        finishedOn: true,
        mergedDays: 0,
        idleDays: 0,
        keepIgnoredFiles: true,
        aheadZero: true,
        clean: true,
        ignoredAtRisk: false,
        quietDays: 30,
      }),
    ).toEqual({ action: "keep", cause: "unreadable" });

    expect(
      workspaceCleanupVerdict({
        isLeftover: false,
        machineOnline: true,
        factsState: "present",
        hasTask: true,
        taskStatus: "in_review",
        archived: false,
        hasChildren: false,
        running: false,
        finishedOn: false,
        mergedDays: 0,
        idleDays: 0,
        keepIgnoredFiles: true,
        aheadZero: true,
        clean: true,
        ignoredAtRisk: false,
        quietDays: Number.NaN,
      }),
    ).toEqual({
      action: "keep",
      cause: "waiting",
      rule: "merged",
      waiting: { elapsedDays: Number.NaN, afterDays: 0 },
    });

    expect(
      workspaceManualVerdict({
        isLeftover: false,
        claimedNow: true,
        machineOnline: true,
        identityKnown: false,
        running: false,
        factsState: "present",
        clean: true,
        keepIgnoredFiles: false,
        ignoredAtRisk: false,
        discardChanges: true,
        discardIgnoredFiles: true,
      }),
    ).toEqual({ action: "keep", cause: "missing" });
  }, 20_000);
});
