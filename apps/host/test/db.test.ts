/*
 * The database and its migrations (`db.ts`): brought up to date once, in order, and never under
 * a migration that changed after it was applied.
 */
import { expectPresent } from "../../../test/expect-present";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { fileURLToPath } from "node:url";
import {
  rowOf,
  sqlLiteral,
  sqlNullableText,
  sqlNumber,
  sqlText,
  Store,
} from "@yuki/host-core/store";

/** A directory of migrations, written as files the way they are kept. */
function migrations(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "yuki-migrations-"));
  for (const [name, sql] of Object.entries(files)) {
    writeFileSync(join(dir, name), sql);
  }
  return dir;
}

/** The directory the host reads its own from (`host.ts`); nothing bundles or copies the files. */
const shippedDir = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);

/** The migrations the host ships, read as it reads them: what these tests expect from. */
const shipped = loadMigrations(shippedDir);

/** Where a migration the host ships sits in that order; a name it does not have is a stale test. */
function at(id: string): number {
  const index = shipped.findIndex((one) => one.id === id);
  if (index === -1) {
    throw new Error(`${shippedDir}: no migration ${id}`);
  }
  return index;
}

describe("migrations", () => {
  it("identifies pre-task workers by their system intro, leaving the original chat alone", () => {
    const db = openDatabase(":memory:");
    try {
      applyMigrations(db, shipped.slice(0, at("0084-swarm-delivery")));
      db.exec(`
        INSERT INTO machine (id, kind, name, created_at) VALUES ('m', 'primary', 'here', 0);
        INSERT INTO project (id, machine_id, name, created_at, updated_at)
          VALUES ('p', 'm', 'Project', 0, 0);
        INSERT INTO conversation (id, project_id, kind, name, own_context, created_at, updated_at)
          VALUES ('c', 'p', 'group', 'chat', 1, 0, 0), ('w', 'p', 'group', 'worker', 1, 0, 0);
        INSERT INTO message (id, conversation_id, seq, kind, author, data, created_at, updated_at)
          VALUES ('a','c',1,'system','system','{"event":"swarm_delivery","swarmId":"sw_0123456789","deliveryKind":"wake"}',0,0),
                 ('b','w',1,'system','system','{"event":"swarm_delivery","swarmId":"sw_0123456789","deliveryKind":"intro"}',0,0);
      `);
      applyMigrations(db, shipped);
      expect(
        db.prepare("SELECT id, swarm_id FROM conversation ORDER BY id").all(),
      ).toEqual([
        { id: "c", swarm_id: null },
        { id: "w", swarm_id: "sw_0123456789" },
      ]);
    } finally {
      db.close();
    }
  });

  it.each(["main", "preview"])(
    "applies message history and interactive artifacts once when upgrading the %s database",
    (build) => {
      const db = openDatabase(":memory:");
      try {
        const artifacts = expectPresent(
          shipped[at("0074-interactive-artifacts")],
        );
        const history = expectPresent(
          shipped[at("0075-message-history-revisions")],
        );
        applyMigrations(db, shipped.slice(0, at(artifacts.id)));
        if (build === "preview") {
          applyMigrations(db, [
            { ...history, id: "0074-message-history-revisions" },
          ]);
          db.exec("UPDATE message_history_watermark SET revision = 42");
        } else {
          applyMigrations(db, [artifacts]);
        }
        const target = shipped.slice(0, at(history.id) + 1);
        expect(applyMigrations(db, target)).toEqual([
          build === "preview" ? artifacts.id : history.id,
        ]);
        expect(applyMigrations(db, target)).toEqual([]);
        expect(
          db.prepare("SELECT revision FROM message_history_watermark").get(),
        ).toEqual({ revision: build === "preview" ? 42 : 0 });
        expect(() =>
          applyMigrations(db, [{ ...history, sql: `${history.sql} ` }]),
        ).toThrow(/changed after it was applied/u);
      } finally {
        db.close();
      }
    },
  );

  it.each(["main", "preview"])(
    "preserves single-file artifacts when upgrading the %s database",
    (build) => {
      const db = openDatabase(":memory:");
      try {
        const leader = at("0073-leader-facts-cursor");
        const interactive = expectPresent(
          shipped[at("0074-interactive-artifacts")],
        );
        applyMigrations(db, shipped.slice(0, leader));
        db.exec(`
          INSERT INTO artifact (id,title,kind,created_by_kind,created_at,updated_at)
            VALUES ('old','Notes','html','user',1,1);
          INSERT INTO artifact_version (artifact_id,version,filename,content_type,size,sha256,created_by_kind,created_at)
            VALUES ('old',1,'notes.html','text/html',7,'original','user',1);
        `);
        if (build === "preview") {
          applyMigrations(db, [
            { ...interactive, id: "0073-interactive-artifacts" },
          ]);
        } else {
          applyMigrations(db, [expectPresent(shipped[leader])]);
        }
        const target = shipped.slice(0, at(interactive.id) + 1);
        expect(applyMigrations(db, target)).toEqual([
          build === "preview" ? "0073-leader-facts-cursor" : interactive.id,
        ]);
        expect(applyMigrations(db, target)).toEqual([]);
        expect(
          db
            .prepare(
              "SELECT filename,sha256,files,capabilities FROM artifact_version WHERE artifact_id='old'",
            )
            .get(),
        ).toEqual({
          filename: "notes.html",
          sha256: "original",
          files: "[]",
          capabilities: "[]",
        });
        expect(() =>
          applyMigrations(db, [{ ...interactive, sql: `${interactive.sql} ` }]),
        ).toThrow(/changed after it was applied/u);
      } finally {
        db.close();
      }
    },
  );

  it("are read in numeric order, and a file that is not one is an error", () => {
    const dir = migrations({
      "0002-two.sql": "SELECT 2;",
      "0001-one.sql": "SELECT 1;",
      "0010-ten.sql": "SELECT 10;",
    });
    try {
      expect(loadMigrations(dir).map((migration) => migration.id)).toEqual([
        "0001-one",
        "0002-two",
        "0010-ten",
      ]);
      writeFileSync(join(dir, "notes.txt"), "");
      expect(() => loadMigrations(dir)).toThrow(/not a migration: notes\.txt/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const twice = migrations({ "0001-a.sql": "", "0001-b.sql": "" });
    try {
      expect(() => loadMigrations(twice)).toThrow(/claim one number/u);
    } finally {
      rmSync(twice, { recursive: true, force: true });
    }
  });

  it("are numbered 0001 up in one step, so the next one cannot take a number already merged", () => {
    // Two branches that add a migration in the same week collide, and `loadMigrations` refuses
    // the pair by name. A number below the newest is free only where a number was skipped, so
    // the numbers running 0001 up with no hole leaves a collision as the only way to take one.
    // Check the combined host and machine library ledger.
    const numbers = shipped
      .map(({ id }) => Number(id.slice(0, 4)))
      .sort((left, right) => left - right);
    expect(numbers).toEqual(numbers.map((_, index) => index + 1));
  });

  it("apply once, each in its own transaction, and are recorded with a checksum", () => {
    const dir = migrations({
      "0001-first.sql":
        "CREATE TABLE a (id TEXT); INSERT INTO a VALUES ('one');",
      "0002-second.sql": "CREATE TABLE b (id TEXT);",
    });
    try {
      const db = openDatabase(":memory:");
      expect(applyMigrations(db, loadMigrations(dir))).toEqual([
        "0001-first",
        "0002-second",
      ]);
      expect(applyMigrations(db, loadMigrations(dir))).toEqual([]);
      const kept = db
        .prepare("SELECT id, checksum FROM schema_migration ORDER BY id")
        .all();
      expect(kept.map((row) => (row as { id: string }).id)).toEqual([
        "0001-first",
        "0002-second",
      ]);
      expect((kept[0] as { checksum: string }).checksum).toMatch(
        /^[0-9a-f]{64}$/u,
      );
      expect(db.prepare("SELECT id FROM a").all()).toEqual([{ id: "one" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("are refused when one changed after it was applied", () => {
    const dir = migrations({ "0001-first.sql": "CREATE TABLE a (id TEXT);" });
    try {
      const db = openDatabase(":memory:");
      applyMigrations(db, loadMigrations(dir));
      writeFileSync(
        join(dir, "0001-first.sql"),
        "CREATE TABLE a (id INTEGER);",
      );
      expect(() => applyMigrations(db, loadMigrations(dir))).toThrow(
        /0001-first changed after it was applied/u,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leave nothing behind when one fails", () => {
    const dir = migrations({
      "0001-first.sql": "CREATE TABLE a (id TEXT);",
      "0002-broken.sql": "CREATE TABLE b (id TEXT); THIS IS NOT SQL;",
    });
    try {
      const db = openDatabase(":memory:");
      expect(() => applyMigrations(db, loadMigrations(dir))).toThrow(
        /0002-broken: /u,
      );
      // The one before it was applied on its own, and stays; the broken one left nothing.
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'b'").get(),
      ).toBeUndefined();
      expect(applyMigrations(db, loadMigrations(dir).slice(0, 1))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("do not all have to succeed at once for the ones before to count", () => {
    const dir = migrations({
      "0001-first.sql": "CREATE TABLE a (id TEXT);",
      "0002-broken.sql": "THIS IS NOT SQL;",
    });
    try {
      const db = openDatabase(":memory:");
      expect(() => applyMigrations(db, loadMigrations(dir))).toThrow(
        /0002-broken: /u,
      );
      expect(db.prepare("SELECT id FROM schema_migration").all()).toEqual([
        { id: "0001-first" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("give what was made before them a row each, equal to the columns they keep", () => {
    const db = openDatabase(":memory:");
    // A data directory as it was before groups had several projects: its conversation and its
    // task are what those migrations of theirs made.
    applyMigrations(db, shipped.slice(0, at("0010-multi-project-groups")));
    db.prepare(
      "INSERT INTO machine (id, kind, name, created_at) VALUES ('m1', 'primary', 'here', 0)",
    ).run();
    for (const id of ["p1", "p2"]) {
      db.prepare(
        "INSERT INTO project (id, machine_id, path, name, created_at, updated_at) VALUES (?, 'm1', ?, ?, 0, 0)",
      ).run(id, `/repos/${id}`, id);
    }
    db.prepare(
      "INSERT INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES ('c1', 'p1', 'group', 'A group', 0, 0)",
    ).run();
    db.prepare(
      "INSERT INTO task (id, title, status, project_id, workspace_mode, worktree_path, worktree_branch, created_at, updated_at) VALUES ('t1', 'A task', 'todo', 'p1', 'worktree', '/data/worktrees/p1/task-1', 'yuki/task-1', 0, 0)",
    ).run();
    // A note: a task with no project has nothing to work in, then as now.
    db.prepare(
      "INSERT INTO task (id, title, status, created_at, updated_at) VALUES ('t2', 'A note', 'todo', 0, 0)",
    ).run();

    expect(applyMigrations(db, shipped)).toEqual(
      shipped.slice(at("0010-multi-project-groups")).map((one) => one.id),
    );
    // The group works in the one project its own column names, the first of its rows.
    expect(
      db
        .prepare(
          "SELECT conversation_id, project_id, position FROM conversation_project",
        )
        .all(),
    ).toEqual([{ conversation_id: "c1", project_id: "p1", position: 0 }]);
    // The directory each project was is one of its own, with the project's id, and the project
    // lists it first: nothing of what named a project by that id has to be renamed.
    expect(
      db
        .prepare("SELECT id, machine_id, path FROM directory ORDER BY id")
        .all(),
    ).toEqual([
      { id: "p1", machine_id: "m1", path: "/repos/p1" },
      { id: "p2", machine_id: "m1", path: "/repos/p2" },
    ]);
    expect(
      db
        .prepare(
          "SELECT project_id, directory_id, position FROM project_directory ORDER BY project_id",
        )
        .all(),
    ).toEqual([
      { project_id: "p1", directory_id: "p1", position: 0 },
      { project_id: "p2", directory_id: "p2", position: 0 },
    ]);
    // The task works in the directory its project was, and its own worktree columns are that
    // row's, path and branch alike; the note works nowhere.
    expect(
      db
        .prepare(
          "SELECT task_id, directory_id, position, path, branch FROM task_workspace ORDER BY task_id",
        )
        .all(),
    ).toEqual([
      {
        task_id: "t1",
        directory_id: "p1",
        position: 0,
        path: "/data/worktrees/p1/task-1",
        branch: "yuki/task-1",
      },
    ]);
    // The conversation works in the directory its project was, which is what it names.
    expect(
      db
        .prepare(
          "SELECT conversation_id, directory_id, position FROM conversation_directory",
        )
        .all(),
    ).toEqual([{ conversation_id: "c1", directory_id: "p1", position: 0 }]);
    // A conversation's links go with it, and a project's too.
    expect(
      db.prepare("DELETE FROM project WHERE id = 'p2'").run().changes,
    ).toBe(1);
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM task_workspace").get(),
    ).toEqual({ n: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("keeps existing name ownership when adding session titles", () => {
    const db = openDatabase(":memory:");
    applyMigrations(db, shipped.slice(0, at("0033-session-title")));
    db.exec(`INSERT INTO machine (id, kind, name, created_at) VALUES ('m', 'primary', 'here', 0);
      INSERT INTO project (id, machine_id, path, name, created_at, updated_at) VALUES ('p', 'm', '/project', 'Project', 0, 0);`);
    const sources = ["agent", "derived", "model", "user"];
    for (const source of sources) {
      db.prepare(
        "INSERT INTO conversation (id, project_id, kind, name, name_source, created_at, updated_at) VALUES (?, 'p', 'group', 'Title', ?, 0, 0)",
      ).run(source, source);
    }
    applyMigrations(db, shipped);
    expect(
      db.prepare("SELECT id, name_source FROM conversation ORDER BY id").all(),
    ).toEqual(sources.map((id) => ({ id, name_source: id })));
    db.close();
  });

  it("leaves a conversation one agent: its steward, or else the earliest", () => {
    const db = openDatabase(":memory:");
    applyMigrations(db, shipped.slice(0, at("0017-one-agent")));
    db.prepare(
      "INSERT INTO machine (id, kind, name, created_at) VALUES ('m1', 'primary', 'here', 0)",
    ).run();
    for (const [id, name] of [
      ["ada", "Ada"],
      ["bob", "Bob"],
    ] as const) {
      db.prepare(
        "INSERT INTO agent (id, name, runtime, created_at, updated_at) VALUES (?, ?, 'claude', 0, 0)",
      ).run(id, name);
    }
    db.prepare(
      "INSERT INTO project (id, machine_id, path, name, created_at, updated_at) VALUES ('p1', 'm1', '/repos/p1', 'p1', 0, 0)",
    ).run();
    db.prepare(
      "INSERT INTO conversation (id, project_id, kind, name, steward_id, created_at, updated_at) VALUES ('c1', 'p1', 'group', 'Keeps the steward', 'ada', 0, 0)",
    ).run();
    db.prepare(
      "INSERT INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES ('c2', 'p1', 'group', 'Keeps the earliest', 0, 0)",
    ).run();
    const join = db.prepare(
      "INSERT INTO participant (conversation_id, agent_id, last_seq, invited_at) VALUES (?, ?, 0, ?)",
    );
    // The steward joined later. They stay; the earlier one goes.
    join.run("c1", "bob", 1);
    join.run("c1", "ada", 2);
    // No steward: the earliest stays.
    join.run("c2", "ada", 1);
    join.run("c2", "bob", 5);

    expect(applyMigrations(db, shipped)).toEqual(
      shipped.slice(at("0017-one-agent")).map((one) => one.id),
    );
    expect(
      db
        .prepare(
          "SELECT conversation_id, agent_id FROM participant ORDER BY conversation_id",
        )
        .all(),
    ).toEqual([
      { conversation_id: "c1", agent_id: "ada" },
      { conversation_id: "c2", agent_id: "ada" },
    ]);
    expect(
      db.prepare("SELECT id, steward_id FROM conversation ORDER BY id").all(),
    ).toEqual([
      { id: "c1", steward_id: "ada" },
      { id: "c2", steward_id: "ada" },
    ]);
  });

  it("the host's own, bring up a schema whose foreign keys all point somewhere", () => {
    const db = openDatabase(":memory:");
    // Every file the directory holds, in the order they sort in: one skipped, or two applied
    // out of order, shows here as a difference.
    expect(applyMigrations(db, shipped)).toEqual(shipped.map((one) => one.id));
    // The per-machine limit on runs is gone: `machine` no longer carries its column.
    expect(
      db
        .prepare("PRAGMA table_info(machine)")
        .all()
        .map((row) => (row as { name: string }).name),
    ).not.toContain("max_active_runs");
    // The three `0003` made that nothing reads are gone, and the three still read are there.
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('task_run', 'session') AND name LIKE 'task_run_%' ORDER BY name",
        )
        .all(),
    ).toEqual([{ name: "task_run_open" }, { name: "task_run_task" }]);
    // Every foreign key is declared against a table that exists, and violations are enforced.
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() =>
      db
        .prepare(
          "INSERT INTO agent (name, runtime, machine_id, created_at, updated_at) VALUES ('A', 'claude', 'no-machine', 0, 0)",
        )
        .run(),
    ).toThrow();
    // A machine that is an SSH host is not deleted while its host is: a project on it would go
    // with it (machine is cascaded), and forgetting a host keeps those.
    db.prepare(
      "INSERT INTO machine (id, kind, name, created_at) VALUES ('m-ssh', 'ssh', 'lab', 0)",
    ).run();
    db.prepare(
      "INSERT INTO ssh_host (id, machine_id, host, source, created_at, updated_at) VALUES ('h1', 'm-ssh', 'lab', 'manual', 0, 0)",
    ).run();
    expect(() =>
      db.prepare("DELETE FROM machine WHERE id = 'm-ssh'").run(),
    ).toThrow();
    // The same computer, port and user is one host among those not forgotten; a forgotten one
    // does not keep another from being added.
    const add = (id: string, removed: boolean) => {
      db.prepare(
        "INSERT OR IGNORE INTO machine (id, kind, name, created_at) VALUES (?, 'ssh', 'lab', 0)",
      ).run(`m-${id}`);
      db.prepare(
        `INSERT INTO ssh_host (id, machine_id, host, source, created_at, updated_at${removed ? ", removed_at" : ""}) VALUES (?, ?, 'lab', 'manual', 0, 0${removed ? ", 1" : ""})`,
      ).run(id, `m-${id}`);
    };
    expect(() => {
      add("h2", false);
    }).toThrow();
    db.prepare("UPDATE ssh_host SET removed_at = 1 WHERE id = 'h1'").run();
    expect(() => {
      add("h2", false);
    }).not.toThrow();
  });
});

describe("the store", () => {
  it("runs between BEGIN and COMMIT, and takes back what a failing one wrote", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(db);
    db.exec("CREATE TABLE t (id TEXT)");
    expect(
      store.transaction(
        () => (
          store.run("INSERT INTO t VALUES ('a')"),
          store.readValue(sqlNumber, "SELECT COUNT(*) FROM t")
        ),
      ),
    ).toBe(1);
    expect(() =>
      store.transaction(() => {
        store.run("INSERT INTO t VALUES ('b')");
        throw new Error("half way");
      }),
    ).toThrow("half way");
    expect(store.readValue(sqlNumber, "SELECT COUNT(*) FROM t")).toBe(1);
  });

  it("checks each selected SQLite field without confusing a missing row with NULL", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(db);
    try {
      const read = rowOf({
        id: sqlText,
        name: sqlNullableText,
        kind: sqlLiteral("chat", "task"),
      });
      expect(store.readValue(sqlNullableText, "SELECT NULL")).toBeNull();
      expect(store.readValue(sqlText, "SELECT 'a' WHERE 0")).toBeUndefined();
      expect(store.readOne(read, "SELECT 1 WHERE 0")).toBeUndefined();
      expect(
        store.readOne(
          read,
          "SELECT ? AS id, NULL AS name, 'task' AS kind",
          "a",
        ),
      ).toEqual({
        id: "a",
        name: null,
        kind: "task",
      });
      expect(() => store.readValue(sqlNumber, "SELECT '3'")).toThrow(TypeError);
      expect(() =>
        store.readOne(read, "SELECT 'a' AS id, 'chat' AS kind"),
      ).toThrow(/name/u);
      expect(() =>
        store.readAll(
          read,
          "SELECT 'a' AS id, NULL AS name, 'chat' AS kind UNION ALL SELECT 'b', NULL, 'unexpected'",
        ),
      ).toThrow(/kind/u);
    } finally {
      db.close();
    }
  });

  it("joins a transaction opened inside another to the outer one", () => {
    const db = new DatabaseSync(":memory:");
    const store = new Store(db);
    db.exec("CREATE TABLE t (id TEXT)");
    const inner = store.transaction(() =>
      store.transaction(
        () => (store.run("INSERT INTO t VALUES ('a')"), "inner"),
      ),
    );
    expect(inner).toBe("inner");
    expect(store.readValue(sqlNumber, "SELECT COUNT(*) FROM t")).toBe(1);
    // A failure inside that the outer one catches still rolls the outer one back: no caller can
    // commit half of a change.
    expect(() =>
      store.transaction(() => {
        store.run("INSERT INTO t VALUES ('b')");
        try {
          store.transaction(() => {
            store.run("INSERT INTO t VALUES ('c')");
            throw new Error("inner");
          });
        } catch {
          // Caught on purpose: the outer one goes on, and must still not commit.
        }
        return "outer";
      }),
    ).toThrow(/transaction inside this one failed/u);
    expect(store.readValue(sqlNumber, "SELECT COUNT(*) FROM t")).toBe(1);
    // And the store is usable again: no transaction was left open by the throw.
    expect(
      store.transaction(() => store.run("INSERT INTO t VALUES ('d')").changes),
    ).toBe(1);
    expect(store.readValue(sqlNumber, "SELECT COUNT(*) FROM t")).toBe(2);
    expect(
      store.readValue(sqlText, "SELECT id FROM t ORDER BY id LIMIT 1"),
    ).toBe("a");
    expect(
      store.readOne(
        rowOf({ id: sqlText }),
        "SELECT id FROM t WHERE id = 'zzz'",
      ),
    ).toBeUndefined();
    expect(
      store
        .readAll(rowOf({ id: sqlText }), "SELECT id FROM t ORDER BY id")
        .map((row) => row.id),
    ).toEqual(["a", "d"]);
  });

  it("rewrites an SSH agent's home off the old remote directory", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE project (path TEXT);
      CREATE TABLE session (cwd TEXT);
      INSERT INTO project (path) VALUES
        ('/home/ada/.setsuna-remote/agents/one'),
        ('/home/ada/.setsuna/worktrees/task-1'),
        ('/data/repo');
      INSERT INTO session (cwd) VALUES
        ('/home/ada/.setsuna-remote/agents/one'),
        ('/Users/ada/.yuki-remote/agents/two');
    `);
    const sql = readFileSync(
      fileURLToPath(
        new URL("../src/migrations/0020-agent-home-paths.sql", import.meta.url),
      ),
      "utf8",
    );
    db.exec(sql);
    expect(
      db
        .prepare("SELECT path FROM project ORDER BY path")
        .all()
        .map((row) => row.path),
    ).toEqual([
      "/data/repo",
      "/home/ada/.yuki-remote/agents/one",
      "/home/ada/.yuki/worktrees/task-1",
    ]);
    expect(
      db
        .prepare("SELECT cwd FROM session ORDER BY cwd")
        .all()
        .map((row) => row.cwd),
    ).toEqual([
      "/Users/ada/.yuki-remote/agents/two",
      "/home/ada/.yuki-remote/agents/one",
    ]);
    db.close();
  });
});

it("keeps pre-0035 channels on their original group and preserves permissions, cursor and mirroring", () => {
  const db = openDatabase(":memory:");
  try {
    applyMigrations(db, shipped.slice(0, at("0035-channel-chats")));
    db.exec(
      `INSERT INTO channel (id,platform,name,conversation_id,allowed_senders,enabled,token,cursor,mirror,created_at,updated_at) VALUES ('old','telegram','Desk','group','["9"]',1,'mock','123',0,1,1)`,
    );
    applyMigrations(db, shipped);
    expect(
      db
        .prepare(
          "SELECT agent_id,conversation_id,allowed_senders,enabled,cursor,mirror FROM channel",
        )
        .get(),
    ).toEqual({
      agent_id: null,
      conversation_id: "group",
      allowed_senders: '["9"]',
      enabled: 1,
      cursor: "123",
      mirror: 0,
    });
    expect(db.prepare("SELECT * FROM channel_chat").all()).toEqual([]);
  } finally {
    db.close();
  }
});
