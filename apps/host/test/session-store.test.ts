import { expectPresent } from "../../../test/expect-present";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Conversations } from "../src/conversations/store";
import { Fold } from "../src/sessions/fold";
import { SessionStore } from "../src/sessions/store";
import { Store } from "@yuki/host-core/store";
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
        `old-${seq}`,
        JSON.stringify({
          role: "user",
          content: `prior ${seq}`,
          timestamp: seq,
        }),
        seq,
      );
    }
    applyMigrations(db, migrations);
    const open = () =>
      new SessionStore(new Store(db), () => 203, new PriceCatalog(), undefined);
    const before = open();
    const record = expectPresent(before.get("chat"));
    expect(record).toMatchObject({
      nativeId: "native",
      remoteSeq: null,
      lastSeq: 202,
    });
    const fold = new Fold("codex", "model", { input: 7, output: 11 });
    before.append(record, [fold.user("new", 203)], fold, 64, [], null);
    const after = open();
    const saved = expectPresent(after.get("chat"));
    expect(saved).toMatchObject({
      lastSeq: 203,
      remoteSeq: 64,
      chargedUsage: { root: { input: 7, output: 11 } },
    });
    const latest = after.transcript(saved);
    expect(latest.messagesBefore).toBe(3);
    const middle = after.history(
      saved,
      expectPresent(latest.messages[0]).seq,
      2,
    );
    expect(middle.hasMore).toBe(true);
    const earliest = after.history(saved, expectPresent(middle.rows[0]).seq, 2);
    expect(earliest.hasMore).toBeUndefined();
    const all = [...earliest.rows, ...middle.rows, ...latest.messages];
    expect(all.slice(0, -1).map((row) => row.entryId)).toEqual(
      Array.from({ length: 202 }, (_, i) => `old-${i + 1}`),
    );
    expect(all.at(-1)).toMatchObject({ seq: 203, message: { content: "new" } });
    expect(after.turnRows(saved.id, 202)).toEqual([
      expectPresent(all.at(-1)).message,
    ]);
  } finally {
    db.close();
  }
});

it("keeps a participant's mark on attachment, resets on replacement and restores per-instance progress", () => {
  const db = openDatabase(":memory:");
  try {
    applyMigrations(
      db,
      loadMigrations(
        fileURLToPath(new URL("../src/migrations", import.meta.url)),
      ),
    );
    db.exec(`
      INSERT INTO project(id,project_mode,name,created_at,updated_at) VALUES ('p','git','project',1,1);
      INSERT INTO agent(id,name,runtime,created_at,updated_at) VALUES ('a','Agent','codex',1,1);
      INSERT INTO conversation(id,project_id,kind,name,created_at,updated_at)
        VALUES ('chat','p','group','Chat',1,1), ('topic','p','group','Topic',1,1);
      INSERT INTO session(id,agent_id,conversation_id,project_id,purpose,runtime,cwd,created_at,updated_at)
        VALUES ('own','a','chat',NULL,'chat','codex','.',1,1),
               ('first','a',NULL,'p','chat','codex','one',1,1),
               ('next','a',NULL,'p','chat','codex','two',1,1);
    `);
    const store = new Store(db);
    const chats = new Conversations(store);
    const sessions = new SessionStore(
      store,
      () => 2,
      new PriceCatalog(),
      undefined,
    );
    chats.touch("chat", "a");
    chats.setSeen("chat", "a", 8);
    chats.attachSession("chat", "a", "own");
    expect(chats.participant("chat", "a")).toMatchObject({
      sessionId: "own",
      lastSeq: 8,
    });
    const previous = expectPresent(sessions.get("own"));
    const replacement = sessions.replace(previous);
    chats.setSeen("chat", "a", 2);
    sessions.retireMember(previous);
    expect(chats.participant("chat", "a")).toMatchObject({
      sessionId: replacement.id,
      lastSeq: 2,
    });

    const first = expectPresent(sessions.get("first"));
    const next = expectPresent(sessions.get("next"));
    chats.touch("topic", "a");
    chats.attachSession("topic", "a", first.id);
    chats.setSeen("topic", "a", 11);
    sessions.markTold(next.id, "topic", 3);
    const turn = {
      cwd: next.cwd,
      marks: () => [
        { ...expectPresent(chats.participant("topic", "a")), from: 5 },
      ],
    };
    const carried = sessions.activateInstance(next, false, first, turn);
    expect(carried.get("topic")).toEqual({ from: 5, upTo: 11 });
    expect(chats.participant("topic", "a")).toMatchObject({
      sessionId: next.id,
      lastSeq: 5,
    });
    sessions.activateInstance(first, false, next, { ...turn, cwd: first.cwd });
    expect(chats.participant("topic", "a")).toMatchObject({
      sessionId: first.id,
      lastSeq: 11,
    });
    expect(chats.participant("chat", "a")?.lastSeq).toBe(2);
  } finally {
    db.close();
  }
});
