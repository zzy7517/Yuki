import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { expectPresent } from "../../../test/expect-present";
import {
  applyMigrations,
  type DB,
  hostDatabase,
  loadMigrations,
  openDatabase,
} from "./host-database";

const shipped = loadMigrations(join(import.meta.dirname, "../src/migrations"));
const old = shipped.filter(({ id }) => id < "0084");
const next = expectPresent(
  shipped.find(({ id }) => id === "0084-swarm-delivery"),
);

function readSession(db: DB, id: string) {
  const row: unknown = db
    .prepare(
      "SELECT agent_id, last_seq, remote_seq, usage_seq, charged_usage FROM session WHERE id = ?",
    )
    .get(id);
  if (
    typeof row !== "object" ||
    row === null ||
    !("agent_id" in row) ||
    typeof row.agent_id !== "string" ||
    !("last_seq" in row) ||
    typeof row.last_seq !== "number"
  ) {
    return undefined;
  }
  const remoteSeq =
    "remote_seq" in row && typeof row.remote_seq === "number"
      ? row.remote_seq
      : null;
  const usageSeq =
    "usage_seq" in row && typeof row.usage_seq === "number"
      ? row.usage_seq
      : null;
  const chargedRaw =
    "charged_usage" in row && typeof row.charged_usage === "string"
      ? row.charged_usage
      : null;
  const chargedUsage: unknown =
    chargedRaw === null ? null : JSON.parse(chargedRaw);
  return {
    agentId: row.agent_id,
    lastSeq: row.last_seq,
    remoteSeq,
    usageSeq,
    chargedUsage,
  };
}

// Exercise the same SQLite commit path as a host consuming the next daemon events.
function append(db: DB, turn: number): void {
  const record = expectPresent(readSession(db, "chat"));
  const seq = turn * 2;
  const entrySeq = record.lastSeq + 1;
  const message = JSON.stringify({
    id: `reply-${String(turn)}`,
    role: "assistant",
    content: [{ type: "text", text: `reply ${String(turn)}` }],
    timestamp: seq,
    status: "complete",
  });
  db.exec("BEGIN");
  try {
    db.prepare(
      "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run("chat", entrySeq, `entry-${String(turn)}`, message, seq);
    db.prepare(
      `INSERT INTO usage (at, session_id, agent_id, conversation_id, task_id, task_run_id,
        provider, model, input, output, cache_read, cache_write, cache_write_1h, reasoning, total, cache_reported,
        cost, price_known, provider_cost, status, error, native_root, thread_id, parent_thread_id, turn_id, request_key, usage_source)
       VALUES (100, 'chat', ?, NULL, NULL, NULL, 'claude', 'model', 10, 1, 0, 0, 0, NULL, 11, 0, 0, 0, 0, 'ok', NULL, 'native', 'native', NULL, NULL, ?, 'delta')`,
    ).run(record.agentId, `req-${String(turn)}`);
    db.prepare(
      "UPDATE session SET last_seq = ?, remote_seq = ?, usage_seq = ?, charged_usage = ?, updated_at = 100 WHERE id = ?",
    ).run(
      entrySeq,
      seq,
      seq,
      JSON.stringify({ root: { input: 10 * turn, output: turn } }),
      "chat",
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function verify(db: DB, turns: number, ledger: typeof shipped): void {
  expect(db.prepare("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(
    db.prepare("SELECT id, checksum FROM schema_migration ORDER BY id").all(),
  ).toEqual(
    ledger.map(({ id, sql }) => ({
      id,
      checksum: createHash("sha256").update(sql).digest("hex"),
    })),
  );
  expect(readSession(db, "chat")).toMatchObject({
    lastSeq: turns,
    remoteSeq: turns * 2,
    usageSeq: turns * 2,
    chargedUsage: { root: { input: 10 * turns, output: turns } },
  });
  expect(
    db
      .prepare(
        "SELECT seq, json_extract(message, '$.content[0].text') AS text FROM session_entry ORDER BY seq",
      )
      .all(),
  ).toEqual(
    Array.from({ length: turns }, (_, i) => ({
      seq: i + 1,
      text: `reply ${i + 1}`,
    })),
  );
  expect(
    db.prepare("SELECT input, output FROM usage ORDER BY id").all(),
  ).toEqual(Array.from({ length: turns }, () => ({ input: 10, output: 1 })));
}

function previousDatabase() {
  const database = hostDatabase("n7-migration-");
  onTestFinished(database.cleanup);
  const reopen = (work: (db: DB) => void): void => {
    const db = openDatabase(join(database.dir, "yuki.sqlite"));
    try {
      work(db);
    } finally {
      db.close();
    }
  };
  reopen((db) => {
    applyMigrations(db, old);
    db.exec(`
      INSERT INTO agent(id,name,runtime,created_at,updated_at)
        VALUES('a','Agent','claude',1,1);
      INSERT INTO session(id,agent_id,runtime,native_id,cwd,created_at,updated_at)
        VALUES('chat','a','claude','native','.',1,1);
    `);
    append(db, 1);
  });
  return reopen;
}

it("upgrades the 0083 file and preserves both commits across a second startup", () => {
  const reopen = previousDatabase();
  reopen((db) => {
    verify(db, 1, old);
    expect(applyMigrations(db, shipped)).toContain(next.id);
    verify(db, 1, shipped);
    append(db, 2);
  });
  reopen((db) => {
    expect(applyMigrations(db, shipped)).toEqual([]);
    verify(db, 2, shipped);
  });
});

it("rejects checksum drift and rolls back a broken rebuild before retrying on disk", () => {
  const reopen = previousDatabase();
  reopen((db) => {
    const changed = shipped.map((migration) =>
      migration.id === "0025-mcp-catalog"
        ? { ...migration, sql: `${migration.sql}\n-- drift` }
        : migration,
    );
    expect(() => applyMigrations(db, changed)).toThrow(
      /0025-mcp-catalog changed after it was applied/u,
    );
    verify(db, 1, old);
    const broken = {
      id: next.id,
      sql: `-- rebuild: foreign keys off
        ${next.sql}
        UPDATE session SET agent_id = 'missing', remote_seq = 999;`,
    };
    expect(() => applyMigrations(db, [...old, broken])).toThrow(
      /0084-swarm-delivery: the rebuild left .*session#.* -> agent/u,
    );
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({
      foreign_keys: 1,
    });
  });
  reopen((db) => {
    verify(db, 1, old);
    expect(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name='swarm_delivery'")
        .get(),
    ).toBeUndefined();
    expect(applyMigrations(db, shipped)).toContain(next.id);
    verify(db, 1, shipped);
  });
});
