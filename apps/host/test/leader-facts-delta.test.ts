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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations } from "../src/db";
import { Store } from "@yuki/host-core/store";
import { LeaderFactsDelta } from "../src/tasks/leader-facts-delta";

const MIGRATIONS_DIR = join(import.meta.dirname, "../src/migrations/");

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
