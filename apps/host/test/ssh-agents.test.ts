/*
 * Agents, conversations and tasks on an SSH machine, as the fake `ssh` of `sshyard.ts` stands for
 * one: memory/Leader restrictions, agent setup, disconnects, stopping sessions from the page,
 * rejoining background Claude children across updates, and mid-turn host stops.
 *
 * Host restart/build handoff, restarted streams, and remote worktree lifecycle cases live in
 * `ssh-agents-restart.test.ts`, `ssh-agents-streams.test.ts`, and `ssh-agents-worktrees.test.ts`
 * so Vitest runs them in parallel.
 */
import { sqlText, rowOf, sqlNullableText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentResults,
  ConversationResults,
  TaskResults,
} from "@yuki/client-contracts";
import { offered } from "@yuki/runtimes";
import { assert, describe, expect, it } from "vitest";
import { reads } from "./sentence";
import {
  ENDED_THERE,
  fakeClaude,
  farAgent,
  longTurns,
  nativeOf,
  pieces,
  runIs,
  runOf,
  sessionsOf,
  standing,
  textOf,
} from "./ssh-agents-helpers";
import { anotherBuild, usual, yard } from "./sshyard";
import {
  CLAUDE,
  LOOKS,
  refused,
  registryOf,
  runtimeOf,
  section,
  until,
  type World,
} from "./world";

describe("agents and tasks on an SSH machine", { timeout: 180_000 }, () => {
  it("holds memory while its SSH model is offline and resumes with an isolated CLI", async () => {
    const lab = await yard();
    try {
      fakeClaude(lab);
      const { world } = lab;
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "remote", runtime: "claude", machineId: host.machineId },
      );
      const log = join(lab.dir, "memory.log");
      writeFileSync(
        join(agent.home, ".yuki-script-cli.json"),
        JSON.stringify({
          TICK_MS: 10,
          COUNT: 1,
          LOG: log,
          REPLY: "<observations>\\n* Use Chinese\\n</observations>",
        }),
      );
      const local = await world.agent("Ada");
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", {
        agentId: local.id,
      });
      const conversationId = globalLeader.conversationId;
      await world.follow(`conversations.${conversationId}`);
      await world.call("conversations", "setMemory", {
        enabled: true,
        provider: "mastra",
        agentId: agent.id,
      });
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      const message = await world.send({
        conversationId,
        text: "Use Chinese for reports",
      });
      const [reply] = message.replies;
      assert.isDefined(reply);
      await world.settled(conversationId, reply.id, "done");
      const memory = world.host.product.memory;
      await memory.flush();
      expect(memory.view()).toMatchObject({ pending: 1, status: "offline" });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      await memory.flush();
      await until(
        () => memory.view().pending === 0,
        "SSH memory to be organized",
        20_000,
      );
      expect(await memory.note(["personal"], "report")).toContain(
        "Use Chinese",
      );
      expect(readFileSync(log, "utf8")).toContain("--restricted");
      expect(
        world.host.store.all(
          "SELECT retired,conversation_id FROM session WHERE agent_id = ?",
          agent.id,
        ),
      ).toEqual([{ retired: 1, conversation_id: null }]);
    } finally {
      await lab.close();
    }
  });

  it("passes the global reply style to the CLI on the SSH machine", async () => {
    const lab = await yard({}, usual);
    const { world } = lab;
    try {
      fakeClaude(lab);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await lab.addProject(host.machineId, "~/repo");
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Remote", runtime: "claude", machineId: host.machineId },
      );
      const log = join(lab.dir, "reply-style.log");
      longTurns(join(lab.home, "repo"), 1, { LOG: log });
      await world.call("conversations", "setSettings", { adhdMode: true });
      const chat = await world.workerChat(project.id, agent.id);
      const sent = await world.send({ conversationId: chat.id, text: "Hello" });
      assert.isDefined(sent.replies[0]);
      await world.settled(chat.id, sent.replies[0].id, "done");
      expect(readFileSync(log, "utf8")).toMatch(
        /append-system-prompt .*i-have-adhd/u,
      );
    } finally {
      await lab.close();
    }
  });

  it("sends Leader restrictions through SSH and refuses a Codex sandbox mismatch before prompting", async () => {
    const lab = await yard({}, usual);
    const { world, close } = lab;
    try {
      const bin = join(lab.dir, "bin");
      mkdirSync(bin);
      const fixture = join(
        import.meta.dirname,
        "../../remote/test/fixtures/unsafe-codex.mjs",
      );
      writeFileSync(
        join(bin, "codex"),
        `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
        { mode: 0o755 },
      );
      lab.ssh.plan({ path: `${bin}:${process.env.PATH}` });
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Remote", runtime: "codex", machineId: host.machineId },
      );
      // The global Leader over SSH: the restrictions of its door are sent there, and the
      // runtime that cannot take them is refused before the model sees a word.
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: agent.id });
      await world.follow(`conversations.${globalLeader.conversationId}`);
      const sent = await world.send({
        conversationId: globalLeader.conversationId,
        text: "edit it",
      });
      const reply = await world.settled(
        globalLeader.conversationId,
        expectPresent(sent.replies[0]).id,
        "failed",
      );
      expect(reply.text).toContain("Leader read-only sandbox");
      const launch = JSON.parse(
        readFileSync(join(agent.home, "codex-open.jsonl"), "utf8"),
      );
      expect(launch.method).toBe("thread/start");
      expect(launch.args).toEqual(
        expect.arrayContaining([
          'sandbox_mode="read-only"',
          "shell_tool",
          "multi_agent",
          "plugins",
        ]),
      );
      expect(launch.params.config.mcp_servers.writer).toEqual({
        enabled: false,
      });
      expect(launch.params.config.mcp_servers.yuki.args).toContain("--bridge");
      expect(
        launch.params.config.mcp_servers.yuki.default_tools_approval_mode,
      ).toBe("approve");
    } finally {
      await close();
    }
  });

  it("pins a runtime to the SSH project machine and checks connectivity again on reuse", async () => {
    const lab = await yard({}, usual);
    const { world, close, addProject } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const resolve = (runtime: string, machineId?: string) =>
        world.call<AgentResults["resolveRuntime"]>("agents", "resolveRuntime", {
          runtime,
          machineId,
        });
      const local = (await resolve("claude")).agent;
      await world.call("conversations", "ensureGlobalLeader", {
        agentId: local.id,
      });
      const { project } = await addProject(host.machineId, "~/repo");
      expect(project.leaderAgentId).toBeUndefined();
      const far = (await resolve("scripted", host.machineId)).agent;
      expect(far).toMatchObject({
        machineId: host.machineId,
        runtimeOnly: true,
      });
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await refused(resolve("scripted", host.machineId), "machine_offline");
    } finally {
      await close();
    }
  });

  it("coordinates a project on another machine only from a historical main chat of the Leader's own", async () => {
    const lab = await yard({}, usual);
    const { world, close, addProject } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const local = await world.agent("Here");
      await world.call("conversations", "ensureGlobalLeader", {
        agentId: local.id,
      });
      const { project } = await addProject(host.machineId, "~/repo");
      expect(project.leaderAgentId).toBeUndefined();
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      // A main chat of the Leader version, kept as it was: with the home Leader as its recipient
      // and the project following home, it still crosses to the machine the project is on, and
      // the turn runs from the Leader's own home.
      const chat = await world.legacyTopic(project.id, "The main chat");
      world.host.store.run(
        "UPDATE conversation SET main = 1, direct_agent_id = ? WHERE id = ?",
        local.id,
        chat.id,
      );
      const sent = await world.send({
        conversationId: chat.id,
        text: "Plan this remotely",
      });
      await world.settled(chat.id, expectPresent(sent.replies[0]).id, "done");
      const session = await world.session(chat.id, local.id);
      expect(world.core(session)?.cwd).toBe(local.home);
      expect(world.core(session)?.cwd).not.toBe(project.path);
    } finally {
      await close();
    }
  });

  it("requires an explicit choice to make an SSH agent the global Leader", async () => {
    const lab = await yard({}, usual);
    const { world, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const far = await farAgent(world, host.machineId);
      await world.call("agents", "setDefault", { agentId: far.id });
      const ensure = (agentId?: string) =>
        world.call<ConversationResults["ensureGlobalLeader"]>(
          "conversations",
          "ensureGlobalLeader",
          { agentId },
        );
      await refused(ensure(), "global_leader_required");
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await refused(ensure(far.id), "machine_offline");
      const local = await world.agent("Here");
      const ensured = await ensure();
      expect(ensured.globalLeader.agentId).toBe(local.id);
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const switched = await world.call<
        ConversationResults["switchGlobalLeader"]
      >("conversations", "switchGlobalLeader", {
        conversationId: ensured.globalLeader.conversationId,
        previousAgentId: local.id,
        agentId: far.id,
      });
      expect(switched.globalLeader.agentId).toBe(far.id);
    } finally {
      await close();
    }
  });

  it("makes an agent there with its directory, reads a conversation's reply from there, and runs a task in a worktree made there", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      // Its directory is on the machine, under the program's root, and its home project is there.
      expect(far.machineId).toBe(host.machineId);
      expect(far.home).toBe(join(lab.home, ".yuki-remote", "agents", far.id));
      expect(existsSync(far.home)).toBe(true);
      expect(far.homeProjectId).not.toBe("");
      expect(
        world.projects().find((one) => one.id === far.homeProjectId),
      ).toMatchObject({ machineId: host.machineId, path: far.home });
      // The machine is listed with its build.
      const machines = section<
        { id: string; kind: string; status: string; build: string | null }[]
      >(world.client, "machines", "list");
      expect(machines?.find((one) => one.id === host.machineId)).toMatchObject({
        kind: "ssh",
        status: "online",
        build: "current",
      });

      // A conversation in the machine's project, and a reply read from its session.
      const conversation = await world.workerChat(project.id, far.id);
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "Say something from over there.",
      });
      expect(replies).toHaveLength(1);
      const row = await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "done",
      );
      expect(row.text).toContain("piece 8/8");
      const session = await world.session(conversation.id, far.id);
      expect(world.core(session)).toMatchObject({ cwd: project.path });
      expect(world.transcript(session).map((one) => one.message.role)).toEqual([
        "user",
        "assistant",
      ]);
      // The machine's session, as the page lists them: the host's own, by its record, which
      // says too whose it is (the agent's) and what it is for (the conversation's).
      const native = world.host.store.readValue(
        sqlNullableText,
        "SELECT native_id FROM session WHERE id = ?",
        session,
      );
      expect(await sessionsOf(world, host.id)).toEqual([
        {
          sessionId: native,
          hostId: session,
          runtimeId: "scripted",
          cwd: project.path,
          live: true,
          startedAt: expect.any(Number),
          agentId: far.id,
          taskId: null,
          conversationId: conversation.id,
        },
      ]);

      // A task in that project: a worktree is made there, the run reports through the bridge,
      // and the task moves to review.
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Tidy",
            description: "Put things in order.",
            assignee: far.id,
          },
        ],
      });
      const task = expectPresent(made.tasks[0]);
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      expect(run.session_id).not.toBeNull();
      await until(
        () =>
          world.host.store.readValue(
            sqlText,
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      const worktree = world.host.store.readValue(
        sqlNullableText,
        "SELECT worktree_path FROM task WHERE id = ?",
        task.id,
      );
      expect(worktree).toBe(
        join(lab.home, ".yuki-remote", "worktrees", "task-1"),
      );
      expect(existsSync(expectPresent(worktree))).toBe(true);
      await world.follow(`sessions.${expectPresent(run.session_id)}`);
      await until(
        () => pieces(world, expectPresent(run.session_id)).length === 8,
        "the whole turn on the page",
        10_000,
      );
      expect(pieces(world, expectPresent(run.session_id))).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8,
      ]);
      expect(textOf(world, expectPresent(run.session_id))).toContain(
        "Task #1 is now [in_review]",
      );
      // The conversation's session and the task's are both on the machine, and each says
      // whose it is and what it is for: the task's run is the task's.
      const after = await sessionsOf(world, host.id);
      expect(after).toHaveLength(2);
      const sessionIds = after.map((one) => expectPresent(one.hostId));
      expect(sessionIds.toSorted()).toEqual(
        [session, expectPresent(run.session_id)].toSorted(),
      );
      expect(
        after.map((one) => [one.agentId, one.taskId, one.conversationId]),
      ).toEqual(
        expect.arrayContaining([
          [far.id, null, conversation.id],
          [far.id, task.id, null],
        ]),
      );
    } finally {
      await close();
    }
  });

  it("interrupts nothing by a disconnect, shows the session that goes on, and ends it from the page", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      longTurns(join(lab.home, "repo"), 600);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Longer",
            description: "Take your time.",
            assignee: far.id,
          },
        ],
      });
      const task = expectPresent(made.tasks[0]);
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = expectPresent(
        expectPresent(runOf(world, task.id)).session_id,
      );
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 3,
        "the first pieces",
        20_000,
      );
      const native = expectPresent(
        world.host.store.readValue(
          sqlNullableText,
          "SELECT native_id FROM session WHERE id = ?",
          sessionId,
        ),
      );

      // Taken down by the user: the program keeps running there, the turn goes on, and the run is
      // still a run.
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
      expect(runOf(world, task.id)?.status).toBe("running");
      // Connected again, the session is there to be seen, and the transcript has what was said
      // meanwhile, without a gap.
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      expect(await sessionsOf(world, host.id)).toEqual([
        expect.objectContaining({
          sessionId: native,
          hostId: sessionId,
          live: true,
        }),
      ]);
      await until(
        () => pieces(world, sessionId).length >= 8,
        "pieces read on after the reconnection",
        20_000,
      );
      const seen = pieces(world, sessionId);
      expect(seen).toEqual(
        Array.from({ length: seen.length }, (_value, at) => at + 1),
      );
      // Ended from the page: the run is stopped as the user stopped it, the session ends there,
      // and the program, with nothing alive in it, ends by itself.
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: native,
      });
      const run = await runIs(world, task.id, "interrupted");
      expect(run.session_id).toBe(sessionId);
      expect(run.error).toBe("The session was ended from the SSH host's page.");
      expect(reads(expectPresent(run.error))).toBe(true);
      expect((await lab.details(host.id)).log).toContain(
        `the session ${native.slice(0, 8)} on the machine was ended from here`,
      );
      // What the machine still keeps of it is over; ended again, it is nothing to do. A session
      // that is not there is refused as such.
      expect((await sessionsOf(world, host.id)).every((one) => !one.live)).toBe(
        true,
      );
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: native,
      });
      await refused(
        world.call("sshHosts", "stopSession", {
          hostId: host.id,
          sessionId: "no-such-session",
        }),
        "unknown_session",
      );
      // With nothing alive in it, the program goes as the connection is taken down.
      await lab.disconnect(host.id);
      const pidFile = join(lab.home, ".yuki-remote", "run", "agent-1.pid");
      await until(() => !existsSync(pidFile), "the daemon to stop", 30_000);
      expect((await lab.details(host.id)).log).toContain(
        "the remote program stopped: no session was alive in it",
      );
    } finally {
      await close();
    }
  });

  it("keeps an agent of the machine to the one chat of its project where its turn goes on, through a disconnect, and lets go when that turn is ended there", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      longTurns(join(lab.home, "repo"), 400);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      // The same Worker is addressed directly and in a historical topic.
      const main = await world.workerChat(project.id, far.id);
      const side = await world.legacyTopic(project.id, "Earlier", undefined, [
        far.id,
      ]);
      const engine = world.host.product.engine;
      const working = await world.send({
        conversationId: main.id,
        text: "Take your time over there.",
      });
      const reply = expectPresent(working.replies[0]);
      await world.settled(main.id, reply.id, "working");
      const session = await world.session(main.id, far.id);
      await until(
        () => pieces(world, session).length >= 3,
        "the first pieces",
        20_000,
      );
      const native = nativeOf(world, session);

      // The link is taken down by the user: the turn goes on there, and nothing is taken while
      // the machine is offline.
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      const statusOf = () =>
        world.timeline(main.id).find((row) => row.id === reply.id)?.status;
      expect(statusOf()).toBe("working");
      await refused(
        world.send({
          conversationId: side.id,
          mentions: [far.id],
          text: "From the side.",
        }),
        "machine_offline",
      );

      // Connected again, the turn is still going on there; because cross-chat `busyElsewhere`
      // locks are abolished, another independent chat of the project can run without waiting on
      // the first chat's turn.
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      expect(statusOf()).toBe("working");
      const next = await world.send({
        conversationId: side.id,
        mentions: [far.id],
        text: "From the side.",
      });
      expect(next.replies).toHaveLength(1);
      const taken = expectPresent(next.replies[0]);
      await until(
        () => world.row(side.id, taken.id)?.status === "working",
        `the other chat's turn to begin (it reads ${world.row(side.id, taken.id)?.status})`,
        60_000,
      );
      expect(engine.busyAnywhere(project.id, far.id)).toBeUndefined();

      // The first turn can still be ended cleanly from the machine's page.
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: native,
      });
      await until(
        () => statusOf() === "stopped",
        `the reply to be stopped (it reads ${statusOf()})`,
        30_000,
      );
    } finally {
      await close();
    }
  });

  it("ends a session from the page with its turn stopped as a Stop does: a reply is stopped, not failed, and a run is interrupted", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      longTurns(join(lab.home, "repo"), 160);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      // A reply being written when its session is ended from the page: stopped, as by Stop.
      const conversation = await world.workerChat(project.id, far.id);
      const { replies } = await world.send({
        conversationId: conversation.id,
        text: "Take your time.",
      });
      const session = await world.session(conversation.id, far.id);
      await until(
        () => pieces(world, session).length >= 3,
        "the first pieces",
        20_000,
      );
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: nativeOf(world, session),
      });
      const row = await world.settled(
        conversation.id,
        expectPresent(replies[0]).id,
        "stopped",
      );
      expect(row.text ?? "").toContain("piece 1/160");
      expect(textOf(world, session)).not.toMatch(ENDED_THERE);
      // A task's run in the same state: interrupted, as the user stopped it, its turn the same.
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Long", description: "Take your time.", assignee: far.id },
          ],
        },
      );
      const task = expectPresent(tasks[0]);
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const runSession = expectPresent(
        expectPresent(runOf(world, task.id)).session_id,
      );
      await world.follow(`sessions.${runSession}`);
      await until(
        () => pieces(world, runSession).length >= 3,
        "the first pieces",
        20_000,
      );
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: nativeOf(world, runSession),
      });
      const run = await runIs(world, task.id, "interrupted");
      expect(run.error).toBe("The session was ended from the SSH host's page.");
      expect(textOf(world, runSession)).not.toMatch(ENDED_THERE);
    } finally {
      await close();
    }
  });

  it("refuses a message for a conversation on a machine that is away, and reads nothing of it", async () => {
    const lab = await yard({}, usual);
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const conversation = await world.conversation(project.id, [far.id]);
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await refused(
        world.send({ conversationId: conversation.id, text: "Anyone there?" }),
        "machine_offline",
      );
      expect(world.timeline(conversation.id)).toEqual([]);
      // An agent of this machine's cannot join, whatever stands.
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const ada = await world.agent("Ada");
      await refused(
        world.call<ConversationResults["invite"]>("conversations", "invite", {
          conversationId: conversation.id,
          agentId: ada.id,
        }),
        "one_agent",
      );
      await refused(
        world.call("conversations", "openProjectChat", {
          projectId: project.id,
          agentId: ada.id,
        }),
        "agent_other_machine",
      );
      expect(world.members(conversation.id)).toHaveLength(1);
      // An agent's machine does not change, and a retired runtime is unknown.
      await refused(
        world.call("agents", "update", { agentId: far.id, machineId: null }),
        "machine_fixed",
      );
      await refused(
        world.call("agents", "create", {
          name: "Eta",
          runtime: "eta",
          machineId: host.machineId,
        }),
        "unknown_runtime",
      );
      // A runtime the machine has not.
      await refused(
        world.call("agents", "create", {
          name: "None",
          runtime: "no-such",
          machineId: host.machineId,
        }),
        "unknown_runtime",
      );
    } finally {
      await close();
    }
  });

  it("names a runtime of the machine's in a sentence as its list does not: by its name when it has one, and never by an id a reader would not know", async () => {
    const lab = await yard({}, usual);
    const { world, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      // The machine's runtimes, as its program lists them: none asked for yet, as no sentence waits.
      // (What the page's list says of them is asked of a real machine, `ssh.remote.lab.test.ts`.)
      const there = world.host.ssh.runtimes(host.machineId);
      expect(there.label("scripted")).toBe("its runtime");
      expect(there.label("claude")).toBe("its runtime");
      // This machine's registry: by a runtime's brand, and the same otherwise.
      const here = offered({
        registry: registryOf(CLAUDE, runtimeOf("codex", LOOKS)),
      });
      const label = (id: string) => here.seats.get(id)?.label ?? "its runtime";
      expect(label("claude")).toBe("Claude Code");
      expect(label("codex")).toBe("its runtime");
      expect(label("no-such")).toBe("its runtime");
    } finally {
      await close();
    }
  });

  it("rejoins Claude children after a completed parent turn across a host update", async () => {
    const builds = await anotherBuild();
    const lab = await yard(
      { runs: true, retainBytes: 6000, bundle: builds.bundle },
      usual,
    );
    let world = lab.world;
    try {
      fakeClaude(lab);
      longTurns(join(lab.home, "repo"), 12, { BACKGROUND: true });
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await lab.addProject(host.machineId, "~/repo");
      const { agent } = await world.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "Far", runtime: "claude", machineId: host.machineId },
      );
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Child work", description: "Say hi.", assignee: agent.id },
          ],
        },
      );
      const task = expectPresent(tasks[0]);
      const run = await runIs(world, task.id, "completed");
      const session = expectPresent(run.session_id);
      const target = `sessions.${session}`;
      const children = () =>
        section<{ status: string }[]>(world.client, target, "nativeChildren");
      await world.follow(target);
      expect(children()).toMatchObject([{ status: "running" }]);
      const original = nativeOf(world, session);
      await world.halt();
      world = await lab.again();
      await standing(world, host.id, "connected");
      await world.follow(target);
      expect(world.host.ssh.requireProgram(host.machineId).hello.sha256).toBe(
        builds.first.sha256,
      );
      await until(
        () => children()?.[0]?.status === "running",
        "the original child after restart",
        8000,
      );
      expect(world.core(session)?.running).toBe(false);
      expect(runOf(world, task.id)).toEqual(run);
      await world.sendTask(task.id, { text: "finish background work" });
      await until(
        () => children()?.[0]?.status === "completed",
        "the child's terminal event",
        10_000,
      );
      expect(nativeOf(world, session)).toBe(original);
    } finally {
      await lab.close();
      builds.close();
    }
  });

  it("loses nothing of a turn being written when the host stops under it, each time it stops, and folds what the runtime says after the run is over", async () => {
    const lab = await yard({ runs: true }, usual);
    const { addProject, close } = lab;
    let world: World = lab.world;
    try {
      // The lab's fake `claude` (`apps/remote/test/fixtures/fake-claude.mjs`), on the "host's" PATH
      // as on the lab's: each of its pieces is a message of its own, so a stop lands between two
      // rows the host wrote, with one being written. A turn of 60 pieces, 150 ms apart.
      fakeClaude(lab);
      longTurns(join(lab.home, "repo"), 60);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = (
        await world.call<AgentResults["create"]>("agents", "create", {
          name: "Far",
          runtime: "claude",
          machineId: host.machineId,
        })
      ).agent;
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Long",
            description: "Take your time.",
            assignee: far.id,
          },
        ],
      });
      const task = expectPresent(made.tasks[0]);
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = expectPresent(
        expectPresent(runOf(world, task.id)).session_id,
      );
      await world.follow(`sessions.${sessionId}`);
      // The host stops under the run four times, a few pieces apart, and starts again on the same
      // directory each time: the connection comes back, and the run is taken up where the
      // transcript stands.
      for (const at of [4, 14, 24, 34]) {
        await until(
          () => pieces(world, sessionId).length >= at,
          `piece ${at}`,
          30_000,
        );
        expect(runOf(world, task.id)?.status).toBe("running");
        await world.halt();
        world = await lab.again();
        await standing(world, host.id, "connected");
        await world.follow(`sessions.${sessionId}`);
      }
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({
        error: null,
        reported: 1,
        session_id: sessionId,
      });
      /** What the store holds of the session: the pieces it says, in the order they were written. */
      const saidPieces = (): number[] =>
        world.host.store
          .readAll(
            rowOf({ message: sqlText }),
            "SELECT message FROM session_entry WHERE session_id = ? ORDER BY seq",
            sessionId,
          )
          .map((row) => JSON.parse(row.message) as { content?: unknown })
          .flatMap((row) =>
            Array.isArray(row.content)
              ? row.content.map((block) =>
                  (block as { type: string; text?: string }).type === "text"
                    ? ((block as { text?: string }).text ?? "")
                    : "",
                )
              : [],
          )
          .join("")
          .match(/piece (\d+)\/60/gu)
          ?.map((one) => Number(one.slice(6, -3))) ?? [];
      await until(
        () => saidPieces().length === 60,
        `every piece in the store (it holds ${saidPieces().length})`,
        30_000,
      );
      expect(saidPieces()).toEqual(
        Array.from({ length: 60 }, (_value, at) => at + 1),
      );
      // The task is in review as soon as the runtime called finish_task, before its turn is over;
      // what it says after that is folded all the same, to the turn's end.
      await until(
        () =>
          world.host.store.readValue(
            sqlText,
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      await until(
        () =>
          world.host.store
            .readAll(
              rowOf({ message: sqlText }),
              "SELECT message FROM session_entry WHERE session_id = ? ORDER BY seq",
              sessionId,
            )
            .some((row) => row.message.includes("The tool said:")),
        "what the runtime said after the call, in the store",
        30_000,
      );
      await until(
        () => world.core(sessionId)?.running === false,
        "the turn to be over on the page",
        10_000,
      );
    } finally {
      await close();
    }
  });
});
