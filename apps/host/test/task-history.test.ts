import { expectPresent } from "../../../test/expect-present";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store, sqlText } from "@yuki/host-core/store";
import { TaskStore } from "../src/tasks/store";
import { World, registryOf, runtimeOf } from "./world";

const migrations = loadMigrations(
  fileURLToPath(new URL("../src/migrations/", import.meta.url)),
);

/** Build the schema the previous host actually wrote, before starting the new one. */
function oldStore(dir: string, version: number) {
  const db = openDatabase(join(dir, "yuki.sqlite"));
  applyMigrations(
    db,
    migrations.filter((m) => Number(m.id.slice(0, 4)) <= version),
  );
  const store = new Store(db);
  db.exec(`
    INSERT INTO machine(id,kind,name,created_at) VALUES('local','primary','Local',1);
    INSERT INTO agent(id,name,runtime,machine_id,created_at,updated_at) VALUES('ada','Ada','claude','local',1,1);
  `);
  // Written as the version this builds had them: a project was a directory then, and a task's
  // workspace was keyed by its project.
  store.run(
    "INSERT INTO project(id,machine_id,path,name,created_at,updated_at) VALUES('p','local',?,'Project',1,1)",
    dir,
  );
  db.exec(`
    INSERT INTO task(id,title,description,assignee_agent,status,project_id,created_at,updated_at)
      VALUES('t','Read files','Read the brief.','ada','in_review','p',2,9);
    INSERT INTO task_workspace(task_id,project_id,position) VALUES('t','p',0);
  `);
  return store;
}

function attachment(store: Store, dir: string, id: string, contents: string) {
  const folder = join(dir, "attachments", "task-t");
  mkdirSync(folder, { recursive: true });
  const file = {
    id,
    name: `${id}.txt`,
    contentType: "text/plain",
    size: Buffer.byteLength(contents),
  };
  writeFileSync(join(folder, `${id}-${file.name}`), contents);
  store.run(
    `INSERT INTO attachment(id,task_id,name,content_type,size,sha256,sent,created_at)
    VALUES(?,'t',?,?,?,?,1,2)`,
    id,
    file.name,
    file.contentType,
    file.size,
    createHash("sha256").update(contents).digest("hex"),
  );
  return file;
}

it("upgrades a pre-chat database once, preserving files, comments and continued turns without running anything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-history-"));
  const turn = vi.fn();
  const store = oldStore(dir, 27);
  const brief = attachment(store, dir, "brief", "first file");
  const extra = attachment(store, dir, "extra", "second file");
  store.run(
    "UPDATE task SET description_attachments = ? WHERE id = 't'",
    JSON.stringify([brief]),
  );
  const data = {
    clientId: "retry",
    delivery: "queue",
    attachments: [extra],
    mentions: ["other"],
  };
  store.run(
    "INSERT INTO task_activity(id,task_id,kind,actor,body,data,created_at) VALUES('q','t','comment','user','One more file.',?,5)",
    JSON.stringify(data),
  );
  store.db.exec(`
    INSERT INTO session(id,task_id,purpose,agent_id,runtime,cwd,created_at,updated_at,last_seq)
      VALUES('s','t','task','ada','claude','.',3,8,4);
    INSERT INTO task_run(id,task_id,session_id,status,created_at,finished_at,continues_run_id)
      VALUES('r1','t','s','completed',3,4,NULL),('r2','t','s','completed',6,8,'r1');
    INSERT INTO session_entry(session_id,seq,entry_id,message,created_at) VALUES
      ('s',1,'e1','{"role":"user","content":"private briefing"}',3),
      ('s',2,'e2','{"role":"assistant","content":[{"type":"text","text":"First answer."}]}',4),
      ('s',3,'e3','{"role":"user","content":"private follow-up"}',6),
      ('s',4,'e4','{"role":"assistant","content":[{"type":"text","text":"Second answer."}]}',7);
    INSERT INTO task_activity(id,task_id,kind,actor,actor_agent,body,created_at)
      VALUES('report','t','comment','agent','ada','Summary.',8);
  `);
  store.db.close();
  let world: World | undefined;
  try {
    let first;
    for (let boot = 0; boot < 2; boot++) {
      world = await World.start({
        dataDir: dir,
        runtimes: registryOf(runtimeOf("claude", turn)),
      });
      const db = world.host.store;
      const chat = expectPresent(
        expectPresent(world.host.product.tasks.board.detail("t"))
          .executionConversationId,
      );
      await world.follow(`conversations.${chat}`);
      expect(
        db.get(
          "SELECT conversation_id,task_id,purpose FROM session WHERE id='s'",
        ),
      ).toEqual({ conversation_id: chat, task_id: null, purpose: "chat" });
      const history = world.timeline(chat);
      expect(history.map((m) => m.text)).toEqual([
        "Read the brief.",
        "First answer.",
        "One more file.",
        "Second answer.",
        "Summary.",
      ]);
      expect(expectPresent(history[0]).data.attachments).toEqual([brief]);
      expect(history[2]).toMatchObject({ id: "retry", mentions: [], data });
      expect(world.members(chat)).toMatchObject([
        { agentId: "ada", sessionId: "s" },
      ]);
      expect(new TaskStore(db).activity("t")).toMatchObject([
        { id: "q", body: "One more file.", data },
        { id: "report", body: "Summary." },
      ]);
      expect(
        db.value(
          "SELECT count(*) FROM task_activity WHERE kind='comment' AND body IS NULL AND data='{}' AND message_id IS NOT NULL",
        ),
      ).toBe(2);
      for (const [id, contents] of [
        ["brief", "first file"],
        ["extra", "second file"],
      ]) {
        const result = await fetch(`${world.host.url}/attachments/${id}`);
        expect(result.status).toBe(200);
        expect(await result.text()).toBe(contents);
      }
      const retry = await world.send({
        conversationId: chat,
        text: "One more file.",
        clientId: "retry",
        attachments: [extra.id],
      });
      expect(retry.message.id).toBe("retry");
      expect(db.value("SELECT count(*) FROM task_run")).toBe(2);
      expect(
        db.value("SELECT count(*) FROM conversation WHERE task_id='t'"),
      ).toBe(1);
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
      if (first) {
        expect(history).toEqual(first);
      }
      first = history;
      await world.halt();
      world = undefined;
    }
    expect(turn).not.toHaveBeenCalled();
  } finally {
    await world?.halt();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([28, 29])(
  "links mirrored v%i comments in order and leaves ambiguous matches intact",
  (version) => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-mirrors-"));
    const store = oldStore(dir, version);
    try {
      store.db.exec(`
      INSERT INTO conversation(id,project_id,task_id,kind,name,created_at,updated_at,last_seq)
        VALUES('chat','p','t','group','Read files',2,8,6);
      INSERT INTO task_activity(id,task_id,kind,actor,body,data,created_at) VALUES
        ('a','t','comment','user','Again','{"delivery":"queue"}',3),
        ('b','t','comment','user','Again','{"mentions":["old"]}',3),
        ('c','t','comment','user','Maybe','{}',4),
        ('d','t','comment','user','File','{"attachments":[{"id":"original"}]}',5);
      INSERT INTO message(id,conversation_id,seq,kind,author,text,data,created_at,updated_at) VALUES
        ('request','chat',1,'message','user','Again','{"attachments":[]}',3,3),
        ('m1','chat',2,'message','user','Again','{"attachments":[],"joined":[],"blocks":[[0,1]]}',3,3),
        ('m2','chat',3,'message','user','Again','{"attachments":[]}',3,3),
        ('m3','chat',4,'message','user','Maybe','{"attachments":[]}',4,4),
        ('m4','chat',5,'message','user','Maybe','{"attachments":[]}',4,4),
        ('m5','chat',6,'message','user','File','{"attachments":[{"id":"other"}]}',5,5);
    `);
      applyMigrations(store.db, migrations);
      expect(
        store.all(
          "SELECT message_id,body,data FROM task_activity ORDER BY rowid",
        ),
      ).toEqual([
        { message_id: "m1", body: null, data: "{}" },
        { message_id: "m2", body: null, data: "{}" },
        { message_id: null, body: "Maybe", data: "{}" },
        {
          message_id: null,
          body: "File",
          data: '{"attachments":[{"id":"original"}]}',
        },
      ]);
      const messageData = store.readValue(
        sqlText,
        "SELECT data FROM message WHERE id='m1'",
      );
      expect(JSON.parse(expectPresent(messageData))).toEqual({
        attachments: [],
        joined: [],
        blocks: [[0, 1]],
        delivery: "queue",
      });
      expect(new TaskStore(store).activity("t")).toMatchObject([
        { body: "Again", data: { delivery: "queue" } },
        { body: "Again", data: { mentions: ["old"] } },
        { body: "Maybe" },
        { body: "File", data: { attachments: [{ id: "original" }] } },
      ]);
      expect(applyMigrations(store.db, migrations)).toEqual([]);
      expect(store.value("SELECT count(*) FROM message")).toBe(6);
    } finally {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("moves v30 task sessions and usage to the execution chat without changing the origin chat or run", () => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-session-owner-"));
  const store = oldStore(dir, 30);
  try {
    store.db.exec(`
      INSERT INTO conversation(id,project_id,task_id,kind,name,created_at,updated_at)
        VALUES ('origin','p',NULL,'group','Origin',1,1), ('execution','p','t','group','Execution',1,1);
      UPDATE task SET origin_conversation_id='origin' WHERE id='t';
      INSERT INTO session(id,agent_id,conversation_id,task_id,purpose,runtime,cwd,created_at,updated_at)
        VALUES ('chat','ada','origin',NULL,'chat','claude','.',1,1),
               ('work','ada',NULL,'t','task','claude','.',2,3);
      INSERT INTO participant(conversation_id,agent_id,session_id,invited_at)
        VALUES ('origin','ada','chat',1), ('execution','ada','work',2);
      INSERT INTO task_run(id,task_id,session_id,status,created_at) VALUES ('run','t','work','completed',2);
      INSERT INTO usage(at,session_id,agent_id,task_id,task_run_id,provider,model,status,total)
        VALUES (3,'work','ada','t','run','claude','test','ok',42);
    `);
    applyMigrations(store.db, migrations);
    // After 0059-unified-free-chats, the origin chat's session is re-attached back to `origin`
    // while the task session stays moved to the execution chat.
    expect(
      store.all(
        "SELECT id,conversation_id,project_id,task_id,purpose FROM session ORDER BY id",
      ),
    ).toEqual([
      {
        id: "chat",
        conversation_id: "origin",
        project_id: null,
        task_id: null,
        purpose: "chat",
      },
      {
        id: "work",
        conversation_id: "execution",
        project_id: null,
        task_id: null,
        purpose: "chat",
      },
    ]);
    expect(
      store.get("SELECT conversation_id,task_id,task_run_id,total FROM usage"),
    ).toEqual({
      conversation_id: "execution",
      task_id: "t",
      task_run_id: "run",
      total: 42,
    });
    expect(store.value("SELECT session_id FROM task_run WHERE id='run'")).toBe(
      "work",
    );
    expect(store.all("PRAGMA foreign_key_check")).toEqual([]);
    store.run("DELETE FROM task WHERE id='t'");
    expect(store.all("SELECT id FROM session")).toEqual([{ id: "chat" }]);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
