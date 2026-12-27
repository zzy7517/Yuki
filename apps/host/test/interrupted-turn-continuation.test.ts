/*
 * Deterministic unit and integration tests for zero-migration irreversible-interruption
 * one-shot safe automatic continuation (`interrupted-turn-continuation.ts`):
 *
 * - Pure planner tests (`planChatInterruptedContinuation`, `planTaskInterruptedContinuation`)
 *   covering every skip reason including `hasNativeSession: false`.
 * - In-process graceful `stop()` settles turns before exiting and MUST NOT trigger auto-continuation.
 * - Real crash simulation (non-broker host crash leaving `working` + `runFrom` + `native_id`,
 *   or `SIGKILL` of a detached `SessionBroker` mid-turn): settles old turn/run, appends ONE
 *   `yuki-continue-<id>` notice sending literal `"continue"` (never replaying the original prompt
 *   or task brief) on the same session/worktree.
 * - Anti-recursion / at-most-once: crashing or killing the continuation turn itself never triggers
 *   a second continuation (zero crash loop).
 * - Never triggers on normal completion, normal failure, user Stop, `waiting_for_input` / `ask_user`,
 *   archived chat/task/project, newer user message, or non-empty queue.
 * - Alive SessionBroker takes precedence (lossless reattach with NO continuation).
 */
import { sqlText, rowOf, sqlNullableText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentResults,
  ConversationResults,
  MessageView,
  ProjectResults,
  TaskResults,
  TimelineSection,
} from "@yuki/client-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { startHost, type Host } from "../src/host";
import {
  INTERRUPTED_TURN_CONTINUATION_EVENT,
  INTERRUPTED_TURN_CONTINUATION_TEXT,
  interruptedTurnContinuationId,
  planChatInterruptedContinuation,
  planTaskInterruptedContinuation,
  type ChatInterruptedContinuationInput,
  type TaskInterruptedContinuationInput,
} from "../src/sessions/interrupted-turn-continuation";
import { connect, section, until } from "./client";
import { registryOf, runtimeOf, World } from "./world";

const here = dirname(fileURLToPath(import.meta.url));
const scriptedRuntime = join(
  here,
  "..",
  "..",
  "remote",
  "test",
  "fixtures",
  "scripted-runtime.cjs",
);

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
}, 60_000);

function baseChatInput(
  overrides: Partial<ChatInterruptedContinuationInput> = {},
): ChatInterruptedContinuationInput {
  return {
    interruptedReplyId: "reply-1",
    interruptedTriggerId: "user-1",
    interruptedByProcessEnd: true,
    hasNativeSession: true,
    trigger: {
      id: "user-1",
      author: "user",
      kind: "message",
      seq: 1,
      isSlashCommand: false,
      data: {},
    },
    reply: {
      id: "reply-1",
      agentId: "agent-1",
      seq: 2,
      data: {},
    },
    conversation: {
      id: "conv-1",
      archived: false,
      scope: "project",
      kind: "chat",
    },
    projectArchived: false,
    agentAvailable: true,
    continuationExists: false,
    hasNewerUserMessage: false,
    queuedCount: 0,
    ...overrides,
  };
}

function baseTaskInput(
  overrides: Partial<TaskInterruptedContinuationInput> = {},
): TaskInterruptedContinuationInput {
  return {
    interruptedRunId: "run-1",
    interruptedByProcessEnd: true,
    isContinuationRun: false,
    reported: false,
    asked: false,
    isReviewer: false,
    hasNativeSession: true,
    task: {
      id: "task-1",
      workable: true,
      archivedAt: null,
      isPlan: false,
    },
    projectArchived: false,
    agentAvailable: true,
    waitingForQuestion: false,
    continuationExists: false,
    hasOpenRun: false,
    queuedInputCount: 0,
    hasNewerUserMessage: false,
    ...overrides,
  };
}

describe("interrupted turn continuation planners (unit)", () => {
  it("plans a single deterministic continue for eligible interrupted chat turns and skips every safety boundary", () => {
    expect(planChatInterruptedContinuation(baseChatInput())).toEqual({
      kind: "continue",
      continuationId: "yuki-continue-reply-1",
      text: INTERRUPTED_TURN_CONTINUATION_TEXT,
      agentId: "agent-1",
      interruptedReplyId: "reply-1",
    });

    expect(
      planChatInterruptedContinuation(
        baseChatInput({ interruptedByProcessEnd: false }),
      ),
    ).toEqual({ kind: "skip", reason: "not-interrupted-by-process-end" });

    expect(
      planChatInterruptedContinuation(
        baseChatInput({ hasNativeSession: false }),
      ),
    ).toEqual({ kind: "skip", reason: "session-unavailable" });

    expect(
      planChatInterruptedContinuation(
        baseChatInput({
          interruptedReplyId: interruptedTurnContinuationId("reply-0"),
        }),
      ),
    ).toEqual({ kind: "skip", reason: "continuation-interrupted" });

    expect(
      planChatInterruptedContinuation(
        baseChatInput({
          interruptedTriggerId: interruptedTurnContinuationId("reply-0"),
        }),
      ),
    ).toEqual({ kind: "skip", reason: "continuation-interrupted" });

    expect(
      planChatInterruptedContinuation(
        baseChatInput({
          reply: {
            id: "reply-2",
            agentId: "agent-1",
            seq: 4,
            data: { continuationOf: "reply-1" },
          },
        }),
      ),
    ).toEqual({ kind: "skip", reason: "continuation-interrupted" });

    expect(
      planChatInterruptedContinuation(
        baseChatInput({
          conversation: {
            id: "conv-1",
            archived: true,
            scope: "project",
            kind: "chat",
          },
        }),
      ),
    ).toEqual({ kind: "skip", reason: "conversation-archived" });

    expect(
      planChatInterruptedContinuation(baseChatInput({ projectArchived: true })),
    ).toEqual({ kind: "skip", reason: "conversation-archived" });

    expect(
      planChatInterruptedContinuation(baseChatInput({ agentAvailable: false })),
    ).toEqual({ kind: "skip", reason: "agent-unavailable" });

    expect(
      planChatInterruptedContinuation(
        baseChatInput({ continuationExists: true }),
      ),
    ).toEqual({ kind: "skip", reason: "already-continued" });

    expect(
      planChatInterruptedContinuation(
        baseChatInput({ hasNewerUserMessage: true }),
      ),
    ).toEqual({ kind: "skip", reason: "newer-input" });

    expect(
      planChatInterruptedContinuation(baseChatInput({ queuedCount: 1 })),
    ).toEqual({ kind: "skip", reason: "queued-input" });

    expect(
      planChatInterruptedContinuation(
        baseChatInput({
          trigger: {
            id: "user-1",
            author: "user",
            kind: "message",
            seq: 1,
            isSlashCommand: true,
            data: {},
          },
        }),
      ),
    ).toEqual({ kind: "skip", reason: "not-a-user-turn" });
  });

  it("plans a single deterministic continue for eligible interrupted task runs and skips every safety boundary", () => {
    expect(planTaskInterruptedContinuation(baseTaskInput())).toEqual({
      kind: "continue",
      continuationId: "yuki-continue-run-1",
      text: INTERRUPTED_TURN_CONTINUATION_TEXT,
      interruptedRunId: "run-1",
    });

    expect(
      planTaskInterruptedContinuation(
        baseTaskInput({ interruptedByProcessEnd: false }),
      ),
    ).toEqual({ kind: "skip", reason: "not-interrupted-by-process-end" });

    expect(
      planTaskInterruptedContinuation(
        baseTaskInput({ hasNativeSession: false }),
      ),
    ).toEqual({ kind: "skip", reason: "session-unavailable" });

    expect(
      planTaskInterruptedContinuation(
        baseTaskInput({ isContinuationRun: true }),
      ),
    ).toEqual({ kind: "skip", reason: "continuation-interrupted" });

    expect(
      planTaskInterruptedContinuation(
        baseTaskInput({
          interruptedRunId: interruptedTurnContinuationId("run-0"),
        }),
      ),
    ).toEqual({ kind: "skip", reason: "continuation-interrupted" });

    expect(
      planTaskInterruptedContinuation(baseTaskInput({ reported: true })),
    ).toEqual({ kind: "skip", reason: "already-reported" });

    expect(
      planTaskInterruptedContinuation(
        baseTaskInput({ waitingForQuestion: true }),
      ),
    ).toEqual({ kind: "skip", reason: "waiting-for-question" });

    expect(
      planTaskInterruptedContinuation(baseTaskInput({ isReviewer: true })),
    ).toEqual({ kind: "skip", reason: "not-executor-run" });

    expect(
      planTaskInterruptedContinuation(
        baseTaskInput({
          task: {
            id: "task-1",
            workable: false,
            archivedAt: null,
            isPlan: false,
          },
        }),
      ),
    ).toEqual({ kind: "skip", reason: "task-not-workable" });

    expect(
      planTaskInterruptedContinuation(
        baseTaskInput({
          task: {
            id: "task-1",
            workable: true,
            archivedAt: 12_345,
            isPlan: false,
          },
        }),
      ),
    ).toEqual({ kind: "skip", reason: "task-archived" });

    expect(
      planTaskInterruptedContinuation(
        baseTaskInput({ continuationExists: true }),
      ),
    ).toEqual({ kind: "skip", reason: "already-continued" });

    expect(
      planTaskInterruptedContinuation(baseTaskInput({ hasOpenRun: true })),
    ).toEqual({ kind: "skip", reason: "queued-input" });

    expect(
      planTaskInterruptedContinuation(baseTaskInput({ queuedInputCount: 1 })),
    ).toEqual({ kind: "skip", reason: "queued-input" });

    expect(
      planTaskInterruptedContinuation(
        baseTaskInput({ hasNewerUserMessage: true }),
      ),
    ).toEqual({ kind: "skip", reason: "newer-input" });
  });
});

describe("interrupted turn continuation integration", {
  timeout: 120_000,
}, () => {
  it("in-process graceful stop does NOT auto-continue, while an abrupt crash leaving working+runFrom+nativeId auto-continues once with literal 'continue' and prevents recursion", async () => {
    const seenPrompts: string[] = [];
    let holdContinuation = true;

    const makeRuntime = () =>
      registryOf(
        runtimeOf("claude", async (turn) => {
          seenPrompts.push(turn.input);
          if (turn.input === "continue" && !holdContinuation) {
            turn.say("continued cleanly");
            return;
          }
          turn.say("partial output");
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => {
              resolve();
            });
          });
        }),
      );

    // Part A: In-process graceful stop() settles replies before exiting -> MUST NOT auto-continue.
    const graceful1 = await World.start({ runtimes: makeRuntime() });
    const gracefulDir = graceful1.dataDir;
    cleanups.push(() => {
      rmSync(gracefulDir, { recursive: true, force: true });
    });
    const { conversation: gConv } = await graceful1.chat("Graceful", "claude");
    const gSent = await graceful1.send({
      conversationId: gConv.id,
      text: "graceful stop prompt",
    });
    await graceful1.settled(
      gConv.id,
      expectPresent(gSent.replies[0]).id,
      "working",
    );
    await graceful1.halt();

    const promptsAfterGraceful = seenPrompts.length;
    const graceful2 = await World.start({
      runtimes: makeRuntime(),
      dataDir: gracefulDir,
    });
    try {
      await graceful2.follow(`conversations.${gConv.id}`);
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
      expect(seenPrompts.length).toBe(promptsAfterGraceful);
      expect(
        graceful2
          .timeline(gConv.id)
          .filter(
            (row) => row.data.event === INTERRUPTED_TURN_CONTINUATION_EVENT,
          ),
      ).toHaveLength(0);
    } finally {
      await graceful2.stop();
    }

    // Part B: Simulate abrupt host crash (SIGKILL without running stop()) where the reply row
    // stays `working` with `runFrom` and the session has `native_id` persisted in SQLite.
    seenPrompts.length = 0;
    const host1 = await World.start({ runtimes: makeRuntime() });
    const dataDir = host1.dataDir;
    cleanups.push(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    const { conversation } = await host1.chat("ContAgent", "claude");
    const conversationId = conversation.id;
    const sent = await host1.send({
      conversationId,
      text: "run dangerous non-idempotent side-effect prompt",
    });
    const firstReplyId = expectPresent(sent.replies[0]).id;
    await host1.settled(conversationId, firstReplyId, "working");
    const sessionBefore = host1.host.store.readValue(
      sqlNullableText,
      "SELECT session_id FROM participant WHERE conversation_id = ?",
      conversationId,
    );
    expect(sessionBefore).toBeTruthy();
    expect(seenPrompts).toHaveLength(1);
    expect(seenPrompts[0]).toContain(
      "run dangerous non-idempotent side-effect prompt",
    );

    // Capture the exact mid-turn working row state as it sits in SQLite before graceful stop.
    const workingRow = expectPresent(
      host1.host.store.readOne(
        rowOf({ text: sqlText, data: sqlText }),
        "SELECT text, data FROM message WHERE id = ?",
        firstReplyId,
      ),
    );
    expect(
      typeof (JSON.parse(workingRow.data) as Record<string, unknown>).runFrom,
    ).toBe("number");
    await host1.halt();

    // Restore the pre-stop crashed row (`working` with `runFrom`), reproducing a SIGKILL exit.
    const crashDb1 = new DatabaseSync(join(dataDir, "yuki.sqlite"));
    crashDb1
      .prepare(
        "UPDATE message SET status = 'working', text = ?, data = ? WHERE id = ?",
      )
      .run(workingRow.text, workingRow.data, firstReplyId);
    crashDb1.close();

    // Start host2: settles firstReplyId as failed/restart and auto-continues ONCE with "continue".
    const host2 = await World.start({ runtimes: makeRuntime(), dataDir });
    const continuationId = interruptedTurnContinuationId(firstReplyId);
    let contReplyId = "";
    let contWorkingRow: { text: string; data: string } | undefined;
    try {
      await host2.follow(`conversations.${conversationId}`);
      await until(
        () =>
          host2
            .timeline(conversationId)
            .some(
              (row) =>
                row.author === "agent" &&
                row.replyToId === continuationId &&
                row.status === "working",
            ),
        "automatic continuation reply to start",
      );
      const contRow = expectPresent(
        host2
          .timeline(conversationId)
          .find(
            (row) => row.author === "agent" && row.replyToId === continuationId,
          ),
      );
      contReplyId = contRow.id;
      contWorkingRow = host2.host.store.readOne(
        rowOf({ text: sqlText, data: sqlText }),
        "SELECT text, data FROM message WHERE id = ?",
        contReplyId,
      );

      // Old reply settled cleanly as restart failure.
      expect(host2.row(conversationId, firstReplyId)).toMatchObject({
        status: "failed",
      });
      expect(host2.row(conversationId, firstReplyId)?.data.code).toBe(
        "restart",
      );
      // System notice row has stable yuki-continue-<id> id and notice event.
      const noticeRow = host2.row(conversationId, continuationId);
      expect(noticeRow).toMatchObject({
        id: continuationId,
        kind: "system",
        author: "system",
        text: "continue",
      });
      expect(noticeRow?.data.event).toBe(INTERRUPTED_TURN_CONTINUATION_EVENT);
      expect(noticeRow?.data.interruptedTurnId).toBe(firstReplyId);
      // Runtime received literal "continue" (NEVER replayed the original prompt) on the same session.
      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[1]).toBe("continue");
      expect(
        host2.host.store.readValue(
          sqlNullableText,
          "SELECT session_id FROM participant WHERE conversation_id = ?",
          conversationId,
        ),
      ).toBe(sessionBefore);

      await host2.halt();
    } catch (error) {
      await host2.halt();
      throw error;
    }

    // Anti-recursion: simulate a SECOND SIGKILL while the continuation turn itself was working!
    const crashDb2 = new DatabaseSync(join(dataDir, "yuki.sqlite"));
    crashDb2
      .prepare(
        "UPDATE message SET status = 'working', text = ?, data = ? WHERE id = ?",
      )
      .run(
        expectPresent(contWorkingRow).text,
        expectPresent(contWorkingRow).data,
        contReplyId,
      );
    crashDb2.close();

    // Start host3: the crashed continuation turn settles as failed/restart and MUST NOT
    // trigger a second continuation (zero crash loop).
    holdContinuation = false;
    const host3 = await World.start({ runtimes: makeRuntime(), dataDir });
    try {
      await host3.follow(`conversations.${conversationId}`);
      await until(
        () =>
          host3
            .timeline(conversationId)
            .some((row) => row.id === contReplyId && row.status === "failed"),
        "crashed continuation reply to settle as failed",
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
      const notices = host3
        .timeline(conversationId)
        .filter(
          (row) => row.data.event === INTERRUPTED_TURN_CONTINUATION_EVENT,
        );
      expect(notices).toHaveLength(1);
      expect(seenPrompts).toHaveLength(2);
    } finally {
      await host3.stop();
    }
  });

  it("never triggers auto-continuation on normal completion, normal failure, user stop, waiting_for_input, archived chat, or newer user message", async () => {
    let mode: "done" | "fail" | "wait" = "done";
    const prompts: string[] = [];

    const makeRuntime = () =>
      registryOf(
        runtimeOf("claude", async (turn) => {
          prompts.push(turn.input);
          if (mode === "done") {
            turn.say("normal done");
            return;
          }
          if (mode === "fail") {
            throw new Error("normal runtime error");
          }
          turn.say("holding");
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => {
              resolve();
            });
          });
        }),
      );

    const host1 = await World.start({ runtimes: makeRuntime() });
    const dataDir = host1.dataDir;
    cleanups.push(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });
    const { conversation } = await host1.chat();
    const convId = conversation.id;

    // 1. Normal completion, normal failure, user Stop
    mode = "done";
    const doneSend = await host1.send({ conversationId: convId, text: "ok" });
    await host1.settled(convId, expectPresent(doneSend.replies[0]).id, "done");

    mode = "fail";
    const failSend = await host1.send({ conversationId: convId, text: "err" });
    await host1.settled(
      convId,
      expectPresent(failSend.replies[0]).id,
      "failed",
    );

    mode = "wait";
    const stopSend = await host1.send({ conversationId: convId, text: "stop" });
    await host1.settled(
      convId,
      expectPresent(stopSend.replies[0]).id,
      "working",
    );
    await host1.call("conversations", "stop", { conversationId: convId });
    await host1.settled(
      convId,
      expectPresent(stopSend.replies[0]).id,
      "stopped",
    );

    // 2. Active turn that crashes while paused on waiting_for_input, or archived, or with newer human message
    const crashedSend = await host1.send({
      conversationId: convId,
      text: "crashed prompt",
    });
    const crashedReplyId = expectPresent(crashedSend.replies[0]).id;
    await host1.settled(convId, crashedReplyId, "working");
    const workingRow = expectPresent(
      host1.host.store.readOne(
        rowOf({ text: sqlText, data: sqlText }),
        "SELECT text, data FROM message WHERE id = ?",
        crashedReplyId,
      ),
    );
    await host1.halt();

    // Case 2a: waiting_for_input must NEVER auto-continue.
    {
      const db = new DatabaseSync(join(dataDir, "yuki.sqlite"));
      db.prepare(
        "UPDATE message SET status = 'waiting_for_input', text = ?, data = ? WHERE id = ?",
      ).run(workingRow.text, workingRow.data, crashedReplyId);
      db.close();
    }
    const promptsBeforeWaiting = prompts.length;
    const host2 = await World.start({ runtimes: makeRuntime(), dataDir });
    try {
      await host2.follow(`conversations.${convId}`);
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      expect(prompts.length).toBe(promptsBeforeWaiting);
      expect(
        host2
          .timeline(convId)
          .filter(
            (row) => row.data.event === INTERRUPTED_TURN_CONTINUATION_EVENT,
          ),
      ).toHaveLength(0);
    } finally {
      await host2.halt();
    }

    // Case 2b: archived conversation must NEVER auto-continue.
    {
      const db = new DatabaseSync(join(dataDir, "yuki.sqlite"));
      db.prepare(
        "UPDATE message SET status = 'working', text = ?, data = ? WHERE id = ?",
      ).run(workingRow.text, workingRow.data, crashedReplyId);
      db.prepare("UPDATE conversation SET archived = 1 WHERE id = ?").run(
        convId,
      );
      db.close();
    }
    const promptsBeforeArchived = prompts.length;
    const host3 = await World.start({ runtimes: makeRuntime(), dataDir });
    try {
      await host3.follow(`conversations.${convId}`);
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      expect(prompts.length).toBe(promptsBeforeArchived);
      expect(
        host3
          .timeline(convId)
          .filter(
            (row) => row.data.event === INTERRUPTED_TURN_CONTINUATION_EVENT,
          ),
      ).toHaveLength(0);
    } finally {
      await host3.halt();
    }

    // Case 2c: newer human message already present -> human wins, skip continuation.
    {
      const db = new DatabaseSync(join(dataDir, "yuki.sqlite"));
      db.prepare("UPDATE conversation SET archived = 0 WHERE id = ?").run(
        convId,
      );
      db.prepare(
        "UPDATE message SET status = 'working', text = ?, data = ? WHERE id = ?",
      ).run(workingRow.text, workingRow.data, crashedReplyId);
      const lastSeq = (
        db
          .prepare("SELECT last_seq FROM conversation WHERE id = ?")
          .get(convId) as { last_seq: number }
      ).last_seq;
      const now = Date.now();
      db.prepare(
        "INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, data, status, created_at, updated_at) VALUES (?, ?, ?, 'message', 'user', NULL, ?, '{}', 'done', ?, ?)",
      ).run(
        "user-newer-msg",
        convId,
        lastSeq + 1,
        "human changed direction",
        now,
        now,
      );
      db.prepare("UPDATE conversation SET last_seq = ? WHERE id = ?").run(
        lastSeq + 1,
        convId,
      );
      db.close();
    }
    const promptsBeforeNewer = prompts.length;
    const host4 = await World.start({ runtimes: makeRuntime(), dataDir });
    try {
      await host4.follow(`conversations.${convId}`);
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      expect(prompts.length).toBe(promptsBeforeNewer);
      expect(
        host4
          .timeline(convId)
          .filter(
            (row) => row.data.event === INTERRUPTED_TURN_CONTINUATION_EVENT,
          ),
      ).toHaveLength(0);
    } finally {
      await host4.stop();
    }
  });

  it("prefers lossless SessionBroker reattach when broker is alive, and falls back to one-shot continue for both chat and task when broker is SIGKILLed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-broker-fallback-"));
    const dataDir = join(dir, "data");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["-C", repoDir, "init", "--quiet", "-b", "main"]);
    writeFileSync(
      join(repoDir, ".yuki-script-cli.json"),
      JSON.stringify({ COUNT: 6, TICK_MS: 200 }),
    );
    execFileSync("git", ["-C", repoDir, "add", ".yuki-script-cli.json"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "init",
    ]);

    const localDaemonOpts = {
      withRuntimes: scriptedRuntime,
      idleMs: 60_000,
      unattendedMs: 60_000,
      mcpHoldMs: 15_000,
    };

    const host1 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await host1.localDaemon?.stopBroker(true).catch(() => undefined);
      await host1.stop().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });
    await expectPresent(host1.localDaemon).ensureConnected();

    const openClient = async (host: Host) => {
      const client = connect(`ws://127.0.0.1:${host.port}/ws`);
      await client.greeted;
      cleanups.push(() => {
        client.close();
      });
      return {
        client,
        call: client.call,
        follow: async (target: string) => {
          client.wire.subscribe(target);
          await until(
            () => (client.state().targets[target]?.version ?? 0) > 0,
            `${target} followed`,
          );
        },
        timeline: (id: string): MessageView[] =>
          section<TimelineSection>(client, `conversations.${id}`, "timeline")
            ?.messages ?? [],
      };
    };

    const c1 = await openClient(host1);
    const { project } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      {
        path: repoDir,
        name: "BrokerFallbackRepo",
      },
    );
    const { agent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "FallbackAgent",
        runtime: "scripted",
      },
    );
    const { agent: taskAgent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "FallbackTaskAgent",
        runtime: "scripted",
      },
    );
    const { conversation: chat } = await c1.call<ConversationResults["create"]>(
      "conversations",
      "create",
      { projectId: project.id, name: "FallbackChat", agentIds: [agent.id] },
    );
    await c1.follow(`conversations.${chat.id}`);

    // Case A: Alive broker -> lossless reattach MUST NOT create any yuki-continue notice!
    const t1 = await c1.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "alive broker reattach" },
    );
    const reply1Id = expectPresent(t1.replies[0]).id;
    await until(
      () =>
        c1
          .timeline(chat.id)
          .some((row) => row.id === reply1Id && row.status === "working") &&
        host1.store.readValue(
          sqlNullableText,
          "SELECT s.native_id FROM participant p JOIN session s ON s.id = p.session_id WHERE p.conversation_id = ? AND p.agent_id = ?",
          chat.id,
          agent.id,
        ) != null,
      "turn 1 started on broker",
      15_000,
    );
    c1.client.close();
    await host1.stop();

    const host2 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await host2.localDaemon?.stopBroker(true).catch(() => undefined);
      await host2.stop().catch(() => undefined);
    });
    const c2 = await openClient(host2);
    await c2.follow(`conversations.${chat.id}`);
    await until(
      () =>
        c2
          .timeline(chat.id)
          .some((row) => row.id === reply1Id && row.status === "done"),
      "alive broker turn 1 finishes without continuation",
      20_000,
    );
    expect(
      c2
        .timeline(chat.id)
        .filter(
          (row) => row.data.event === INTERRUPTED_TURN_CONTINUATION_EVENT,
        ),
    ).toHaveLength(0);

    // Case B1: Broker SIGKILLed mid-chat-turn (zero SQL tampering!)
    // -> settles old reply and falls back to ONE safe `"continue"`!
    const t2 = await c2.call<ConversationResults["send"]>(
      "conversations",
      "send",
      { conversationId: chat.id, text: "dead broker irreversible interrupt" },
    );
    const reply2Id = expectPresent(t2.replies[0]).id;
    await until(
      () => {
        const row = host2.store.readOne(
          rowOf({ status: sqlText, data: sqlText }),
          "SELECT status, data FROM message WHERE id = ?",
          reply2Id,
        );
        if (row === undefined || row.status !== "working") {
          return false;
        }
        const parsed = JSON.parse(row.data) as Record<string, unknown>;
        return typeof parsed.runFrom === "number";
      },
      "turn 2 accepted on broker with runFrom",
      15_000,
    );

    const brokerPid = expectPresent(expectPresent(host2.localDaemon).program)
      .hello.pid;
    c2.client.close();
    await host2.stop();
    // Kill the detached broker abruptly while host is stopped (simulating OOM / machine reboot).
    try {
      process.kill(brokerPid, "SIGKILL");
    } catch {
      // Already dead.
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });

    const host3 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await host3.localDaemon?.stopBroker(true).catch(() => undefined);
      await host3.stop().catch(() => undefined);
    });
    const c3 = await openClient(host3);
    await c3.follow(`conversations.${chat.id}`);

    // Chat: reply2Id settles as failed/restart, and ONE yuki-continue-<reply2Id> completes!
    const contId = interruptedTurnContinuationId(reply2Id);
    await until(
      () =>
        c3
          .timeline(chat.id)
          .some(
            (row) =>
              row.author === "agent" &&
              row.replyToId === contId &&
              row.status === "done",
          ),
      "dead-broker fallback chat continuation completes",
      25_000,
    );
    expect(
      c3.timeline(chat.id).find((row) => row.id === reply2Id),
    ).toMatchObject({ status: "failed" });
    expect(
      c3
        .timeline(chat.id)
        .filter(
          (row) => row.data.event === INTERRUPTED_TURN_CONTINUATION_EVENT,
        ),
    ).toHaveLength(1);
    const contReply = expectPresent(
      c3
        .timeline(chat.id)
        .find((row) => row.author === "agent" && row.replyToId === contId),
    );
    expect(String(contReply.text)).toContain("continue");

    // Case B2: Broker SIGKILLed mid-task-run (zero SQL tampering!) -> settles taskRun1Id and
    // starts ONE yuki-continue-<taskRun1Id> on the same session; killing the broker a SECOND
    // time while the continuation run is running MUST NOT spawn a 3rd run!
    const madeTask = await c3.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        {
          title: "BrokerKilledTask",
          description: "Run on broker that gets SIGKILLed mid-run.",
          assignee: taskAgent.id,
        },
      ],
    });
    const taskId = expectPresent(madeTask.tasks[0]).id;
    await until(
      () =>
        host3.store.readValue(
          sqlText,
          "SELECT status FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
          taskId,
        ) === "running" &&
        host3.store.readValue(
          sqlNullableText,
          "SELECT s.native_id FROM task_run r JOIN session s ON s.id = r.session_id WHERE r.task_id = ? ORDER BY r.created_at DESC LIMIT 1",
          taskId,
        ) != null,
      "task run running on broker with native_id",
      20_000,
    );
    const taskRun1Id = expectPresent(
      host3.store.readValue(
        sqlText,
        "SELECT id FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
        taskId,
      ),
    );
    const taskSession1Id = expectPresent(
      host3.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM task_run WHERE id = ?",
        taskRun1Id,
      ),
    );

    const broker3Pid = expectPresent(expectPresent(host3.localDaemon).program)
      .hello.pid;
    c3.client.close();
    await host3.stop();
    try {
      process.kill(broker3Pid, "SIGKILL");
    } catch {
      // Already dead.
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });

    const host4 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await host4.localDaemon?.stopBroker(true).catch(() => undefined);
      await host4.stop().catch(() => undefined);
    });
    const contRunId = interruptedTurnContinuationId(taskRun1Id);
    await until(
      () =>
        host4.store.readValue(
          sqlText,
          "SELECT status FROM task_run WHERE id = ?",
          contRunId,
        ) === "running",
      "dead-broker fallback task continuation running",
      25_000,
    );
    expect(
      host4.store.readValue(
        sqlText,
        "SELECT status FROM task_run WHERE id = ?",
        taskRun1Id,
      ),
    ).toBe("failed");
    expect(
      host4.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM task_run WHERE id = ?",
        contRunId,
      ),
    ).toBe(taskSession1Id);

    const broker4Pid = expectPresent(expectPresent(host4.localDaemon).program)
      .hello.pid;
    await host4.stop();
    try {
      process.kill(broker4Pid, "SIGKILL");
    } catch {
      // Already dead.
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });

    // Start host5: crashed continuation run settles as failed and MUST NOT spawn a 3rd run!
    const host5 = await startHost({
      dataDir,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await host5.localDaemon?.stopBroker(true).catch(() => undefined);
      await host5.stop().catch(() => undefined);
    });
    await until(
      () =>
        host5.store.readValue(
          sqlText,
          "SELECT status FROM task_run WHERE id = ?",
          contRunId,
        ) === "failed",
      "crashed continuation task run settles as failed",
      15_000,
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    const allRuns = host5.store.readAll(
      rowOf({ id: sqlText }),
      "SELECT id FROM task_run WHERE task_id = ? ORDER BY created_at",
      taskId,
    );
    expect(allRuns.map((r) => r.id)).toEqual([taskRun1Id, contRunId]);
  });

  it("does NOT auto-continue non-daemon in-process task runs (preserving legacy failure contract) while daemon-hosted task runs send literal 'continue' without replaying the brief", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-task-cont-"));
    const dataDir = join(dir, "data");
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["-C", repoDir, "init", "--quiet", "-b", "main"]);
    writeFileSync(join(repoDir, "README.md"), "task cont test\n");
    execFileSync("git", ["-C", repoDir, "add", "README.md"]);
    execFileSync("git", [
      "-C",
      repoDir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "init",
    ]);
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const seenInputs: string[] = [];
    const makeRuntime = () =>
      registryOf(
        runtimeOf("claude", async (turn) => {
          seenInputs.push(turn.input);
          turn.say("working on task");
          await new Promise<void>((resolve) => {
            turn.signal.addEventListener("abort", () => {
              resolve();
            });
          });
        }),
      );

    const w1 = await World.start({
      runtimes: makeRuntime(),
      dataDir,
      taskRuns: true,
    });
    cleanups.push(() => w1.halt());
    const { project } = await w1.call<ProjectResults["add"]>(
      "projects",
      "add",
      {
        path: repoDir,
        name: "TaskContRepo",
      },
    );
    const { agent } = await w1.call<AgentResults["create"]>(
      "agents",
      "create",
      {
        name: "TaskContWorker",
        runtime: "claude",
      },
    );
    const created = await w1.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        {
          title: "UniqueTaskBriefTitle",
          description: "Do side-effect work once.",
          assignee: agent.id,
        },
      ],
    });
    const taskId = expectPresent(created.tasks[0]).id;
    // The host marks the run as running before the runtime receives the brief.
    await until(
      () =>
        w1.host.store.readValue(
          sqlText,
          "SELECT status FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
          taskId,
        ) === "running" && seenInputs.length > 0,
      "the runtime to receive the brief for the first running task",
      15_000,
    );
    const run1Id = expectPresent(
      w1.host.store.readValue(
        sqlText,
        "SELECT id FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
        taskId,
      ),
    );
    expect(seenInputs).toHaveLength(1);
    expect(seenInputs[0]).toContain("UniqueTaskBriefTitle");

    // In-process mode (graceful or abrupt): settles run1 as failed and MUST NOT auto-continue.
    await w1.halt();
    const crashDb = new DatabaseSync(join(dataDir, "yuki.sqlite"));
    crashDb
      .prepare(
        "UPDATE task_run SET status = 'running', finished_at = NULL, error = NULL WHERE id = ?",
      )
      .run(run1Id);
    crashDb.close();

    const w2 = await World.start({
      runtimes: makeRuntime(),
      dataDir,
      taskRuns: true,
    });
    try {
      await until(
        () =>
          w2.host.store.readValue(
            sqlText,
            "SELECT status FROM task_run WHERE id = ?",
            run1Id,
          ) === "failed",
        "in-process run1 settled as failed",
        15_000,
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
      expect(seenInputs).toHaveLength(1);
      expect(
        w2.host.store.readAll(
          rowOf({ id: sqlText }),
          "SELECT id FROM task_run WHERE task_id = ?",
          taskId,
        ),
      ).toHaveLength(1);
    } finally {
      await w2.stop();
    }

    // Verify daemon-hosted task continuation sends literal `"continue"` (never replaying the
    // original task brief) when the broker is SIGKILLed mid-run!
    const daemonDir = mkdtempSync(join(tmpdir(), "yuki-task-daemon-cont-"));
    const daemonData = join(daemonDir, "data");
    const daemonRepo = join(daemonDir, "repo");
    mkdirSync(daemonRepo, { recursive: true });
    execFileSync("git", ["-C", daemonRepo, "init", "--quiet", "-b", "main"]);
    writeFileSync(
      join(daemonRepo, ".yuki-script-cli.json"),
      JSON.stringify({ COUNT: 5, TICK_MS: 200 }),
    );
    execFileSync("git", ["-C", daemonRepo, "add", ".yuki-script-cli.json"]);
    execFileSync("git", [
      "-C",
      daemonRepo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "init",
    ]);
    const localDaemonOpts = {
      withRuntimes: scriptedRuntime,
      idleMs: 60_000,
      unattendedMs: 60_000,
      mcpHoldMs: 15_000,
    };
    const h1 = await startHost({
      dataDir: daemonData,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await h1.localDaemon?.stopBroker(true).catch(() => undefined);
      await h1.stop().catch(() => undefined);
      rmSync(daemonDir, { recursive: true, force: true });
    });
    await expectPresent(h1.localDaemon).ensureConnected();
    const c1 = connect(`ws://127.0.0.1:${h1.port}/ws`);
    await c1.greeted;
    cleanups.push(() => {
      c1.close();
    });
    const { project: dProj } = await c1.call<ProjectResults["add"]>(
      "projects",
      "add",
      { path: daemonRepo, name: "DaemonTaskCont" },
    );
    const { agent: dAgent } = await c1.call<AgentResults["create"]>(
      "agents",
      "create",
      { name: "DaemonContWorker", runtime: "scripted" },
    );
    const dCreated = await c1.call<TaskResults["create"]>("tasks", "create", {
      projectId: dProj.id,
      tasks: [
        {
          title: "NeverReplayTaskTitle",
          description: "Do side-effect work once on broker.",
          assignee: dAgent.id,
        },
      ],
    });
    const dTaskId = expectPresent(dCreated.tasks[0]).id;
    await until(
      () =>
        h1.store.readValue(
          sqlText,
          "SELECT status FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
          dTaskId,
        ) === "running" &&
        h1.store.readValue(
          sqlNullableText,
          "SELECT s.native_id FROM task_run r JOIN session s ON s.id = r.session_id WHERE r.task_id = ? ORDER BY r.created_at DESC LIMIT 1",
          dTaskId,
        ) != null,
      "daemon task run running",
      20_000,
    );
    const dRun1Id = expectPresent(
      h1.store.readValue(
        sqlText,
        "SELECT id FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
        dTaskId,
      ),
    );
    const dSession1Id = expectPresent(
      h1.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM task_run WHERE id = ?",
        dRun1Id,
      ),
    );
    const pid = expectPresent(expectPresent(h1.localDaemon).program).hello.pid;
    c1.close();
    await h1.stop();
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already dead.
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 150);
    });

    const h2 = await startHost({
      dataDir: daemonData,
      port: 0,
      taskRuns: true,
      timer: false,
      localDaemon: localDaemonOpts,
    });
    cleanups.push(async () => {
      await h2.localDaemon?.stopBroker(true).catch(() => undefined);
      await h2.stop().catch(() => undefined);
    });
    const dContRunId = interruptedTurnContinuationId(dRun1Id);
    await until(
      () =>
        h2.store.readValue(
          sqlText,
          "SELECT status FROM task_run WHERE id = ?",
          dContRunId,
        ) === "completed",
      "daemon task continuation run completes",
      25_000,
    );
    expect(
      h2.store.readValue(
        sqlText,
        "SELECT status FROM task_run WHERE id = ?",
        dRun1Id,
      ),
    ).toBe("failed");
    expect(
      h2.store.readValue(
        sqlNullableText,
        "SELECT session_id FROM task_run WHERE id = ?",
        dContRunId,
      ),
    ).toBe(dSession1Id);
    // Verify the continuation run sent literal `"continue"` (NOT the original task brief!).
    const entries = h2.store
      .readAll(
        rowOf({ message: sqlText }),
        "SELECT message FROM session_entry WHERE session_id = ? ORDER BY seq",
        dSession1Id,
      )
      .map((r) => JSON.parse(r.message) as { role: string; content: unknown });
    const userEntries = entries.filter((e) => e.role === "user");
    const lastUser = JSON.stringify(userEntries.at(-1)?.content ?? "");
    expect(lastUser).toContain("continue");
    expect(lastUser).not.toContain("NeverReplayTaskTitle");
  });
});
