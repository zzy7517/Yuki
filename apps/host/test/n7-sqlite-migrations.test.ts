import { Store } from "@yuki/host-core/store";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { expectPresent } from "../../../test/expect-present";
import {
  applyMigrations,
  type DB,
  loadMigrations,
  openDatabase,
} from "../src/db";
import { Fold } from "../src/sessions/fold";
import { SessionStore } from "../src/sessions/store";
import { PriceCatalog } from "../src/usage/pricing";
import { hostDatabase } from "./host-database";

const shipped = loadMigrations(join(import.meta.dirname, "../src/migrations"));
const old = shipped.filter(({ id }) => id < "0084");
const next = expectPresent(
  shipped.find(({ id }) => id === "0084-swarm-delivery"),
);

function sessions(db: DB): SessionStore {
  return new SessionStore(
    new Store(db),
    () => 100,
    new PriceCatalog(),
    undefined,
  );
}

// Exercise the same commit path as a host consuming the next daemon events.
function append(db: DB, turn: number): void {
  const store = sessions(db);
  const record = expectPresent(store.get("chat"));
  const fold = new Fold("claude", "model", record.chargedUsage ?? undefined);
  const seq = turn * 2;
  const event = { sessionId: "native", agentPath: [], receivedAt: seq };
  fold.see({
    ...event,
    kind: "text_delta",
    seq: seq - 1,
    text: `reply ${turn}`,
    messageId: `reply-${turn}`,
  });
  fold.see({
    ...event,
    kind: "usage",
    seq,
    usage: { tokens: { input: 10 * turn, output: turn } },
  });
  fold.end({ status: "completed" });
  store.append(record, fold.take(), fold, seq, fold.takeRequests(), null);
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
  expect(sessions(db).get("chat")).toMatchObject({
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
