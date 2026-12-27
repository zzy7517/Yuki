import { sqlNumber } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type {
  AgentResults,
  ConversationResults,
  DeletedAgentView,
  ProjectResults,
} from "@yuki/client-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { section } from "./client";
import { CLAUDE, World, refused, registryOf, runtimeOf } from "./world";

const deletedAgents = (world: World): DeletedAgentView[] =>
  section<DeletedAgentView[]>(world.client, "agents", "deleted") ?? [];

async function refusalOf(
  promise: Promise<unknown>,
  code: string,
): Promise<{ message: string; params?: Record<string, string> | undefined }> {
  const caught = (await promise.catch((error: unknown) => error)) as {
    message?: string;
    problem?: { code?: string; params?: Record<string, string> };
  };
  expect(caught?.problem?.code).toBe(code);
  return {
    message: caught.message ?? "",
    params: caught.problem?.params,
  };
}

describe("deleting agents with historical references", () => {
  let world: World | undefined;

  afterEach(async () => {
    await world?.stop();
    world = undefined;
  });

  it("soft-deletes an idle agent with chats, sessions, tasks, activities, questions, requests, and usage intact", async () => {
    world = await World.start({ runtimes: registryOf(CLAUDE) });
    const ada = await world.agent("Ada");
    const ben = await world.agent("Ben");
    const { project } = await world.call<ProjectResults["create"]>(
      "projects",
      "create",
      { path: world.dataDir },
    );

    // 1. Project direct chat + reply + session + transcript + agent_context
    const directChat = await world.workerChat(project.id, ada.id);
    const directSend = await world.send({
      conversationId: directChat.id,
      text: "Hello Ada in project",
    });
    await world.settled(
      directChat.id,
      expectPresent(directSend.replies[0]).id,
      "done",
    );
    const directSessionId = await world.session(directChat.id, ada.id);
    expect(directSessionId).toBeTruthy();

    // 2. Free chat + reply + archived chat
    const free = await world.conversation(ada.homeProjectId, [ada.id]);
    const freeSend = await world.send({
      conversationId: free.id,
      text: "Hello Ada solo",
    });
    await world.settled(free.id, expectPresent(freeSend.replies[0]).id, "done");

    const archived = await world.conversation(ada.homeProjectId, [ada.id]);
    await world.call("conversations", "update", {
      conversationId: archived.id,
      archived: true,
    });

    // 3. Historical task, completed task_run, task_activity, answered task_question,
    //    answered agent_request, report_cursor, task_draft, usage
    const store = world.host.store;
    const now = Date.now();
    store.run(
      `INSERT INTO task (id, title, status, created_by_agent, assignee_agent, project_id, created_at, updated_at)
       VALUES ('task-hist', 'Historical work', 'done', ?, ?, ?, ?, ?)`,
      ada.id,
      ada.id,
      project.id,
      now,
      now,
    );
    store.run(
      `INSERT INTO task_run (id, task_id, agent_id, status, session_id, created_at, started_at, finished_at)
       VALUES ('run-hist', 'task-hist', ?, 'completed', ?, ?, ?, ?)`,
      ada.id,
      expectPresent(directSessionId),
      now,
      now,
      now,
    );
    store.run(
      `INSERT INTO task_activity (id, task_id, run_id, kind, actor, actor_agent, body, created_at)
       VALUES ('act-hist', 'task-hist', 'run-hist', 'comment', 'agent', ?, 'Finished work', ?)`,
      ada.id,
      now,
    );
    store.run(
      `INSERT INTO task_question (id, task_id, run_id, session_id, agent_id, prompt, status, created_at, updated_at)
       VALUES ('q-hist', 'task-hist', 'run-hist', ?, ?, 'Ship it?', 'answered', ?, ?)`,
      expectPresent(directSessionId),
      ada.id,
      now,
      now,
    );
    store.run(
      `INSERT INTO agent_request (id, kind, status, text, result, depth, from_agent_id, from_project_id, to_agent_id, to_project_id, created_at, updated_at, brought_at)
       VALUES ('req-hist', 'consult', 'answered', 'Check API', 'Looks good', 0, ?, ?, ?, ?, ?, ?, ?)`,
      ben.id,
      project.id,
      ada.id,
      project.id,
      now,
      now,
      now,
    );
    store.run(
      `INSERT INTO report_cursor (project_id, agent_id, seen_at, seen_id)
       VALUES (?, ?, ?, 'act-hist')`,
      project.id,
      ada.id,
      now,
    );
    store.run(
      `INSERT INTO usage (at, session_id, agent_id, conversation_id, provider, model, input, output, cost, status)
       VALUES (?, ?, ?, ?, 'claude', 'claude:sonnet', 100, 50, 0.01, 'ok')`,
      now,
      expectPresent(directSessionId),
      ada.id,
      directChat.id,
    );

    const entryCountBefore = store.readValue(
      sqlNumber,
      "SELECT count(*) FROM session_entry WHERE session_id = ?",
      expectPresent(directSessionId),
    );
    expect(entryCountBefore).toBeGreaterThan(0);
    const usageCountBefore = store.readValue(
      sqlNumber,
      "SELECT count(*) FROM usage WHERE agent_id = ?",
      ada.id,
    );
    expect(usageCountBefore).toBeGreaterThanOrEqual(3);

    // Delete Ada: succeeds despite all historical references!
    await world.call<AgentResults["delete"]>("agents", "delete", {
      agentId: ada.id,
    });

    // Removed from active agent list, published in agents.deleted for historical display.
    expect(world.agents().some((one) => one.id === ada.id)).toBe(false);
    expect(deletedAgents(world)).toEqual([
      expect.objectContaining({
        id: ada.id,
        name: "Ada",
        runtime: "claude",
      }),
    ]);

    // All historical rows survive intact with zero ON DELETE CASCADE destruction.
    expect(
      store.readValue(
        sqlNumber,
        "SELECT count(*) FROM session WHERE id = ?",
        expectPresent(directSessionId),
      ),
    ).toBe(1);
    expect(
      store.readValue(
        sqlNumber,
        "SELECT count(*) FROM session_entry WHERE session_id = ?",
        expectPresent(directSessionId),
      ),
    ).toBe(entryCountBefore);
    expect(
      store.readValue(
        sqlNumber,
        "SELECT count(*) FROM participant WHERE conversation_id = ? AND agent_id = ?",
        directChat.id,
        ada.id,
      ),
    ).toBe(1);
    expect(
      world.timeline(directChat.id).some((m) => m.agentId === ada.id),
    ).toBe(true);
    expect(world.timeline(free.id).some((m) => m.agentId === ada.id)).toBe(
      true,
    );
    expect(
      store.readValue(
        sqlNumber,
        "SELECT count(*) FROM task WHERE id = 'task-hist'",
      ),
    ).toBe(1);
    expect(
      store.readValue(
        sqlNumber,
        "SELECT count(*) FROM task_run WHERE id = 'run-hist'",
      ),
    ).toBe(1);
    expect(
      store.readValue(
        sqlNumber,
        "SELECT count(*) FROM task_activity WHERE id = 'act-hist'",
      ),
    ).toBe(1);
    expect(
      store.readValue(
        sqlNumber,
        "SELECT count(*) FROM task_question WHERE id = 'q-hist'",
      ),
    ).toBe(1);
    expect(
      store.readValue(
        sqlNumber,
        "SELECT count(*) FROM agent_request WHERE id = 'req-hist'",
      ),
    ).toBe(1);
    expect(
      store.readValue(
        sqlNumber,
        "SELECT count(*) FROM usage WHERE agent_id = ?",
        ada.id,
      ),
    ).toBe(usageCountBefore);

    // Foreign key integrity remains clean.
    expect(store.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      (
        store.db.prepare("PRAGMA integrity_check").get() as {
          integrity_check: string;
        }
      ).integrity_check,
    ).toBe("ok");

    // Re-deleting or updating a deleted agent refuses with unknown_agent.
    await refused(
      world.call("agents", "delete", { agentId: ada.id }),
      "unknown_agent",
    );
    await refused(
      world.call("agents", "update", { agentId: ada.id, name: "Ghost" }),
      "unknown_agent",
    );

    // Sending to a deleted agent's free or project direct chat refuses cleanly.
    await refused(
      world.send({ conversationId: free.id, text: "anyone there?" }),
      "unknown_agent",
    );
    await refused(
      world.send({ conversationId: directChat.id, text: "anyone there?" }),
      "unknown_agent",
    );

    // Switching a project direct chat away from the deleted agent succeeds and preserves its name.
    await world.call("conversations", "switchProjectAgent", {
      conversationId: directChat.id,
      previousAgentId: ada.id,
      agentId: ben.id,
    });
    expect(
      world
        .timeline(directChat.id)
        .some(
          (row) =>
            row.kind === "system" &&
            row.data.event === "agent_switched" &&
            row.text === "Ada → Ben",
        ),
    ).toBe(true);

    // Creating a new agent with the same name as the deleted agent succeeds.
    const ada2 = await world.agent("Ada");
    expect(ada2.id).not.toBe(ada.id);
    expect(ada2.name).toBe("Ada");

    // Restart preserves soft-deleted state and historical metadata.
    const dataDir = world.dataDir;
    await world.halt();
    world = await World.start({ dataDir, runtimes: registryOf(CLAUDE) });
    expect(world.agents().some((one) => one.id === ada.id)).toBe(false);
    expect(world.agents().some((one) => one.id === ada2.id)).toBe(true);
    expect(deletedAgents(world)).toEqual([
      expect.objectContaining({ id: ada.id, name: "Ada" }),
    ]);
  });

  it("refuses deletion with specific reasons when blocked by active work, settings, channels, leader, or system role", async () => {
    let releaseTurn: (() => void) | undefined;
    const blocking = runtimeOf("claude", async (turn) => {
      await new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });
      turn.say("done");
    });
    world = await World.start({ runtimes: registryOf(blocking) });
    const ada = await world.agent("Ada");
    const { project } = await world.call<ProjectResults["create"]>(
      "projects",
      "create",
      { path: world.dataDir },
    );

    // 1. Global Leader door blocks with global_leader_chat.
    const { globalLeader } = await world.call<
      ConversationResults["ensureGlobalLeader"]
    >("conversations", "ensureGlobalLeader", {
      agentId: ada.id,
    });
    await refusalOf(
      world.call("agents", "delete", { agentId: ada.id }),
      "global_leader_chat",
    );
    const replacement = await world.agent("LeaderBackup", "claude");
    await world.call("conversations", "switchGlobalLeader", {
      conversationId: globalLeader.conversationId,
      previousAgentId: ada.id,
      agentId: replacement.id,
    });

    // 2. Active scheduled run blocks with agent_in_use (reason=busy).
    const schedNow = Date.now();
    world.host.store.run(
      `INSERT INTO schedule (id, name, prompt, project_id, directory_id, machine_id, agent_id, cron, timezone, status, created_at, updated_at)
       VALUES ('sched-1', 'Nightly', 'Check', ?, ?, ?, ?, '0 * * * *', 'UTC', 'active', ?, ?)`,
      project.id,
      project.directories?.[0]?.id ?? "",
      project.machineId,
      ada.id,
      schedNow,
      schedNow,
    );
    world.host.store.run(
      `INSERT INTO schedule_run (id, schedule_id, scheduled_for, started_at, status, agent_id)
       VALUES ('srun-1', 'sched-1', ?, ?, 'running', ?)`,
      schedNow,
      schedNow,
      ada.id,
    );
    const schedErr = await refusalOf(
      world.call("agents", "delete", { agentId: ada.id }),
      "agent_in_use",
    );
    expect(schedErr.params?.reason).toBe("busy");
    world.host.store.run(
      "UPDATE schedule_run SET status = 'completed', finished_at = ? WHERE id = 'srun-1'",
      schedNow,
    );

    // 3. Default agent setting blocks with agent_in_use (reason=settings).
    await world.call("agents", "setDefault", { agentId: ada.id });
    const defaultErr = await refusalOf(
      world.call("agents", "delete", { agentId: ada.id }),
      "agent_in_use",
    );
    expect(defaultErr.params?.reason).toBe("settings");
    expect(defaultErr.params?.settings).toBe("default");
    await world.call("agents", "setDefault", { agentId: null });

    // 4. Naming agent setting blocks with agent_in_use (reason=settings).
    await world.call("conversations", "setSettings", {
      mode: "refined",
      agentId: ada.id,
    });
    const namingErr = await refusalOf(
      world.call("agents", "delete", { agentId: ada.id }),
      "agent_in_use",
    );
    expect(namingErr.params?.reason).toBe("settings");
    expect(namingErr.params?.settings).toBe("naming");
    await world.call("conversations", "setSettings", {
      mode: "session",
      agentId: null,
    });

    // 5. Channel binding blocks with agent_in_use (reason=channel).
    const now = Date.now();
    world.host.store.run(
      `INSERT INTO channel (id, platform, name, conversation_id, agent_id, allowed_senders, enabled, token, mirror, status, dropped_count, created_at, updated_at)
       VALUES ('ch-1', 'telegram', 'Ops Bot', '', ?, '[]', 0, 'tok', 1, 'disabled', 0, ?, ?)`,
      ada.id,
      now,
      now,
    );
    const channelErr = await refusalOf(
      world.call("agents", "delete", { agentId: ada.id }),
      "agent_in_use",
    );
    expect(channelErr.params?.reason).toBe("channel");
    expect(channelErr.params?.channels).toBe("Ops Bot");
    world.host.store.run("DELETE FROM channel WHERE id = 'ch-1'");

    // 6. Pending task question blocks with agent_in_use (reason=busy).
    world.host.store.run(
      `INSERT INTO task (id, title, status, created_by_agent, assignee_agent, project_id, created_at, updated_at)
       VALUES ('task-q', 'Pending Q', 'in_progress', ?, ?, ?, ?, ?)`,
      ada.id,
      ada.id,
      project.id,
      now,
      now,
    );
    world.host.store.run(
      `INSERT INTO task_question (id, task_id, agent_id, prompt, status, created_at, updated_at)
       VALUES ('q-pending', 'task-q', ?, 'Need decision', 'pending', ?, ?)`,
      ada.id,
      now,
      now,
    );
    const questionErr = await refusalOf(
      world.call("agents", "delete", { agentId: ada.id }),
      "agent_in_use",
    );
    expect(questionErr.params?.reason).toBe("busy");
    world.host.store.run(
      "UPDATE task_question SET status = 'answered' WHERE id = 'q-pending'",
    );

    // 7. Queued task run blocks with agent_in_use (reason=busy).
    world.host.store.run(
      `INSERT INTO task_run (id, task_id, status, created_at)
       VALUES ('run-queued', 'task-q', 'queued', ?)`,
      now,
    );
    const queuedRunErr = await refusalOf(
      world.call("agents", "delete", { agentId: ada.id }),
      "agent_in_use",
    );
    expect(queuedRunErr.params?.reason).toBe("busy");
    world.host.store.run(
      "UPDATE task_run SET status = 'completed' WHERE id = 'run-queued'",
    );

    // 8. In-flight chat reply blocks with agent_in_use (reason=busy), then succeeds once settled.
    const free = await world.conversation(ada.homeProjectId, [ada.id]);
    const sent = await world.send({
      conversationId: free.id,
      text: "Hold on",
    });
    const busyErr = await refusalOf(
      world.call("agents", "delete", { agentId: ada.id }),
      "agent_in_use",
    );
    expect(busyErr.params?.reason).toBe("busy");
    releaseTurn?.();
    await world.settled(free.id, expectPresent(sent.replies[0]).id, "done");

    // 9. System role blocks with agent_in_use (reason=system).
    world.host.store.run(
      `INSERT INTO agent (id, name, instructions, persona, runtime, system_role, created_at, updated_at)
       VALUES ('sys-captain', 'Captain', '', '', 'claude', 'captain', ?, ?)`,
      now,
      now,
    );
    const sysErr = await refusalOf(
      world.call("agents", "delete", { agentId: "sys-captain" }),
      "agent_in_use",
    );
    expect(sysErr.params?.reason).toBe("system");

    // Now that all active blockers are cleared, deleting Ada succeeds!
    await world.call("agents", "delete", { agentId: ada.id });
    expect(world.agents().some((one) => one.id === ada.id)).toBe(false);
  });
});
