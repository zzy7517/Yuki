/*
 * The migration that pulls a project apart from a directory (`0036-project-directories`), run on a
 * database of the shape the host had before it: a project was one directory, so a chat of two
 * projects worked in two directories and could not be one project's, and nothing could work in a
 * directory another project worked in.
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
const before = () => shipped.slice(0, at("0036-project-directories"));

/**
 * A database as the host left it under the old model, and the ids in it that mean something here:
 *
 * - `a` and `b` are two projects, each one directory, and both are Ada's machine's.
 * - `home` is Ada's own home, an `agent_home`.
 * - `chat` is a group that worked in `a` and `b`, in that order; `solo` is a chat of one member in
 *   `b`; `free` is a chat in Ada's home, which is what a chat with no project is.
 * - `in_b` is a task of `chat` that works in `b` alone (the chat was in `a` and `b`, the task was
 *   cut down to the second): its project is `a`, and its worktree is `b`'s.
 * - `note` is a task of no project, as an old board could hold.
 * - `far` is a project of an SSH host that has since been forgotten, and `lab` one of a host that
 *   is still there but away.
 */
function oldHost(): { db: DatabaseSync; paths: Record<string, string> } {
  const db = openDatabase(":memory:");
  applyMigrations(db, before());
  const paths = {
    a: "/repos/a",
    b: "/repos/b",
    home: "/agents/ada",
    far: "/srv/far",
  };
  db.exec(`
    INSERT INTO machine (id, kind, name, created_at) VALUES
      ('m1', 'primary', 'here', 0),
      ('m-far', 'ssh', 'old-box', 0),
      ('m-lab', 'ssh', 'lab-box', 0);
    INSERT INTO ssh_host (id, machine_id, label, host, port, username, source, created_at, updated_at, removed_at) VALUES
      ('h-far', 'm-far', 'old-box', 'old.example.invalid', 22, 'ada', 'manual', 0, 0, 500),
      ('h-lab', 'm-lab', 'lab-box', 'lab.example.invalid', 22, 'ada', 'manual', 0, 0, NULL);
    INSERT INTO agent (id, name, runtime, model, created_at, updated_at) VALUES
      ('ada', 'Ada', 'claude', NULL, 0, 0);
    INSERT INTO project (id, machine_id, path, name, kind, owner_agent_id, archived, git, description, created_at, updated_at) VALUES
      ('a', 'm1', '${paths.a}', 'a', 'project', NULL, 0, 1, 'The first', 0, 0),
      ('b', 'm1', '${paths.b}', 'b', 'project', NULL, 0, 1, '', 0, 0),
      ('home', 'm1', '${paths.home}', 'Ada', 'agent_home', 'ada', 0, 0, '', 0, 0),
      ('far', 'm-far', '${paths.far}', 'far', 'project', NULL, 0, 1, '', 0, 0);
    INSERT INTO conversation (id, project_id, kind, name, steward_id, created_at, updated_at) VALUES
      ('chat', 'a', 'group', 'Both', 'ada', 0, 0),
      ('solo', 'b', 'group', 'One member', 'ada', 0, 0),
      ('free', 'home', 'group', 'Ada alone', 'ada', 0, 0);
    INSERT INTO conversation_project (conversation_id, project_id, position) VALUES
      ('chat', 'a', 0),
      ('chat', 'b', 1),
      ('solo', 'b', 0),
      ('free', 'home', 0);
    INSERT INTO participant (conversation_id, agent_id, last_seq, invited_at) VALUES
      ('chat', 'ada', 1, 0),
      ('solo', 'ada', 0, 0),
      ('free', 'ada', 0, 0);
    INSERT INTO message (id, conversation_id, seq, kind, author, agent_id, text, status, created_at, updated_at) VALUES
      ('m1', 'chat', 1, 'message', 'user', NULL, 'Both, please.', 'done', 1, 1);
    INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, created_at, updated_at) VALUES
      ('s-chat', 'ada', 'chat', 'claude', '${paths.a}', 1, 1);
    INSERT INTO task (id, title, status, assignee_agent, conversation_id, origin_conversation_id, project_id, workspace_mode, worktree_path, worktree_branch, created_at, updated_at) VALUES
      ('in_b', 'Only the second', 'in_progress', 'ada', 'chat', 'chat', 'a', 'worktree', '/data/worktrees/b/task-1', 'yuki/task-1', 2, 2),
      ('note', 'A note', 'todo', NULL, NULL, NULL, NULL, 'local', NULL, NULL, 3, 3);
    INSERT INTO task_workspace (task_id, project_id, position, path, branch) VALUES
      ('in_b', 'b', 0, '/data/worktrees/b/task-1', 'yuki/task-1');
  `);
  return { db, paths };
}

describe("the migration that pulls a project apart from a directory", () => {
  it("keeps the chat of two projects in the first, the task that works in the second there, and the directories each names", () => {
    const { db, paths } = oldHost();
    try {
      const ran = applyMigrations(db, shipped);
      expect(ran).toContain("0036-project-directories");

      // Every directory a project was keeps the project's own id: an old client's `projectId`
      // still names something, and it names both the project and its directory.
      expect(
        db
          .prepare(
            "SELECT id, machine_id, path, git FROM directory ORDER BY id",
          )
          .all(),
      ).toEqual([
        { id: "a", machine_id: "m1", path: paths.a, git: 1 },
        { id: "b", machine_id: "m1", path: paths.b, git: 1 },
        { id: "far", machine_id: "m-far", path: paths.far, git: 1 },
        { id: "home", machine_id: "m1", path: paths.home, git: 0 },
      ]);
      // Each project works in the directory it was, first. The chat's second project is that
      // project's directory too, which joins the project the chat belongs to: a selection stays a
      // subset of its project's directories, and no project is merged into another.
      expect(
        db
          .prepare(
            "SELECT project_id, directory_id, position FROM project_directory ORDER BY project_id, position",
          )
          .all(),
      ).toEqual([
        { project_id: "a", directory_id: "a", position: 0 },
        { project_id: "a", directory_id: "b", position: 1 },
        { project_id: "b", directory_id: "b", position: 0 },
        { project_id: "far", directory_id: "far", position: 0 },
        { project_id: "home", directory_id: "home", position: 0 },
      ]);
      // The chat worked in both, in its order, and belongs to the first; the chat of one member
      // and the free chat keep the one directory each had. Nothing else grew: the second project is
      // still a project, with its own directory, and the free chat is still Ada's own.
      expect(
        db
          .prepare(
            "SELECT conversation_id, directory_id, position FROM effective_conversation_directory ORDER BY conversation_id, position",
          )
          .all(),
      ).toEqual([
        { conversation_id: "chat", directory_id: "a", position: 0 },
        { conversation_id: "chat", directory_id: "b", position: 1 },
        { conversation_id: "free", directory_id: "home", position: 0 },
        { conversation_id: "solo", directory_id: "b", position: 0 },
      ]);
      expect(
        db
          .prepare("SELECT id, project_id, kind FROM conversation ORDER BY id")
          .all(),
      ).toEqual([
        { id: "chat", project_id: "a", kind: "group" },
        { id: "free", project_id: "home", kind: "group" },
        { id: "solo", project_id: "b", kind: "group" },
      ]);
      // The task belongs to the chat's project and works in the second directory alone: the
      // project is `a`, and where it works is `b`. Its own worktree columns are that row's.
      expect(
        db
          .prepare(
            "SELECT id, project_id, workspace_mode, worktree_path, worktree_branch FROM task ORDER BY id",
          )
          .all(),
      ).toEqual([
        {
          id: "in_b",
          project_id: "a",
          workspace_mode: "worktree",
          worktree_path: "/data/worktrees/b/task-1",
          worktree_branch: "yuki/task-1",
        },
        {
          id: "note",
          project_id: null,
          workspace_mode: "local",
          worktree_path: null,
          worktree_branch: null,
        },
      ]);
      expect(
        db
          .prepare(
            "SELECT task_id, directory_id, position, path, branch FROM task_workspace ORDER BY task_id",
          )
          .all(),
      ).toEqual([
        {
          task_id: "in_b",
          directory_id: "b",
          position: 0,
          path: "/data/worktrees/b/task-1",
          branch: "yuki/task-1",
        },
      ]);
      // A chat belongs to one project, said in one row now; its own list is the one it works in.
      expect(
        db
          .prepare(
            "SELECT conversation_id, project_id, position FROM conversation_project ORDER BY conversation_id",
          )
          .all(),
      ).toEqual([
        { conversation_id: "chat", project_id: "a", position: 0 },
        { conversation_id: "free", project_id: "home", position: 0 },
        { conversation_id: "solo", project_id: "b", position: 0 },
      ]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps what a chat said, its session, and a host that was forgotten, and asks nothing of a disk", () => {
    const { db } = oldHost();
    try {
      applyMigrations(db, shipped);
      // Nothing of a message, a session or a host went with the change.
      expect(
        db.prepare("SELECT id, conversation_id, text FROM message").all(),
      ).toEqual([{ id: "m1", conversation_id: "chat", text: "Both, please." }]);
      // The chat's session is kept, where it starts, and is now an instance of the agent's context
      // in the project (`0038-project-leader`): the project's and the agent's, and no one chat's.
      expect(
        db
          .prepare(
            "SELECT id, conversation_id, project_id, agent_id, cwd FROM session",
          )
          .all(),
      ).toEqual([
        {
          id: "s-chat",
          conversation_id: null,
          project_id: "a",
          agent_id: "ada",
          cwd: "/repos/a",
        },
      ]);
      expect(
        db
          .prepare(
            "SELECT id, machine_id, removed_at FROM ssh_host ORDER BY id",
          )
          .all(),
      ).toEqual([
        { id: "h-far", machine_id: "m-far", removed_at: 500 },
        { id: "h-lab", machine_id: "m-lab", removed_at: null },
      ]);
      // The project of a host that was forgotten is a project still, on that host's machine.
      expect(
        db.prepare("SELECT id, machine_id FROM project WHERE id = 'far'").get(),
      ).toEqual({ id: "far", machine_id: "m-far" });
      // The project table is a piece of work now: no path of its own, and no promise that one
      // directory is one project.
      expect(
        db.prepare("SELECT name FROM pragma_table_info('project')").all(),
      ).not.toContainEqual({ name: "path" });
      // A second project may work in a directory another one works in: the place has an identity
      // of its own now, and it is not the project's.
      db.exec(`
        INSERT INTO project (id, machine_id, name, kind, archived, description, created_at, updated_at)
          VALUES ('second', 'm1', 'Second', 'project', 0, '', 0, 0);
        INSERT INTO project_directory (project_id, directory_id, position) VALUES ('second', 'b', 0);
      `);
      expect(
        db
          .prepare(
            "SELECT project_id FROM project_directory WHERE directory_id = 'b' ORDER BY project_id",
          )
          .all(),
      ).toEqual([
        { project_id: "a" },
        { project_id: "b" },
        { project_id: "second" },
      ]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps a free chat as the source and aligns the execution chat with the task owner", () => {
    const { db } = oldHost();
    try {
      db.exec(`
        INSERT INTO task (id,title,status,conversation_id,origin_conversation_id,project_id,workspace_mode,created_at,updated_at)
          VALUES ('from_free','SDK','todo','free','free','b','local',0,0);
        INSERT INTO task_workspace (task_id,project_id,position) VALUES ('from_free','b',0);
        UPDATE task SET project_id='b' WHERE id='in_b';
        INSERT INTO conversation (id,project_id,kind,name,task_id,created_at,updated_at) VALUES ('run','b','group','SDK','in_b',0,0);
        INSERT INTO conversation_project (conversation_id,project_id,position) VALUES ('run','b',0);
      `);
      applyMigrations(db, shipped);
      expect(
        db
          .prepare(
            "SELECT project_id,conversation_id FROM task WHERE id='from_free'",
          )
          .get(),
      ).toEqual({ project_id: "b", conversation_id: "free" });
      expect(
        db
          .prepare(
            "SELECT directory_id FROM project_directory WHERE project_id='home'",
          )
          .all(),
      ).toEqual([{ directory_id: "home" }]);
      expect(
        db
          .prepare(
            "SELECT c.project_id,link.project_id AS owner,d.directory_id FROM conversation c JOIN conversation_project link ON link.conversation_id=c.id JOIN conversation_directory d ON d.conversation_id=c.id WHERE c.id='run'",
          )
          .get(),
      ).toEqual({ project_id: "a", owner: "a", directory_id: "b" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("recognizes an identical rebuild applied under the pre-merge migration number", () => {
    const { db } = oldHost();
    try {
      const rebuild = expectPresent(shipped[at("0036-project-directories")]);
      applyMigrations(db, [{ ...rebuild, id: "0035-project-directories" }]);
      expect(applyMigrations(db, shipped)).not.toContain(rebuild.id);
      expect(applyMigrations(db, shipped)).toEqual([]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("runs once: a host starting again finds nothing to apply, and the same rows", () => {
    const { db } = oldHost();
    try {
      expect(applyMigrations(db, shipped)).toContain(
        "0036-project-directories",
      );
      const directories = db
        .prepare("SELECT id, path FROM directory ORDER BY id")
        .all();
      const links = db
        .prepare(
          "SELECT project_id, directory_id, position FROM project_directory ORDER BY project_id, position",
        )
        .all();
      // A second start: the migration is in `schema_migration`, so it is not run again.
      expect(applyMigrations(db, shipped)).toEqual([]);
      expect(
        db.prepare("SELECT id, path FROM directory ORDER BY id").all(),
      ).toEqual(directories);
      expect(
        db
          .prepare(
            "SELECT project_id, directory_id, position FROM project_directory ORDER BY project_id, position",
          )
          .all(),
      ).toEqual(links);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("takes nothing away with a project it deletes: its directories go, and another project's stay", () => {
    const { db } = oldHost();
    try {
      applyMigrations(db, shipped);
      // The chat's second project is deleted: the link goes with it, the directory stays (the
      // first project works in it now), and the chat keeps what it worked in.
      expect(
        db.prepare("DELETE FROM project WHERE id = 'b'").run().changes,
      ).toBe(1);
      expect(
        db.prepare("SELECT id FROM directory WHERE id = 'b'").all(),
      ).toEqual([{ id: "b" }]);
      expect(
        db
          .prepare(
            "SELECT project_id, directory_id FROM project_directory WHERE directory_id = 'b'",
          )
          .all(),
      ).toEqual([{ project_id: "a", directory_id: "b" }]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
