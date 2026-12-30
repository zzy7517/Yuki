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
import { applyMigrations, loadMigrations, openDatabase } from "./host-database";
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

it("0085 backfills all 22 blood-native tables, guards orphan FKs and corrupt JSON, preserves scalar settings, and is idempotent", () => {
  const db = openDatabase(":memory:");
  try {
    applyMigrations(db, shipped.slice(0, at("0085-blood-native-tables")));
    db.exec(`
      INSERT INTO machine (id, kind, name, created_at) VALUES ('m-primary', 'primary', 'Mac', 100);
      INSERT INTO machine (id, kind, name, created_at) VALUES ('m-ssh', 'ssh', 'Box', 100);
      INSERT INTO agent (id, name, runtime, created_at, updated_at) VALUES ('a1', 'Ada', 'claude', 100, 100);
      INSERT INTO project (id, machine_id, name, created_at, updated_at) VALUES ('p1', 'm-primary', 'Proj', 100, 100);
      INSERT INTO conversation (id, project_id, kind, name, created_at, updated_at) VALUES ('c1', 'p1', 'group', 'Chat', 100, 100);
      INSERT INTO session (id, agent_id, conversation_id, project_id, runtime, native_id, cwd, created_at, updated_at)
        VALUES ('s1', 'a1', 'c1', 'p1', 'claude', 'nat1', '/tmp', 100, 100);
      INSERT INTO paired_device (id, name, pub_key, created_at, last_seen_at)
        VALUES ('dev1', 'Phone', 'ed25519:abc', 100, 100),
               ('dev2', 'DevboxClient', 'ed25519:def', 100, 100),
               ('dev3', 'DualClient', 'ed25519:ghi', 100, 100);
      INSERT INTO ssh_host (id, machine_id, label, host, port, username, source, created_at, updated_at)
        VALUES ('h1', 'm-ssh', 'Devbox', '10.0.0.2', 22, 'dev', 'manual', 100, 100);
      INSERT INTO channel (id, platform, name, conversation_id, allowed_senders, enabled, token, mirror, created_at, updated_at)
        VALUES ('ch1', 'telegram', 'Ops', 'c1', '[]', 1, 'tok', 1, 100, 100);
      INSERT INTO agent_request (id, kind, status, text, depth, from_agent_id, to_agent_id, created_at, updated_at)
        VALUES ('req1', 'consult', 'queued', 'help', 0, 'a1', 'a1', 100, 100);
      INSERT INTO mcp_server (id, name, enabled, direct, transport, args, env, url, headers, agents, disabled_tools, auth_required, created_at, updated_at)
        VALUES ('mcp1', 'Linear', 1, 0, 'http', '[]', '{}', 'https://example.test/mcp', '{}', '[]', '[]', 0, 100, 100);
    `);

    const put = db.prepare(
      "INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)",
    );
    // Scalar settings that must remain untouched.
    put.run("host.writer_epoch", "4", 100);
    put.run("chat.defaultAgent", '"a1"', 100);
    put.run("leader.globalChat", '"c1"', 100);
    put.run("relay.config", '{"mode":"auto"}', 100);
    put.run("places.recent", '[{"path":"/tmp","usedAt":100}]', 100);
    put.run("subscription.magpie.m-primary", "true", 100);

    // Valid structured setting rows for every migrated domain.
    put.run(
      "execution.dispatch.dk1",
      JSON.stringify({
        dispatchKey: "dk1",
        runRef: {
          sessionId: "s1",
          sourceKind: "reply",
          sourceId: "m1",
          turnId: "t1",
        },
        configRef: {
          machineId: "m-primary",
          agentId: "a1",
          runtimeId: "claude",
          profileId: "prof-a",
          model: "sonnet",
          role: "worker",
          configVersion: 3,
        },
        phase: "delivered",
        hostEpoch: 4,
        turnGen: 2,
        runToken: "tok1",
        connGen: 1,
        nativeId: "nat1",
        committedRemoteSeq: null,
        committedEntrySeq: 0,
        ackJson: '{"ok":true}',
        deliveryAttempts: 2,
        updatedAt: 300,
      }),
      300,
    );
    put.run(
      "swarm.state.sw1",
      JSON.stringify({
        id: "sw1",
        taskId: "tk1",
        taskRunId: "tr1",
        title: "Refactor",
        projectCwd: "/p",
        taskCwd: "/t",
        paused: false,
        retired: false,
        doneSeq: null,
        nextSeq: 2,
        stopEpoch: 1,
        stopBoardTail: 1,
        members: [
          {
            name: "coord",
            role: "coordinator",
            conversationId: "c1",
            sessionId: "s1",
            agentId: "a1",
            cwd: "/t",
            killed: false,
            done: false,
            running: true,
            lastReadSeq: 1,
            wokeAt: 100,
            nudgedAt: 0,
            hasIntro: true,
            introThrough: 1,
          },
        ],
        posts: [
          {
            seq: 1,
            agent: "coord",
            text: "start",
            to: ["all"],
            kind: "post",
          },
        ],
      }),
      200,
    );
    put.run(
      "swarm.fence.sw1",
      JSON.stringify({
        swarmId: "sw1",
        taskId: "tk1",
        stopEpoch: 5,
        boardTail: 8,
        paused: true,
        retired: false,
        updatedAt: 260,
      }),
      260,
    );
    put.run("swarm.task.tk1", "sw1", 260);
    put.run(
      "paired_device.meta.dev1",
      JSON.stringify({
        scopes: ["read", "write"],
        transport: "bearer",
        tokenHash: "th-1",
        expiresAt: 999,
        inviteId: "inv1",
      }),
      200,
    );
    put.run(
      "paired_device.meta.dev2",
      JSON.stringify({
        scopes: ["*"],
        transport: "devbox",
        tokenHash: null,
        expiresAt: null,
        inviteId: null,
      }),
      200,
    );
    put.run(
      "paired_device.meta.dev3",
      JSON.stringify({
        scopes: ["*"],
        transport: "relay+devbox",
        tokenHash: null,
        expiresAt: null,
        inviteId: null,
      }),
      200,
    );
    put.run(
      "pairing.invite.inv1",
      JSON.stringify({
        inviteId: "inv1",
        inviteHash: "ih-1",
        label: "Phone",
        scopes: ["*"],
        maxUses: 1,
        usesLeft: 0,
        expiresAt: 999,
        revokedAt: null,
        redeemedAt: 200,
        redeemedDeviceId: "dev1",
        createdAt: 150,
      }),
      200,
    );
    put.run(
      "pairing.invite.inv-orphan-dev",
      JSON.stringify({
        inviteId: "inv-orphan-dev",
        inviteHash: "ih-2",
        label: "Orphan redeemed",
        scopes: ["read"],
        maxUses: 1,
        usesLeft: 0,
        expiresAt: 999,
        redeemedAt: 200,
        redeemedDeviceId: "missing-device",
        createdAt: 160,
      }),
      200,
    );
    put.run(
      "relay.live_state",
      JSON.stringify({
        connected: true,
        url: "wss://relay.test",
        relayEpoch: 3,
        relayHostId: "rh1",
        connectedDeviceIds: ["dev1"],
        updatedAt: 210,
      }),
      210,
    );
    put.run(
      "relay.pending_invite.rq1",
      JSON.stringify({
        reqId: "rq1",
        inviteHash: "ih-1",
        pairNonce: "pn-1",
        expiresAt: 999,
        maxUses: 2,
        scopes: ["read"],
        registered: true,
      }),
      200,
    );
    put.run(
      "relay.pending_revoke.dev1",
      JSON.stringify({
        reqId: "rv1",
        deviceId: "dev1",
        revokedAt: 220,
      }),
      220,
    );
    put.run(
      "devbox.autosetup.h1",
      JSON.stringify({
        hostId: "h1",
        machineId: "m-ssh",
        sshHostUpdatedAt: 100,
        relayUrl: "wss://relay.test",
        relayEpoch: 3,
        devboxDataDir: "/var/dbx",
        socketPath: "/var/dbx/host.sock",
        launchArgs: ["host", "--devbox"],
        macOwnerHostId: "mac1",
        preserveMacSshRuns: false,
        preservedMacRunIds: ["r1"],
        plannedAt: 200,
      }),
      200,
    );
    put.run(
      "devbox.ticket.tkh1",
      JSON.stringify({
        hostId: "h1",
        pairedHostId: "ph1",
        fallback: true,
        createdAt: 200,
      }),
      200,
    );
    put.run("ssh.gen.h1", "9", 200);
    put.run("ssh.log.h1", "100 ok", 210);
    put.run("ssh.remote.h1", '{"v":1}', 220);
    put.run("ssh.deploy.h1", '{"d":2}', 230);
    put.run("ssh.pending_dispatch.h1", '{"p":3}', 240);
    put.run("ssh.dispatch_state.h1", '{"s":4}', 250);
    put.run(
      "ssh.prompt",
      JSON.stringify({
        id: "pr1",
        hostId: "h1",
        kind: "password",
        detail: "enter pw",
        expiresAt: 999,
      }),
      200,
    );
    put.run(
      "managedCli.config.m-primary.claude",
      JSON.stringify({
        explicitCliPath: "/bin/claude",
        reuseLocalCli: true,
        autoInstall: false,
        pinnedVersion: "1.2.3",
        customAcpArgs: ["--stdio"],
        sourceOverride: { version: "1.2.3", url: "https://x", sha256: "aa" },
      }),
      200,
    );
    put.run("runtimeProfile.selected.m-primary.claude", "prof-a", 240);
    put.run(
      "managedCli.job.fk1",
      JSON.stringify({
        jobId: "job1",
        flightKey: "fk1",
        machineId: "m-primary",
        runtime: "claude",
        platform: "linux",
        arch: "x64",
        version: "1.2.3",
        binaryName: "claude",
        url: "https://x/c",
        expectedSha256: "aa",
        state: "running",
        phase: "download",
        waiters: ["w1"],
        startedAt: 100,
        updatedAt: 200,
      }),
      200,
    );
    put.run("managedCli.jobId.job1", "fk1", 200);
    put.run("managedCli.activeJob.m-primary.claude", "job1", 200);
    put.run(
      "runtimeProfile.probe.m-primary.claude.default",
      JSON.stringify({
        state: "ready",
        checkedAt: 200,
        accountHint: "ada",
      }),
      200,
    );
    put.run(
      "channel.outbound.ch1.deadbeef",
      JSON.stringify({
        channelId: "ch1",
        conversationId: "c1",
        replyMessageId: "rm1",
        deliveredAt: 200,
      }),
      200,
    );
    put.run("collab.inbound.hash1", "req1", 200);
    put.run(
      "mcp.oauth.pending.mcp1",
      JSON.stringify({
        pendingId: "pnd1",
        serverId: "mcp1",
        state: "st1",
        verifier: "v1",
        challenge: "c1",
        resource: "https://example.test/mcp",
        tokenEndpoint: "https://example.test/token",
        redirectUri: "http://127.0.0.1/cb",
        clientId: "yuki",
        createdAt: 100,
        expiresAt: 999,
      }),
      200,
    );
    put.run(
      "session.goal.s1",
      JSON.stringify({
        objective: "Ship 0085",
        status: "active",
        tokenBudget: 8000,
      }),
      200,
    );
    put.run(
      "subscription.cache.m-primary",
      JSON.stringify({
        magpieDetected: true,
        magpieUnread: true,
        readings: [{ provider: "claude" }],
        magpieAccounts: [{ provider: "codex" }],
      }),
      200,
    );
    put.run(
      "places.clones",
      JSON.stringify([
        {
          id: "cl1",
          machineId: "m-primary",
          repo: "org/repo",
          target: { path: "/tmp/r", display: "~/r" },
          status: "running",
          startedAt: 100,
        },
        "not-an-object",
      ]),
      200,
    );
    put.run(
      "places.clone_pids",
      JSON.stringify([{ cloneId: "cl1", pid: 9876, targetPath: "/tmp/r" }]),
      200,
    );

    // Orphan FK rows and corrupt / wrong-shape JSON rows must never abort migration 0085.
    put.run(
      "paired_device.meta.ghost",
      '{"scopes":["*"],"transport":"relay"}',
      200,
    );
    put.run("devbox.autosetup.ghost", '{"hostId":"ghost"}', 200);
    put.run("ssh.gen.ghost", "3", 200);
    put.run(
      "channel.outbound.ghost.abc",
      '{"channelId":"ghost","replyMessageId":"r1"}',
      200,
    );
    put.run("collab.inbound.ghost", "missing-req", 200);
    put.run(
      "mcp.oauth.pending.ghost",
      '{"pendingId":"p-ghost","serverId":"ghost","state":"s"}',
      200,
    );
    put.run("session.goal.ghost", '{"objective":"orphan"}', 200);
    put.run("swarm.state.corrupt", "{bad json", 200);
    put.run("swarm.fence.corrupt", "{bad json", 200);
    put.run("execution.dispatch.corrupt", "{bad json", 200);
    put.run("execution.dispatch.scalar", "123", 200);
    put.run("subscription.cache.scalar", "123", 200);

    expect(applyMigrations(db, shipped)).toEqual(["0085-blood-native-tables"]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });

    // Verify all 22 tables exist and hold exact backfilled rows.
    const expectedTables = [
      "execution_dispatch",
      "swarm",
      "swarm_member",
      "swarm_post",
      "paired_device_meta",
      "pairing_invite",
      "relay_live_state",
      "relay_pending_invite",
      "relay_pending_revoke",
      "devbox_autosetup",
      "devbox_ticket",
      "ssh_host_runtime",
      "ssh_credential_prompt",
      "managed_cli_config",
      "managed_cli_job",
      "runtime_profile_probe",
      "channel_outbound_dedup",
      "collab_inbound_dedup",
      "mcp_oauth_pending",
      "session_goal",
      "subscription_machine_cache",
      "places_clone",
    ];
    for (const table of expectedTables) {
      const exists = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table);
      expect(exists).toEqual({ name: table });
    }

    expect(
      db
        .prepare(
          "SELECT dispatch_key, phase, profile_id FROM execution_dispatch",
        )
        .all(),
    ).toEqual([
      { dispatch_key: "dk1", phase: "delivered", profile_id: "prof-a" },
    ]);
    expect(
      db
        .prepare(
          "SELECT id, stop_epoch, stop_board_tail, paused, is_current_for_task FROM swarm",
        )
        .all(),
    ).toEqual([
      {
        id: "sw1",
        stop_epoch: 5,
        stop_board_tail: 8,
        paused: 1,
        is_current_for_task: 1,
      },
    ]);
    expect(
      db
        .prepare("SELECT swarm_id, name, role, ordinal FROM swarm_member")
        .all(),
    ).toEqual([
      { swarm_id: "sw1", name: "coord", role: "coordinator", ordinal: 0 },
    ]);
    expect(
      db.prepare("SELECT swarm_id, seq, to_json FROM swarm_post").all(),
    ).toEqual([{ swarm_id: "sw1", seq: 1, to_json: '["all"]' }]);
    expect(
      db
        .prepare(
          "SELECT device_id, transport, token_hash FROM paired_device_meta ORDER BY device_id",
        )
        .all(),
    ).toEqual([
      { device_id: "dev1", transport: "bearer", token_hash: "th-1" },
      { device_id: "dev2", transport: "devbox", token_hash: null },
      { device_id: "dev3", transport: "relay+devbox", token_hash: null },
    ]);
    expect(
      db
        .prepare(
          "SELECT invite_id, redeemed_device_id FROM pairing_invite ORDER BY invite_id",
        )
        .all(),
    ).toEqual([
      { invite_id: "inv-orphan-dev", redeemed_device_id: null },
      { invite_id: "inv1", redeemed_device_id: "dev1" },
    ]);
    expect(
      db
        .prepare("SELECT id, connected, relay_epoch FROM relay_live_state")
        .all(),
    ).toEqual([{ id: 1, connected: 1, relay_epoch: 3 }]);
    expect(
      db.prepare("SELECT req_id, registered FROM relay_pending_invite").all(),
    ).toEqual([{ req_id: "rq1", registered: 1 }]);
    expect(
      db.prepare("SELECT device_id, req_id FROM relay_pending_revoke").all(),
    ).toEqual([{ device_id: "dev1", req_id: "rv1" }]);
    expect(
      db
        .prepare("SELECT host_id, preserve_mac_ssh_runs FROM devbox_autosetup")
        .all(),
    ).toEqual([{ host_id: "h1", preserve_mac_ssh_runs: 0 }]);
    expect(
      db.prepare("SELECT token_hash, fallback FROM devbox_ticket").all(),
    ).toEqual([{ token_hash: "tkh1", fallback: 1 }]);
    expect(
      db
        .prepare(
          "SELECT host_id, conn_gen, log_text, remote_meta_json, deploy_meta_json, pending_dispatch_json, dispatch_state_json FROM ssh_host_runtime",
        )
        .all(),
    ).toEqual([
      {
        host_id: "h1",
        conn_gen: 9,
        log_text: "100 ok",
        remote_meta_json: '{"v":1}',
        deploy_meta_json: '{"d":2}',
        pending_dispatch_json: '{"p":3}',
        dispatch_state_json: '{"s":4}',
      },
    ]);
    expect(
      db.prepare("SELECT id, host_id, kind FROM ssh_credential_prompt").all(),
    ).toEqual([{ id: "pr1", host_id: "h1", kind: "password" }]);
    expect(
      db
        .prepare(
          "SELECT machine_id, runtime, auto_install, selected_profile_id FROM managed_cli_config",
        )
        .all(),
    ).toEqual([
      {
        machine_id: "m-primary",
        runtime: "claude",
        auto_install: 0,
        selected_profile_id: "prof-a",
      },
    ]);
    expect(
      db
        .prepare("SELECT flight_key, job_id, waiters_json FROM managed_cli_job")
        .all(),
    ).toEqual([{ flight_key: "fk1", job_id: "job1", waiters_json: '["w1"]' }]);
    expect(
      db
        .prepare(
          "SELECT machine_id, runtime, profile_key, state FROM runtime_profile_probe",
        )
        .all(),
    ).toEqual([
      {
        machine_id: "m-primary",
        runtime: "claude",
        profile_key: "default",
        state: "ready",
      },
    ]);
    expect(
      db
        .prepare(
          "SELECT channel_id, reply_message_id FROM channel_outbound_dedup",
        )
        .all(),
    ).toEqual([{ channel_id: "ch1", reply_message_id: "rm1" }]);
    expect(
      db
        .prepare("SELECT dedup_hash, request_id FROM collab_inbound_dedup")
        .all(),
    ).toEqual([{ dedup_hash: "hash1", request_id: "req1" }]);
    expect(
      db.prepare("SELECT server_id, pending_id FROM mcp_oauth_pending").all(),
    ).toEqual([{ server_id: "mcp1", pending_id: "pnd1" }]);
    expect(
      db
        .prepare("SELECT session_id, objective, token_budget FROM session_goal")
        .all(),
    ).toEqual([
      { session_id: "s1", objective: "Ship 0085", token_budget: 8000 },
    ]);
    expect(
      db
        .prepare(
          "SELECT machine_id, magpie_detected, magpie_unread FROM subscription_machine_cache",
        )
        .all(),
    ).toEqual([
      { machine_id: "m-primary", magpie_detected: 1, magpie_unread: 1 },
    ]);
    expect(
      db.prepare("SELECT id, pid, target_display FROM places_clone").all(),
    ).toEqual([{ id: "cl1", pid: 9876, target_display: "~/r" }]);

    // Scalar settings survived untouched; all migrated prefixes were removed.
    expect(
      db.prepare("SELECT key, value FROM setting ORDER BY key").all(),
    ).toEqual([
      { key: "chat.defaultAgent", value: '"a1"' },
      { key: "host.writer_epoch", value: "4" },
      { key: "leader.globalChat", value: '"c1"' },
      { key: "places.recent", value: '[{"path":"/tmp","usedAt":100}]' },
      { key: "relay.config", value: '{"mode":"auto"}' },
      { key: "subscription.magpie.m-primary", value: "true" },
    ]);

    // Re-running migration 0085 SQL directly is idempotent and preserves rows.
    const mig0085 = expectPresent(shipped[at("0085-blood-native-tables")]);
    db.exec(mig0085.sql);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("SELECT id, pid FROM places_clone").all()).toEqual([
      { id: "cl1", pid: 9876 },
    ]);
  } finally {
    db.close();
  }
});

it("0085 defaults missing or null relay.live_state relayEpoch to 1 without NOT NULL failure", () => {
  for (const payload of [
    JSON.stringify({ connected: false, url: "wss://relay.test" }),
    JSON.stringify({
      connected: true,
      url: "wss://relay.test",
      relayEpoch: null,
    }),
    JSON.stringify({
      connected: true,
      url: "wss://relay.test",
      relayEpoch: 0,
    }),
  ]) {
    const db = openDatabase(":memory:");
    try {
      applyMigrations(db, shipped.slice(0, at("0085-blood-native-tables")));
      db.prepare(
        "INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)",
      ).run("relay.live_state", payload, 123);
      expect(applyMigrations(db, shipped)).toEqual([
        "0085-blood-native-tables",
      ]);
      expect(
        db.prepare("SELECT id, relay_epoch FROM relay_live_state").all(),
      ).toEqual([{ id: 1, relay_epoch: 1 }]);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      db.close();
    }
  }
});
