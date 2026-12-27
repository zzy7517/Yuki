import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";
import {
  agentHasWork,
  profileHasWork,
  projectHasWork,
} from "../src/work-in-flight";

it("distinguishes a pending question from a run that needs the agent's account", () => {
  const db = openDatabase(":memory:");
  try {
    applyMigrations(
      db,
      loadMigrations(
        fileURLToPath(new URL("../src/migrations", import.meta.url)),
      ),
    );
    db.exec(`
      INSERT INTO project(id, project_mode, name, created_at, updated_at) VALUES ('p','git','Project',1,1);
      INSERT INTO runtime_profile(id, machine_id, runtime, label, created_at, updated_at)
        VALUES ('account','local','codex','Work',1,1);
      INSERT INTO agent(id, name, runtime, profile_id, created_at, updated_at)
        VALUES ('worker','Worker','codex','account',1,1), ('reviewer','Reviewer','codex',NULL,1,1);
      INSERT INTO task(id, project_id, title, assignee_agent, created_at, updated_at)
        VALUES ('t','p','Task','worker',1,1);
      INSERT INTO task_question(id, task_id, agent_id, prompt, status, created_at, updated_at)
        VALUES ('q','t','worker','Decide','pending',1,1);
    `);
    const store = new Store(db);
    expect(projectHasWork(store, "p")).toBe(true);
    expect(agentHasWork(store, "worker")).toBe(true);
    expect(profileHasWork(store, "account")).toBe(false);

    db.exec(`
      UPDATE task_question SET status = 'answered';
      INSERT INTO task_run(id, task_id, status, created_at) VALUES ('run','t','queued',1);
    `);
    expect(profileHasWork(store, "account")).toBe(true);
    expect(agentHasWork(store, "reviewer")).toBe(false);

    // An explicit reviewer takes precedence over the task's default assignee.
    db.exec(
      "UPDATE task_run SET agent_id = 'reviewer', role = 'reviewer', status = 'running'",
    );
    expect(projectHasWork(store, "p")).toBe(true);
    expect(agentHasWork(store, "reviewer")).toBe(true);
    expect(agentHasWork(store, "worker")).toBe(false);
    expect(profileHasWork(store, "account")).toBe(false);

    db.exec("UPDATE task_run SET status = 'completed'");
    expect(projectHasWork(store, "p")).toBe(false);
    expect(agentHasWork(store, "reviewer")).toBe(false);
  } finally {
    db.close();
  }
});
