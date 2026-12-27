import { createWire } from "@yuki/host-core/pipe/wire-service";
import { Sessions } from "../src/sessions";
import { projectRows } from "./project-rows";
import { puppet, registryOf } from "./world";
import { offered } from "@yuki/runtimes";
import { expect } from "vitest";
import type { PriceCatalog } from "../src/usage/pricing";
import type { hostDatabase } from "./host-database";

export function requestSessions(
  database: ReturnType<typeof hostDatabase>,
  pricing: PriceCatalog,
  model: string,
  now: number,
) {
  const { dir } = database;
  const { db, store } = database.open(":memory:");
  const p = puppet("codex");
  const wire = createWire();
  const agent = {
    id: "a",
    name: "a",
    instructions: "",
    persona: "",
    runtime: "codex",
    model: `codex:${model}`,
    thinkingLevel: null,
    machineId: null,
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    createdAt: now,
    updatedAt: now,
  };
  store.run(
    "INSERT INTO agent(id,name,runtime,created_at,updated_at) VALUES('a','a','codex',?,?)",
    now,
    now,
  );
  store.run(
    "INSERT INTO task(id,title,description,status,assignee_agent,created_at,updated_at) VALUES('t','t','','in_progress','a',?,?)",
    now,
    now,
  );
  const sessions = new Sessions(store, {
    wire,
    runtimes: offered({ registry: registryOf(p.runtime) }),
    pricing,
    primary: { id: "here" },
    agentOf: () => agent,
    remote: () => {
      throw new Error("unexpected remote");
    },
    warn: () => {},
    now: () => now,
    conversationTools: async () => ({
      server: { type: "http", name: "tools", url: "http://localhost" },
      close: async () => {},
    }),
  });
  const close = async () => {
    await sessions.releaseAgent(agent.id);
    wire.dispose();
    db.close();
  };
  db.exec(
    `INSERT INTO machine(id,kind,name,created_at) VALUES('m','primary','local',1);`,
  );
  projectRows(db, {
    id: "p",
    machineId: "m",
    path: ".",
    name: "Project",
    at: 1,
  });
  db.exec(
    `INSERT INTO conversation(id,project_id,task_id,name,kind,created_at,updated_at) VALUES('chat','p','t','Task','group',1,1);`,
  );
  const record = sessions.ensure(agent, "chat", dir);
  expect(record.taskId).toBe("t");
  expect(sessions.of(agent.id, "chat")?.id).toBe(record.id);
  store.run(
    "INSERT INTO task_run(id,task_id,status,session_id,created_at,started_at) VALUES('r','t','running',?,?,?)",
    record.id,
    now,
    now,
  );
  const run = async () =>
    sessions.run(record, agent, "go", "test", { taskRunId: "r" });

  return { p, store, sessions, record, run, agent, close };
}
