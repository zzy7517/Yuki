/*
 * The migration that gives a project one Leader and an agent one context in a project
 * (`0038-project-leader`), run on a database of the shape the host had before it: every chat had
 * a steward of its own, and an agent that took part in two chats of one project had two sessions
 * that had heard nothing of each other.
 *
 * What it is asked of is a real old schema: the migrations the host shipped before this one, in
 * order, and rows written into them as the old code wrote them. Nothing here asks a disk or a
 * network: the paths are strings, and no directory has to be there.
 */
import { expectPresent } from "../../../test/expect-present";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "./host-database";

/** The directory the host reads its own migrations from (`db.ts`, `host.ts`). */
const shippedDir = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);

/** The migrations the host ships, read as it reads them. */
const shipped = loadMigrations(shippedDir);

/** Where a migration the host ships sits in that order; a name it does not have is a stale test. */
function at(id: string): number {
  const index = shipped.findIndex((one) => one.id === id);
  if (index === -1) {
    throw new Error(`${shippedDir}: no migration ${id}`);
  }
  return index;
}

/** Everything up to this migration, and not it. */
const before = () => shipped.slice(0, at("0038-project-leader"));

/** Migrations through 0058 (before 0059-unified-free-chats re-attaches shared sessions to chats). */
const through0058 = () => shipped.slice(0, at("0059-unified-free-chats"));

/**
 * A database as the host left it under the old model, and the ids in it that mean something here:
 *
 * - `ada` and `bob` run on this machine; `cal` is pinned to an SSH host; `ghost` is an agent that
 *   was deleted, whose chats still name it as steward.
 * - `p_one`: `c1` and `c2`, both Ada's. Ada has a session for each: `s1` in c1, which has a reply
 *   under way, and `s2` in c2, whose chat was written to last. `s_old` is a session of c1 that was
 *   retired before the migration.
 * - `p_two`: `d1` is Ada's with a session, `d2` is Bob's and he has none there; `d_task` is the
 *   execution chat of a task.
 * - `p_none` has no chat; `p_gone`'s only chat names the deleted agent; `p_far`'s names the agent
 *   on the SSH host; `home` is Ada's own directory, with the free chat `free`.
 */
function oldHost(): DatabaseSync {
  const db = openDatabase(":memory:");
  applyMigrations(db, before());
  db.exec(`
    INSERT INTO machine (id, kind, name, created_at) VALUES
      ('m1', 'primary', 'here', 0),
      ('m2', 'ssh', 'lab-box', 0);
    INSERT INTO agent (id, name, runtime, machine_id, created_at, updated_at) VALUES
      ('ada', 'Ada', 'claude', NULL, 0, 0),
      ('bob', 'Bob', 'claude', NULL, 0, 0),
      ('cal', 'Cal', 'claude', 'm2', 0, 0),
      ('ghost', 'Ghost', 'claude', NULL, 0, 0);
    INSERT INTO directory (id, machine_id, path, git, created_at, updated_at) VALUES
      ('dir-a', 'm1', '/repos/a', 1, 0, 0),
      ('dir-b', 'm1', '/repos/b', 1, 0, 0),
      ('dir-c', 'm1', '/repos/c', 1, 0, 0),
      ('dir-home', 'm1', '/agents/ada', 0, 0, 0);
    INSERT INTO project (id, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at) VALUES
      ('p_one', 'm1', 'one', 'project', NULL, 0, '', 0, 0),
      ('p_two', 'm1', 'two', 'project', NULL, 0, '', 0, 0),
      ('p_none', 'm1', 'none', 'project', NULL, 0, '', 0, 0),
      ('p_gone', 'm1', 'gone', 'project', NULL, 0, '', 0, 0),
      ('p_far', 'm1', 'far', 'project', NULL, 0, '', 0, 0),
      ('home', 'm1', 'Ada', 'agent_home', 'ada', 0, '', 0, 0);
    INSERT INTO project_directory (project_id, directory_id, position) VALUES
      ('p_one', 'dir-a', 0),
      ('p_two', 'dir-c', 0),
      ('p_none', 'dir-c', 0),
      ('p_gone', 'dir-c', 0),
      ('p_far', 'dir-c', 0),
      ('home', 'dir-home', 0);
    INSERT INTO conversation (id, project_id, kind, name, steward_id, last_seq, created_at, updated_at, task_id) VALUES
      ('c1', 'p_one', 'group', 'c1', 'ada', 3, 1, 100, NULL),
      ('c2', 'p_one', 'group', 'c2', 'ada', 2, 2, 200, NULL),
      ('d1', 'p_two', 'group', 'd1', 'ada', 2, 3, 300, NULL),
      ('d2', 'p_two', 'group', 'd2', 'bob', 4, 4, 400, NULL),
      ('d_task', 'p_two', 'group', '#7 a task', 'ada', 0, 5, 500, NULL),
      ('g1', 'p_gone', 'group', 'g1', 'ghost', 0, 6, 600, NULL),
      ('f1', 'p_far', 'group', 'f1', 'cal', 0, 7, 700, NULL),
      ('free', 'home', 'group', 'Ada', 'ada', 0, 8, 800, NULL);
    INSERT INTO conversation_project (conversation_id, project_id, position) VALUES
      ('c1', 'p_one', 0),
      ('c2', 'p_one', 0),
      ('d1', 'p_two', 0),
      ('d2', 'p_two', 0),
      ('d_task', 'p_two', 0),
      ('g1', 'p_gone', 0),
      ('f1', 'p_far', 0),
      ('free', 'home', 0);
    INSERT INTO conversation_directory (conversation_id, directory_id, position) VALUES
      ('c1', 'dir-a', 0),
      ('c2', 'dir-b', 0),
      ('d1', 'dir-c', 0),
      ('d2', 'dir-c', 0),
      ('d_task', 'dir-c', 0),
      ('g1', 'dir-c', 0),
      ('f1', 'dir-c', 0),
      ('free', 'dir-home', 0);
    INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, status, reply_to_id, created_at, updated_at) VALUES
      ('m1', 'c1', 1, 'message', 'user', NULL, 'first', 'done', NULL, 1, 1),
      ('r1', 'c1', 2, 'message', 'agent', 'ada', 'done reply', 'done', 'm1', 2, 2),
      ('r2', 'c1', 3, 'message', 'agent', 'ada', 'still writing', 'working', 'm1', 3, 3),
      ('m2', 'c2', 1, 'message', 'user', NULL, 'second', 'done', NULL, 4, 4),
      ('r3', 'c2', 2, 'message', 'agent', 'ada', 'answered', 'done', 'm2', 5, 5),
      ('m3', 'd1', 1, 'message', 'user', NULL, 'third', 'done', NULL, 6, 6),
      ('r4', 'd1', 2, 'message', 'agent', 'ada', 'answered', 'done', 'm3', 7, 7);
    INSERT INTO session (id, agent_id, conversation_id, runtime, native_id, cwd, retired, created_at, updated_at) VALUES
      ('s1', 'ada', 'c1', 'claude', 'n1', '/repos/a', 0, 1, 3),
      ('s2', 'ada', 'c2', 'claude', 'n2', '/repos/b', 0, 2, 5),
      ('s_old', 'ada', 'c1', 'claude', 'n0', '/repos/a', 1, 0, 0),
      ('s3', 'ada', 'd1', 'claude', 'n3', '/repos/c', 0, 6, 7),
      ('s_task', 'ada', 'd_task', 'claude', 'n4', '/repos/c', 0, 5, 5),
      ('s_free', 'ada', 'free', 'claude', 'n5', '/agents/ada', 0, 8, 8);
    INSERT INTO attachment (id, conversation_id, name, content_type, size, sha256, sent, created_at) VALUES
      ('a1', 'c1', 'shot.png', 'image/png', 3, 'abc', 1, 1);
    -- An agent that was deleted: what named it as steward has none now.
    DELETE FROM agent WHERE id = 'ghost';
    INSERT INTO participant (conversation_id, agent_id, session_id, last_seq, invited_at) VALUES
      ('c1', 'ada', 's1', 3, 0),
      ('c2', 'ada', 's2', 2, 0),
      ('d1', 'ada', 's3', 2, 0),
      ('d2', 'bob', NULL, 4, 0),
      ('d_task', 'ada', 's_task', 0, 0),
      ('f1', 'cal', NULL, 0, 0),
      ('free', 'ada', 's_free', 0, 0);
    -- A task and its execution chat point at each other, so each is written without the other
    -- and told of it after.
    INSERT INTO task (id, title, status, assignee_agent, project_id, created_at, updated_at) VALUES
      ('t1', 'a task', 'in_progress', 'ada', 'p_two', 5, 5);
    UPDATE task SET conversation_id = 'd_task', origin_conversation_id = 'd1' WHERE id = 't1';
    UPDATE conversation SET task_id = 't1' WHERE id = 'd_task';
    INSERT INTO task_workspace (task_id, directory_id, position, path, branch) VALUES
      ('t1', 'dir-c', 0, NULL, NULL);
    INSERT INTO channel (id, platform, name, conversation_id, allowed_senders, token, created_at, updated_at) VALUES
      ('ch', 'telegram', 'work', 'free', '[]', 'secret', 0, 0);
    INSERT INTO channel_chat (channel_id, sender_id, conversation_id) VALUES
      ('ch', '42', 'free');
  `);
  return db;
}

/** How many rows the tables that hold the user's work have. */
function counts(db: DatabaseSync) {
  const read = (table: string) =>
    Object.fromEntries(
      db
        .prepare(`SELECT id FROM ${table} ORDER BY id`)
        .all()
        .map((row, index) => [(row as { id: string }).id, index]),
    );
  return {
    conversation: read("conversation"),
    message: read("message"),
    session: read("session"),
    participant: db
      .prepare(
        "SELECT conversation_id, agent_id FROM participant ORDER BY conversation_id, agent_id",
      )
      .all(),
    attachment: read("attachment"),
    task: read("task"),
  };
}

describe("the migration that gives a project one Leader and an agent one context", () => {
  it("leaves every row of the user's work where it was, and says so when asked", () => {
    const db = oldHost();
    try {
      const was = counts(db);
      applyMigrations(db, shipped);
      expect(counts(db)).toEqual(was);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        (
          db.prepare("PRAGMA integrity_check").get() as {
            integrity_check: string;
          }
        ).integrity_check,
      ).toBe("ok");
      // Starting again runs nothing: each is recorded, with what its SQL hashed to.
      expect(applyMigrations(db, shipped)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("leaves the old database as it was when this migration fails part way, and the old host can still open it", () => {
    const db = oldHost();
    try {
      const names = (sql: string) =>
        db
          .prepare(sql)
          .all()
          .map((row) => Object.values(row)[0]);
      const columns = (table: string) =>
        db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((row) => String((row as { name: string }).name));
      const shape = () => ({
        tables: names(
          "SELECT name FROM sqlite_master WHERE type IN ('table', 'index') ORDER BY name",
        ),
        projectColumns: columns("project"),
        sessionColumns: columns("session"),
        applied: names("SELECT id FROM schema_migration ORDER BY id"),
      });
      const was = { rows: counts(db), shape: shape() };
      // The migration as shipped, with one statement more at its end that cannot run: everything
      // of its own has been written by then.
      const broken = shipped.map((one) =>
        one.id === "0038-project-leader"
          ? { ...one, sql: `${one.sql}\nSELECT * FROM no_such_table_anywhere;` }
          : one,
      );
      expect(() => applyMigrations(db, broken)).toThrow(/0038-project-leader/u);
      // Not one table, column, index or row of it stays, and it is not recorded as applied.
      expect(shape()).toEqual(was.shape);
      expect(counts(db)).toEqual(was.rows);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(
        (
          db.prepare("PRAGMA integrity_check").get() as {
            integrity_check: string;
          }
        ).integrity_check,
      ).toBe("ok");
      // The next start, with the migration as it ships, takes on that database as it would have.
      expect(applyMigrations(db, shipped)).toEqual([
        "0038-project-leader",
        "0039-project-direct",
        "0040-home-leader",
        "0041-worker-delegation",
        "0042-project-rust-acceleration",
        "0043-session-native-title",
        "0044-task-branch-changes",
        "0045-model-overrides",
        "0046-layerfs-task",
        "0047-frozen-main-chat",
        "0048-task-temp-sessions",
        "0049-chat-archive",
        "0050-session-native-file",
        "0051-worktree-base-sync",
        "0052-native-children",
        "0053-relay-devices-and-mutations",
        "0054-schedules",
        "0055-remove-project-default-runtime",
        "0056-git-projects",
        "0057-agent-soft-delete",
        "0058-project-soft-delete",
        "0059-unified-free-chats",
        "0060-mcp-tool-idempotency",
        "0061-manual-children",
        "0062-library-sync-applied",
        "0063-artifacts",
        "0064-task-priority",
        "0065-task-dispatch",
        "0066-project-adhd-mode",
        "0067-directory-default-branch",
        "0068-task-bug-review",
        "0069-session-context-sources",
        "0070-task-later-status",
        "0071-schedule-creator",
        "0072-prompt-shortcuts",
        "0073-leader-facts-cursor",
        "0074-interactive-artifacts",
        "0075-message-history-revisions",
        "0076-agent-account-profiles",
        "0077-steer-delivery",
        "0078-leader-delivery",
        "0079-task-branch-names",
        "0080-bug-review-subtask",
        "0081-workspace-delivery",
        "0082-task-pull-requests",
        "0083-task-swarm-mode",
        "0084-swarm-delivery",
        "0085-blood-native-tables",
      ]);
      expect(columns("project")).toContain("leader_agent_id");
      expect(counts(db)).toEqual(was.rows);
    } finally {
      db.close();
    }
  });

  it("takes a Leader in 0038 only where old stewards name one agent, and clears project default runtime in 0055", () => {
    const db = oldHost();
    try {
      applyMigrations(db, shipped.slice(0, at("0038-project-leader") + 1));
      const leaders = Object.fromEntries(
        db
          .prepare("SELECT id, leader_agent_id FROM project ORDER BY id")
          .all()
          .map((row) => [
            (row as { id: string }).id,
            (row as { leader_agent_id: string | null }).leader_agent_id,
          ]),
      );
      expect(leaders).toEqual({
        // Both chats named Ada, who is there and runs here.
        p_one: "ada",
        // The chats disagree: nobody is chosen until someone chooses.
        p_two: null,
        // Nothing to read a Leader from.
        p_none: null,
        // The agent is gone.
        p_gone: null,
        // The agent runs on another machine than the project.
        p_far: null,
        // An agent's own directory has no Leader: its chats go on as they did.
        home: null,
      });
      // After applying all shipped migrations (including 0055), project default runtime is cleared.
      applyMigrations(db, shipped);
      const after = db
        .prepare("SELECT leader_agent_id, follows_home FROM project")
        .all() as { leader_agent_id: string | null; follows_home: number }[];
      expect(
        after.every(
          (row) => row.leader_agent_id === null && row.follows_home === 0,
        ),
      ).toBe(true);
      expect(
        db.prepare("SELECT DISTINCT adhd_mode FROM project").all(),
      ).toEqual([{ adhd_mode: 0 }]);
      expect(() => {
        db.exec("UPDATE project SET adhd_mode = 2");
      }).toThrow(/CHECK/u);
      // Nothing is shared until someone turns it on, and no old chat is made the main one.
      expect(
        db
          .prepare("SELECT count(*) AS n FROM project WHERE share_reports <> 0")
          .get(),
      ).toEqual({ n: 0 });
      expect(
        db
          .prepare("SELECT count(*) AS n FROM conversation WHERE main <> 0")
          .get(),
      ).toEqual({ n: 0 });
      // The execution chat's steward is not a project's steward.
      expect(
        db
          .prepare("SELECT steward_id FROM conversation WHERE id = 'd_task'")
          .get(),
      ).toEqual({ steward_id: "ada" });
    } finally {
      db.close();
    }
  });

  it("makes every current side of a project chat an instance of the agent's context in 0038, then re-attaches them in 0059", () => {
    const db = oldHost();
    try {
      applyMigrations(db, through0058());
      const session = (id: string) =>
        db
          .prepare(
            "SELECT id, conversation_id, project_id, retired, native_id, cwd FROM session WHERE id = ?",
          )
          .get(id);
      // Ada's two sides of p_one belong to the project and the agent now, to no one chat, and
      // keep what the runtime calls them and where they ran.
      expect(session("s1")).toEqual({
        id: "s1",
        conversation_id: null,
        project_id: "p_one",
        retired: 0,
        native_id: "n1",
        cwd: "/repos/a",
      });
      expect(session("s2")).toEqual({
        id: "s2",
        conversation_id: null,
        project_id: "p_one",
        retired: 0,
        native_id: "n2",
        cwd: "/repos/b",
      });
      // The one whose chat has a reply under way is current; the other is kept for a turn that
      // starts where it did.
      expect(
        db
          .prepare("SELECT project_id, agent_id, session_id FROM agent_context")
          .all(),
      ).toEqual([
        { project_id: "p_one", agent_id: "ada", session_id: "s1" },
        { project_id: "p_two", agent_id: "ada", session_id: "s3" },
      ]);
      // Each instance was shown its own chat as far as its member's mark said, and no other.
      expect(
        db
          .prepare(
            "SELECT session_id, conversation_id, last_seq FROM session_seen ORDER BY session_id, conversation_id",
          )
          .all(),
      ).toEqual([
        { session_id: "s1", conversation_id: "c1", last_seq: 3 },
        { session_id: "s2", conversation_id: "c2", last_seq: 2 },
        { session_id: "s3", conversation_id: "d1", last_seq: 2 },
      ]);
      // Every member's row points at the current instance, with that instance's mark on the chat:
      // c2 was shown to s2, never to s1, so s1 starts c2 from the beginning when a turn goes there.
      expect(
        db
          .prepare(
            "SELECT conversation_id, agent_id, session_id, last_seq FROM participant ORDER BY conversation_id, agent_id",
          )
          .all(),
      ).toEqual([
        {
          conversation_id: "c1",
          agent_id: "ada",
          session_id: "s1",
          last_seq: 3,
        },
        {
          conversation_id: "c2",
          agent_id: "ada",
          session_id: "s1",
          last_seq: 0,
        },
        {
          conversation_id: "d1",
          agent_id: "ada",
          session_id: "s3",
          last_seq: 2,
        },
        // Bob has no session in p_two: he has none current, and keeps how far he was shown d2.
        {
          conversation_id: "d2",
          agent_id: "bob",
          session_id: null,
          last_seq: 4,
        },
        {
          conversation_id: "d_task",
          agent_id: "ada",
          session_id: "s_task",
          last_seq: 0,
        },
        {
          conversation_id: "f1",
          agent_id: "cal",
          session_id: null,
          last_seq: 0,
        },
        {
          conversation_id: "free",
          agent_id: "ada",
          session_id: "s_free",
          last_seq: 0,
        },
      ]);
      // What is not the side of an ordinary chat of a project stays whose it was: a retired
      // session is history where it was, an execution chat's session is the task's, and a free
      // chat's is its own.
      expect(session("s_old")).toMatchObject({
        conversation_id: "c1",
        project_id: null,
        retired: 1,
      });
      expect(session("s_task")).toMatchObject({
        conversation_id: "d_task",
        project_id: null,
      });
      expect(session("s_free")).toMatchObject({
        conversation_id: "free",
        project_id: null,
      });
      // What was spent is still said of the chat it was spent in.
      expect(
        db.prepare("SELECT conversation_id FROM channel WHERE id = 'ch'").get(),
      ).toEqual({ conversation_id: "free" });
      // Applying 0059 re-attaches each chat's session back to its owning conversation.
      applyMigrations(db, shipped);
      expect(session("s1")).toMatchObject({
        conversation_id: "c1",
        project_id: null,
      });
      expect(session("s2")).toMatchObject({
        conversation_id: "c2",
        project_id: null,
      });
      expect(session("s3")).toMatchObject({
        conversation_id: "d1",
        project_id: null,
      });
    } finally {
      db.close();
    }
  });

  it("takes the chat written to last when no chat of the agent has work waiting", () => {
    const db = oldHost();
    try {
      // c1's reply ends, and c2 is written to later: nothing waits anywhere.
      db.exec(
        "UPDATE message SET status = 'done' WHERE id = 'r2'; UPDATE conversation SET updated_at = 900 WHERE id = 'c2';",
      );
      applyMigrations(db, through0058());
      expect(
        db
          .prepare(
            "SELECT session_id FROM agent_context WHERE project_id = 'p_one' AND agent_id = 'ada'",
          )
          .get(),
      ).toEqual({ session_id: "s2" });
      expect(
        db
          .prepare(
            "SELECT session_id, last_seq FROM participant WHERE conversation_id = 'c1'",
          )
          .get(),
      ).toEqual({ session_id: "s2", last_seq: 0 });
    } finally {
      db.close();
    }
  });

  it("keeps the context when the chat it was opened in goes", () => {
    const db = oldHost();
    try {
      applyMigrations(db, through0058());
      // The earliest chat of the project is deleted: the instance it opened belongs to the
      // project and the agent, so it stays, with what the runtime calls it.
      db.prepare("DELETE FROM conversation WHERE id = 'c1'").run();
      expect(
        db
          .prepare(
            "SELECT session_id FROM agent_context WHERE project_id = 'p_one' AND agent_id = 'ada'",
          )
          .get(),
      ).toEqual({ session_id: "s1" });
      expect(
        db.prepare("SELECT native_id, cwd FROM session WHERE id = 's1'").get(),
      ).toEqual({ native_id: "n1", cwd: "/repos/a" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("leaves a project with no Leader when its Leader is deleted, and the context goes with the agent", () => {
    const db = oldHost();
    try {
      applyMigrations(db, shipped);
      db.prepare("DELETE FROM agent WHERE id = 'ada'").run();
      expect(
        db
          .prepare("SELECT leader_agent_id FROM project WHERE id = 'p_one'")
          .get(),
      ).toEqual({ leader_agent_id: null });
      expect(
        db
          .prepare(
            "SELECT count(*) AS n FROM agent_context WHERE agent_id = 'ada'",
          )
          .get(),
      ).toEqual({ n: 0 });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("project direct conversations", () => {
  it("keeps the matching main chat in preference to a topic and reuses each unique one-agent history", () => {
    const db = oldHost();
    try {
      applyMigrations(db, shipped.slice(0, at("0039-project-direct")));
      db.exec("UPDATE conversation SET main=1 WHERE id='c1'");
      const was = counts(db);
      applyMigrations(db, shipped);
      expect(counts(db)).toEqual(was);
      expect(
        db
          .prepare(
            "SELECT id,direct_agent_id,main FROM conversation WHERE direct_agent_id IS NOT NULL ORDER BY id",
          )
          .all(),
      ).toEqual([
        { id: "c1", direct_agent_id: "ada", main: 1 },
        { id: "d1", direct_agent_id: "ada", main: 0 },
        { id: "d2", direct_agent_id: "bob", main: 0 },
      ]);
      // The main marker is history: `0047` dropped the trigger that moved it to the
      // configured agent's chat, so a change of configuration leaves it where it was.
      db.exec("UPDATE project SET leader_agent_id='bob' WHERE id='p_two'");
      expect(
        db
          .prepare(
            "SELECT id FROM conversation WHERE project_id='p_two' AND main=1",
          )
          .get(),
      ).toBeUndefined();
      // Migration 0059 dropped the `project_agent_chat` unique index so multiple chats can share
      // the same (project_id, direct_agent_id).
      expect(() => {
        db.exec("UPDATE conversation SET direct_agent_id='ada' WHERE id='c2'");
      }).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("leaves ambiguous, multi-agent, forked and channel-bound timelines as history", () => {
    const db = oldHost();
    try {
      applyMigrations(db, shipped.slice(0, at("0039-project-direct")));
      db.exec(`
        UPDATE conversation SET main=1 WHERE id='d1';
        INSERT INTO participant(conversation_id,agent_id,last_seq,invited_at) VALUES ('d1','bob',0,0);
        UPDATE conversation SET own_context=1 WHERE id='d2';
        UPDATE channel SET conversation_id='c1';
        UPDATE channel_chat SET conversation_id='c2';
      `);
      const was = counts(db);
      applyMigrations(db, shipped);
      expect(counts(db)).toEqual(was);
      expect(
        db
          .prepare(
            "SELECT id FROM conversation WHERE main=1 OR direct_agent_id IS NOT NULL",
          )
          .all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("does not pick a winner between two matching topics", () => {
    const db = oldHost();
    try {
      applyMigrations(db, shipped);
      expect(
        db
          .prepare(
            "SELECT id FROM conversation WHERE project_id='p_one' AND direct_agent_id IS NOT NULL",
          )
          .all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  });
});

it("upgrades a preview Bug Review database without reapplying its ALTER TABLEs", () => {
  const db = openDatabase(":memory:");
  try {
    const review = expectPresent(shipped[at("0068-task-bug-review")]);
    applyMigrations(db, [
      ...shipped.slice(0, at("0066-project-adhd-mode")),
      { ...review, id: "0066-task-bug-review" },
    ]);
    const target = shipped.slice(0, at(review.id) + 1);
    expect(applyMigrations(db, target)).toEqual([
      "0066-project-adhd-mode",
      "0067-directory-default-branch",
    ]);
    expect(applyMigrations(db, target)).toEqual([]);
    expect(() =>
      applyMigrations(db, [{ ...review, sql: `${review.sql} ` }]),
    ).toThrow(/changed after it was applied/u);
  } finally {
    db.close();
  }
});
