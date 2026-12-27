/*
 * Per-Leader-conversation incremental task facts delta (`<project_facts_delta>`):
 * - Tracks per-task read cursors (`leader_task_cursor`) in local SQLite without proactively
 *   waking the Leader.
 * - Surfaces direct user<->Worker exchanges, status transitions, `finish_task` reports, and
 *   failures/blocks on the Leader's next user-triggered turn.
 * - Enforces Top-K and character budgets while keeping deferred tasks' cursors unadvanced so
 *   they surface on subsequent turns.
 * - Never advances cursors until `commit()` runs (runtime accepted the turn), stops cursors
 *   ahead of in-flight Worker replies, survives host restarts, and advances on full `get_task`.
 */
import { expectPresent } from "../../../test/expect-present";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type { BoardTaskDetail, TaskResults } from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations } from "../src/db";
import { Store } from "@yuki/host-core/store";
import { LeaderFactsDelta } from "../src/tasks/leader-facts-delta";
import { fileURLToPath } from "node:url";
import { toolsOf } from "./tools";
import { registryOf, runtimeOf, section, until, World } from "./world";

const MIGRATIONS_DIR = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), "# repo\n");
  for (const args of [
    ["init", "--quiet", "-b", "main"],
    ["add", "."],
    ["commit", "--quiet", "-m", "Initial"],
  ]) {
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=Tests",
        "-c",
        "user.email=tests@example.invalid",
        ...args,
      ],
      { encoding: "utf8" },
    );
  }
}

function makeTempStore(): { store: Store; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "yuki-facts-delta-"));
  const db = new DatabaseSync(join(dir, "test.sqlite"));
  db.exec("PRAGMA foreign_keys = ON;");
  applyMigrations(db, loadMigrations(MIGRATIONS_DIR));
  return {
    store: new Store(db),
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedBasicFixtures(store: Store, now: number) {
  store.run(
    "INSERT INTO machine (id, kind, name, created_at) VALUES ('m1', 'primary', 'local', ?)",
    now,
  );
  store.run(
    "INSERT INTO agent (id, name, runtime, created_at, updated_at) VALUES ('a-leader', 'Leader', 'claude', ?, ?)",
    now,
    now,
  );
  store.run(
    "INSERT INTO agent (id, name, runtime, created_at, updated_at) VALUES ('a-worker', 'Worker', 'claude', ?, ?)",
    now,
    now,
  );
  store.run(
    "INSERT INTO project (id, kind, name, machine_id, owner_agent_id, created_at, updated_at) VALUES ('p-home', 'agent_home', 'Home', 'm1', 'a-leader', ?, ?)",
    now,
    now,
  );
  store.run(
    "INSERT INTO project (id, kind, name, machine_id, created_at, updated_at) VALUES ('p-code', 'project', 'Alpha', 'm1', ?, ?)",
    now,
    now,
  );
  store.run(
    "INSERT INTO conversation (id, project_id, kind, name, steward_id, created_at, updated_at) VALUES ('c-door', 'p-home', 'group', 'Leader', 'a-leader', ?, ?)",
    now,
    now,
  );
}

function seedTaskWithChat(
  store: Store,
  input: {
    id: string;
    title: string;
    status: string;
    updatedAt: number;
    projectId?: string;
  },
): string {
  const chatId = `chat-${input.id}`;
  const projectId = input.projectId ?? "p-code";
  store.run(
    `INSERT INTO task (id, title, description, status, assignee_agent, project_id, created_at, updated_at)
     VALUES (?, ?, 'desc', ?, 'a-worker', ?, ?, ?)`,
    input.id,
    input.title,
    input.status,
    projectId,
    input.updatedAt,
    input.updatedAt,
  );
  store.run(
    `INSERT INTO conversation (id, project_id, task_id, kind, name, steward_id, created_at, updated_at)
     VALUES (?, ?, ?, 'group', ?, 'a-worker', ?, ?)`,
    chatId,
    projectId,
    input.id,
    input.title,
    input.updatedAt,
    input.updatedAt,
  );
  store.run(
    `INSERT INTO message (id, conversation_id, seq, kind, author, text, status, data, created_at, updated_at)
     VALUES (?, ?, 1, 'message', 'user', 'Initial task description', 'done', '{}', ?, ?)`,
    `m-${input.id}-1`,
    chatId,
    input.updatedAt,
    input.updatedAt,
  );
  return chatId;
}

describe("LeaderFactsDelta unit behavior", () => {
  it("enforces Top-K and character budgets while preserving cursors of deferred tasks and uncommitted turns", () => {
    const { store, cleanup } = makeTempStore();
    try {
      const now = 1_700_000_000_000;
      seedBasicFixtures(store, now);

      for (let i = 1; i <= 5; i++) {
        const chatId = seedTaskWithChat(store, {
          id: `t${i}`,
          title: `Task ${i} implementation detail`,
          status: "in_review",
          updatedAt: now + i * 1000,
        });
        store.run(
          `INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, status, data, created_at, updated_at)
           VALUES (?, ?, 2, 'message', 'agent', 'a-worker', ?, 'done', ?, ?, ?)`,
          `m-t${i}-2`,
          chatId,
          `Completed report for task ${i}: ${"summary ".repeat(20)}`,
          JSON.stringify({ taskRole: "executor", taskReport: true }),
          now + i * 1000,
          now + i * 1000,
        );
      }

      const delta = new LeaderFactsDelta({
        store,
        now: () => now + 10_000,
        maxTasks: 2,
        maxChars: 960,
      });

      // Turn 1: returns Top-2 newest (#5, #4), defers #3, #2, #1, stays strictly within char budget.
      const first = delta.for({ conversationId: "c-door" });
      expect(first).toBeDefined();
      expect(expectPresent(first).count).toBe(2);
      expect(expectPresent(first).deferredCount).toBe(3);
      expect(expectPresent(first).text.length).toBeLessThanOrEqual(960);
      expect(expectPresent(first).text).toContain(
        'title="Task 5 implementation detail"',
      );
      expect(expectPresent(first).text).toContain(
        'title="Task 4 implementation detail"',
      );
      expect(expectPresent(first).text).not.toContain(
        'title="Task 3 implementation detail"',
      );
      expect(expectPresent(first).text).toContain(
        "3 more updated tasks deferred",
      );

      // Tight character budget (with higher maxTasks) truncates by chars and keeps deferred cursors unadvanced.
      const tight = new LeaderFactsDelta({
        store,
        now: () => now + 10_000,
        maxTasks: 5,
        maxChars: 650,
      }).for({ conversationId: "c-door" });
      expect(tight).toBeDefined();
      expect(expectPresent(tight).count).toBe(1);
      expect(expectPresent(tight).deferredCount).toBe(4);
      expect(expectPresent(tight).text.length).toBeLessThanOrEqual(650);
      expect(expectPresent(tight).text).toContain(
        'title="Task 5 implementation detail"',
      );
      expect(expectPresent(tight).text).not.toContain(
        'title="Task 4 implementation detail"',
      );

      // Without calling commit() (simulating a failed/aborted turn), nothing advanced.
      const retry = delta.for({ conversationId: "c-door" });
      expect(retry?.count).toBe(2);
      expect(retry?.text).toContain('title="Task 5 implementation detail"');

      // Commit Turn 1 -> Turn 2 picks up #3 and #2 without repeating #5 or #4.
      expectPresent(first).commit();
      const second = delta.for({ conversationId: "c-door" });
      expect(second).toBeDefined();
      expect(expectPresent(second).count).toBe(2);
      expect(expectPresent(second).deferredCount).toBe(1);
      expect(expectPresent(second).text).toContain(
        'title="Task 3 implementation detail"',
      );
      expect(expectPresent(second).text).toContain(
        'title="Task 2 implementation detail"',
      );
      expect(expectPresent(second).text).not.toContain(
        'title="Task 5 implementation detail"',
      );
      expect(expectPresent(second).text).not.toContain(
        'title="Task 4 implementation detail"',
      );

      // Commit Turn 2 -> Turn 3 catches up the final deferred task #1.
      expectPresent(second).commit();
      const third = delta.for({ conversationId: "c-door" });
      expect(third).toBeDefined();
      expect(expectPresent(third).count).toBe(1);
      expect(expectPresent(third).deferredCount).toBe(0);
      expect(expectPresent(third).text).toContain(
        'title="Task 1 implementation detail"',
      );

      // Commit Turn 3 -> Turn 4 has nothing left.
      expectPresent(third).commit();
      expect(delta.for({ conversationId: "c-door" })).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it("stops cursor ahead of in-flight Worker replies and ignores Leader-only comments", () => {
    const { store, cleanup } = makeTempStore();
    try {
      const now = 1_700_000_000_000;
      seedBasicFixtures(store, now);
      const chatId = seedTaskWithChat(store, {
        id: "t-live",
        title: "Streaming task",
        status: "in_progress",
        updatedAt: now,
      });

      const delta = new LeaderFactsDelta({ store, now: () => now + 5000 });

      // Seed baseline on turn 1 (quiet in_progress task produces no text, only baseline cursor).
      const base = delta.for({ conversationId: "c-door" });
      expect(base?.text).toBe("");
      base?.commit();

      // User directly messages Worker at seq=2, and Worker's reply at seq=3 is still `working`.
      store.run(
        `INSERT INTO message (id, conversation_id, seq, kind, author, text, status, data, created_at, updated_at)
         VALUES ('m2', ?, 2, 'message', 'user', 'Please switch cache to SQLite', 'done', '{}', ?, ?)`,
        chatId,
        now + 1000,
        now + 1000,
      );
      store.run(
        `INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, status, data, created_at, updated_at)
         VALUES ('m3', ?, 3, 'message', 'agent', 'a-worker', '', 'working', '{}', ?, ?)`,
        chatId,
        now + 1500,
        now + 1500,
      );

      // Leader turn while seq=3 is still working: surfaces seq=2 user message, cursor stops at seq=2.
      const whileWorking = delta.for({ conversationId: "c-door" });
      expect(whileWorking?.text).toContain(
        "direct_user: Please switch cache to SQLite",
      );
      whileWorking?.commit();

      // Now seq=3 finishes streaming -> next Leader turn MUST surface the settled Worker reply!
      store.run(
        `UPDATE message SET status = 'done', text = 'Switched cache to SQLite and verified.', updated_at = ? WHERE id = 'm3'`,
        now + 2000,
      );
      const afterDone = delta.for({ conversationId: "c-door" });
      expect(afterDone?.text).toContain(
        "worker_reply: Switched cache to SQLite and verified.",
      );
      afterDone?.commit();

      // Leader's own comment_task (seq=4) should NOT echo back as a new delta.
      store.run(
        `INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, status, data, created_at, updated_at)
         VALUES ('m4', ?, 4, 'message', 'agent', 'a-leader', 'Looks good, carry on', 'done', '{"taskRole":"leader"}', ?, ?)`,
        chatId,
        now + 3000,
        now + 3000,
      );
      const leaderOwnComment = delta.for({ conversationId: "c-door" });
      expect(leaderOwnComment?.text ?? "").toBe("");
      leaderOwnComment?.commit();

      // markTaskRead advances cursor so a fresh change read via get_task is not repeated on next turn.
      store.run(
        "UPDATE task SET status = 'blocked', updated_at = ? WHERE id = 't-live'",
        now + 4000,
      );
      delta.markTaskRead("c-door", "t-live");
      expect(delta.for({ conversationId: "c-door" })).toBeUndefined();

      // Archiving the entire project excludes even previously-tracked tasks from Global Leader delta.
      store.run(
        "UPDATE project SET archived = 1, updated_at = ? WHERE id = 'p-code'",
        now + 5000,
      );
      store.run(
        "UPDATE task SET status = 'done', updated_at = ? WHERE id = 't-live'",
        now + 5000,
      );
      expect(delta.for({ conversationId: "c-door" })).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

describe("LeaderFactsDelta integration with Global Leader turns", () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.stop();
    world = undefined;
  });

  it("injects bounded delta after user chats directly with a Worker, avoids proactive wakeups, and persists cursors across restart", async () => {
    const leaderInputs: string[] = [];
    const turn = async (said: ScriptedTurn) => {
      const tools = await toolsOf(said);
      const names = tools ? await tools.names() : [];
      if (names.includes("finish_task")) {
        if (said.input.includes("DIRECT_USER_INSTRUCTION")) {
          await expectPresent(tools).call("finish_task", {
            summary: "Applied exponential backoff per direct user guidance.",
            status: "in_review",
          });
          said.say("Applied exponential backoff per direct user guidance.");
          return;
        }
        if (said.input.includes("BLOCKED_FOLLOWUP")) {
          await expectPresent(tools).call("finish_task", {
            summary: "Blocked waiting for production API key.",
            status: "blocked",
          });
          said.say("Blocked waiting for production API key.");
          return;
        }
        said.say("Initial work in progress.");
        return;
      }

      leaderInputs.push(said.input);
      const last = said.input.trimEnd().split("\n").at(-1) ?? "";
      if (last === "RAW") {
        said.say(said.input);
        return;
      }
      said.say(`Leader ack: ${last}`);
    };

    const askLeader = async (w: World, doorId: string, text: string) => {
      const sent = await w.send({ conversationId: doorId, text });
      const reply = expectPresent(sent.replies.at(-1));
      await w.settled(doorId, reply.id, "done");
      return w.timeline(doorId).find((row) => row.id === reply.id)?.text ?? "";
    };

    world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
    });
    const repoDir = join(world.dataDir, "repo-delta");
    initGitRepo(repoDir);
    const { project } = await world.project(repoDir);
    const leader = await world.agent("Leader", "claude");
    const worker = await world.agent("Worker", "claude");
    const opened = await world.call<{
      globalLeader: { conversationId: string; agentId: string };
    }>("conversations", "ensureGlobalLeader", { agentId: leader.id });
    const doorId = opened.globalLeader.conversationId;
    await world.follow(`conversations.${doorId}`);

    // The first ordinary reply puts the task in review without finish_task.
    const created = await world.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        {
          title: "Retry middleware",
          description: "Start investigating retries",
          assignee: worker.id,
        },
      ],
    });
    const taskId = expectPresent(created.tasks[0]).id;
    const taskNumber = expectPresent(created.tasks[0]).number;
    await world.follow(`tasks.${taskId}`);
    // Consecutive replies can leave the same task status. Wait for the specific run.
    const waitForRun = async (
      host: World,
      runNumber: number,
    ): Promise<void> => {
      await until(
        () =>
          section<BoardTaskDetail>(host.client, `tasks.${taskId}`, "task")
            ?.runs[runNumber - 1]?.status === "completed",
        `worker run ${runNumber} completed`,
      );
    };
    await waitForRun(world, 1);

    // Leader Turn 1: surfaces the initial Worker reply and commits the cursor.
    const turn1 = await askLeader(world, doorId, "RAW");
    expect(turn1).toContain("[projects — you are the global Leader");
    expect(turn1).toContain("<project_facts_delta>");
    expect(turn1).toContain('status="in_review"');
    expect(turn1).toContain("worker_reply: Initial work in progress.");

    // Leader Turn 1b (no new changes yet): delta is empty!
    const turn1b = await askLeader(world, doorId, "RAW");
    expect(turn1b).not.toContain("<project_facts_delta>");
    const leaderTurnsBeforeDirect = leaderInputs.length;

    // User directly opens the Worker's execution chat and gives a new instruction!
    const execChatId = expectPresent(
      expectPresent(
        section<BoardTaskDetail | undefined>(
          world.client,
          `tasks.${taskId}`,
          "task",
        ),
      ).executionConversationId,
    );
    await world.send({
      conversationId: execChatId,
      text: "DIRECT_USER_INSTRUCTION: Use exponential backoff instead of fixed delay",
    });
    await waitForRun(world, 2);

    // Leader was NOT proactively woken up by the user chatting directly with the Worker.
    expect(leaderInputs.length).toBe(leaderTurnsBeforeDirect);

    // Leader Turn 2 (user sends new message): receives `<project_facts_delta>` with the direct instruction & report!
    const turn2 = await askLeader(world, doorId, "RAW");
    expect(turn2).toContain("<project_facts_delta>");
    expect(turn2).toContain(`task="#${taskNumber}"`);
    expect(turn2).toContain('status="in_review"');
    expect(turn2).not.toContain("prev_status=");
    expect(turn2).toContain(
      "direct_user: DIRECT_USER_INSTRUCTION: Use exponential backoff instead of fixed delay",
    );
    expect(turn2).toContain(
      "worker_reply: Applied exponential backoff per direct user guidance.",
    );

    // Leader Turn 3 (no changes): delta is empty — nothing repeated.
    const turn3 = await askLeader(world, doorId, "RAW");
    expect(turn3).not.toContain("<project_facts_delta>");

    // Restart host: cursor persists in SQLite so Turn 4 still does NOT repeat old updates.
    const dataDir = world.dataDir;
    await world.halt();
    world = await World.start({
      dataDir,
      runtimes: registryOf(runtimeOf("claude", turn)),
    });
    await world.follow(`conversations.${doorId}`);
    await world.follow(`tasks.${taskId}`);
    const turn4 = await askLeader(world, doorId, "RAW");
    expect(turn4).not.toContain("<project_facts_delta>");

    // Another direct update moves task to blocked -> Turn 5 surfaces the new blocked delta!
    await world.call("tasks", "update", { taskId, status: "in_progress" });
    await world.send({
      conversationId: execChatId,
      text: "BLOCKED_FOLLOWUP: Please deploy to staging",
    });
    await waitForRun(world, 3);
    const turn5 = await askLeader(world, doorId, "RAW");
    expect(turn5).toContain("<project_facts_delta>");
    expect(turn5).toContain('status="blocked"');
    expect(turn5).toContain('prev_status="in_review"');
    expect(turn5).toContain("Blocked waiting for production API key.");
  }, 30_000);
});
