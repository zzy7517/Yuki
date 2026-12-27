/*
 * What the task store makes of a column that should hold a list and holds something else: the
 * files a description carries, and an entry's data. It is shown as none of them, as it always
 * was (nothing else can be drawn), and that is said in the log: once for each, for as long as
 * the store lives, since a list is read again on every look at the board.
 */
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";
import { TaskStore } from "../src/tasks/store";
import { projectRows } from "./project-rows";

it("shows a description's files, and an entry's data, as none when the column holds what it should not, and says so once", () => {
  const db = openDatabase(":memory:");
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  const store = new Store(db);
  db.exec(`
    INSERT INTO machine(id,kind,name,created_at) VALUES('local','primary','Local',1);
  `);
  projectRows(db, { id: "p", machineId: "local", path: "/work", name: "Work" });
  db.exec(`
    INSERT INTO task(id,title,status,project_id,description_attachments,created_at,updated_at)
      VALUES('t1','Cut short','todo','p','{"id":"a"',1,1);
    INSERT INTO task(id,title,status,project_id,description_attachments,created_at,updated_at)
      VALUES('t2','Half of one','todo','p','[{"id":"a"}]',1,1);
    INSERT INTO task(id,title,status,project_id,created_at,updated_at)
      VALUES('t3','Whole','todo','p',1,1);
    INSERT INTO task_activity (id, task_id, run_id, kind, actor, actor_agent, body, data, created_at, message_id)
      VALUES ('a1','t1',NULL,'comment','user',NULL,'Hi','{not json',1,NULL);
    INSERT INTO task_activity (id, task_id, run_id, kind, actor, actor_agent, body, data, created_at, message_id)
      VALUES ('a2','t3',NULL,'comment','user',NULL,'Hi','{"a":1}',1,NULL);
  `);
  const said: string[] = [];
  const tasks = new TaskStore(store, (line) => {
    said.push(line);
  });
  const none = { descriptionAttachments: [] };
  expect(tasks.get("t1")).toMatchObject(none);
  expect(tasks.get("t2")).toMatchObject(none);
  expect(tasks.get("t3")).toMatchObject(none);
  expect(tasks.activity("t1")).toMatchObject([{ id: "a1", data: {} }]);
  expect(tasks.activity("t3")).toMatchObject([{ id: "a2", data: { a: 1 } }]);
  // The three that hold what they should not, each said once; the whole ones not at all.
  expect(said).toHaveLength(3);
  expect(said[0]).toContain("t1");
  expect(said[1]).toContain("t2");
  expect(said[2]).toContain("a1");
  tasks.list();
  tasks.get("t1");
  tasks.activity("t1");
  expect(said).toHaveLength(3);
  db.close();
});

it("degrades malformed linked message data gracefully without crashing activity or inbox classification", () => {
  const db = openDatabase(":memory:");
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  const store = new Store(db);
  db.exec(`
    INSERT INTO machine(id,kind,name,created_at) VALUES('local','primary','Local',1);
  `);
  projectRows(db, { id: "p", machineId: "local", path: "/work", name: "Work" });
  db.exec(`
    INSERT INTO conversation(id,name,kind,project_id,created_at,updated_at)
      VALUES('c1','Chat','group','p',1,1);
    INSERT INTO task(id,title,status,project_id,created_at,updated_at)
      VALUES('t1','Corrupt message data','in_progress','p',1,1);
    INSERT INTO message(id,conversation_id,seq,kind,author,agent_id,text,data,created_at,updated_at)
      VALUES('m1','c1',1,'message','agent','ada','Working','{corrupt',1,1);
    INSERT INTO task_activity (id, task_id, run_id, kind, actor, actor_agent, body, data, created_at, message_id)
      VALUES ('a1','t1',NULL,'comment','agent','ada',NULL,'{}',1,'m1');
  `);
  const said: string[] = [];
  const tasks = new TaskStore(store, (line) => {
    said.push(line);
  });
  expect(tasks.activity("t1")).toMatchObject([
    { id: "a1", body: "Working", data: {} },
  ]);
  expect(tasks.inboxActivities("t1")).toMatchObject([
    { id: "a1", body: "Working", data: {}, commentKind: "general" },
  ]);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("a1");
  db.close();
});
