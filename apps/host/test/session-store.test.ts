import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Fold } from "../src/sessions/fold";
import { SessionStore } from "../src/sessions/store";
import { Store } from "../src/store";
import { PriceCatalog } from "../src/usage/pricing";

it("paginates a pre-cursor transcript across upgrade and the first daemon checkpoint", () => {
  const db = openDatabase(":memory:");
  try {
    const migrations = loadMigrations(
      fileURLToPath(new URL("../src/migrations", import.meta.url)),
    );
    applyMigrations(db, migrations.slice(0, 1));
    db.exec(`
      INSERT INTO agent(id,name,runtime,created_at,updated_at) VALUES('agent','Agent','codex',1,1);
      INSERT INTO session(id,agent_id,runtime,native_id,cwd,created_at,updated_at,last_seq)
        VALUES('chat','agent','codex','native','.',1,1,202);
    `);
    const old = db.prepare(
      "INSERT INTO session_entry(session_id,seq,entry_id,message,created_at) VALUES ('chat',?,?,?,?)",
    );
    for (let seq = 1; seq <= 202; seq++) {
      old.run(
        seq,
        "old-" + seq,
        JSON.stringify({
          role: "user",
          content: "prior " + seq,
          timestamp: seq,
        }),
        seq,
      );
    }
    applyMigrations(db, migrations);
    const open = () =>
      new SessionStore(new Store(db), () => 203, new PriceCatalog(), undefined);
    const before = open();
    const record = before.get("chat")!;
    expect(record).toMatchObject({
      nativeId: "native",
      remoteSeq: null,
      lastSeq: 202,
    });
    const fold = new Fold("codex", "model", { input: 7, output: 11 });
    before.append(record, [fold.user("new", 203)], fold, 64, [], null);
    const after = open();
    const saved = after.get("chat")!;
    expect(saved).toMatchObject({
      lastSeq: 203,
      remoteSeq: 64,
      chargedUsage: { root: { input: 7, output: 11 } },
    });
    const latest = after.transcript(saved);
    expect(latest.messagesBefore).toBe(3);
    const middle = after.history(saved, latest.messages[0]!.seq, 2);
    expect(middle.hasMore).toBe(true);
    const earliest = after.history(saved, middle.rows[0]!.seq, 2);
    expect(earliest.hasMore).toBeUndefined();
    const all = [...earliest.rows, ...middle.rows, ...latest.messages];
    expect(all.slice(0, -1).map((row) => row.entryId)).toEqual(
      Array.from({ length: 202 }, (_, i) => "old-" + (i + 1)),
    );
    expect(all.at(-1)).toMatchObject({ seq: 203, message: { content: "new" } });
    expect(after.turnRows(saved.id, 202)).toEqual([all.at(-1)!.message]);
  } finally {
    db.close();
  }
});
