/*
 * Agents, conversations and tasks on an SSH machine, as the fake `ssh` of `sshyard.ts` stands for
 * one (the third phase's fourth step): an agent made on the machine, with its directory there; a
 * conversation in the machine's project, its reply read from the machine's session; a task run in
 * a worktree made there, reporting through the bridge; a run that goes on while the host is down
 * and is taken up by the host that starts after; a disconnect that interrupts nothing, with
 * the session ended from the page at last; an agent of the machine kept to the one chat of its
 * project where its turn goes on there, through such a disconnect, and let go when that turn is
 * ended there; another session of the machine ending, which ends
 * nothing of a run that goes on there; and a session ended from the page, its turn stopped as a
 * Stop does and not failed; a task's branch named with the project's mark when the first name is
 * another task's on the machine; and what git said of a worktree in the SSH host's Details.
 *
 * The program runs on the "host" for real, under the scratch home, and its sessions run the
 * scripted CLI (`apps/remote/test/fixtures/`), never a real one. The machine's inventory is not
 * asked here (it would run every CLI's `--version` on this computer): that is asked of a real one,
 * on a machine that has none (`ssh.remote.lab.test.ts`).
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  AgentResults,
  AgentView,
  ConversationResults,
  HistoryResult,
  ProjectResults,
  SshHostResults,
  TaskResults,
} from "@yuki/client-contracts";
import { offered } from "@yuki/runtimes";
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
import { reads } from "./sentence";
import { anotherBuild, type Plan, repository, usual, yard } from "./sshyard";
import { assert, describe, expect, it } from "vitest";

interface Run {
  status: string;
  error: string | null;
  session_id: string | null;
  reported: number;
}

/** The newest run of a task, as the host keeps it. */
const runOf = (world: World, taskId: string): Run | undefined =>
  world.host.store.get(
    "SELECT status, error, session_id, reported FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
    taskId,
  ) as Run | undefined;

/** Wait until the newest run of a task has a status, and give it. */
const runIs = async (
  world: World,
  taskId: string,
  status: string,
): Promise<Run> => {
  await until(
    () => runOf(world, taskId)?.status === status,
    `the run of the task to be ${status} (it reads ${runOf(world, taskId)?.status}: ${runOf(world, taskId)?.error ?? ""})`,
    60_000,
  );
  return runOf(world, taskId)!;
};

// The scripted CLI ends with a tool call and no final text. When the host
// is offline the report cannot arrive. ADR-0002 forbids a second automatic turn.
async function expectMissedReport(
  world: World,
  taskId: string,
  sessionId: string,
) {
  expect(await runIs(world, taskId, "failed")).toMatchObject({
    error: "The run ended without a reply or a task report.",
    reported: 0,
    session_id: sessionId,
  });
  expect(
    world.host.store.value<string>(
      "SELECT status FROM task WHERE id = ?",
      taskId,
    ),
  ).toBe("in_progress");
}

/** An agent on the machine, as a page makes one. */
const farAgent = async (
  world: World,
  machineId: string,
  name = "Far",
): Promise<AgentView> =>
  (
    await world.call<AgentResults["create"]>("agents", "create", {
      name,
      runtime: "scripted",
      machineId,
    })
  ).agent;

/** What a message's text blocks say. */
const saidOf = (message: unknown): string => {
  const content = (message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content)
    ? content
        .map((block: { type: string; text?: string }) =>
          block.type === "text" ? (block.text ?? "") : "",
        )
        .join("")
    : "";
};

/** What a followed session says: its rows, and the message being written (in its core). */
const textOf = (world: World, sessionId: string): string =>
  [
    ...world.transcript(sessionId).map((row) => saidOf(row.message)),
    saidOf(world.core(sessionId)?.streaming),
  ].join("\n");

/** The pieces the scripted CLI said so far, in the order they were read. */
const pieces = (world: World, sessionId: string): number[] =>
  [...textOf(world, sessionId).matchAll(/piece (\d+)\/\d+/g)].map((one) =>
    Number(one[1]),
  );

const sessionsOf = (world: World, hostId: string) =>
  world
    .call<SshHostResults["sessions"]>("sshHosts", "sessions", { hostId })
    .then((one) => one.sessions);

/** What the machine calls a session of the host's, by the host's id of it. */
const nativeOf = (world: World, sessionId: string): string =>
  world.host.store.value<string>(
    "SELECT native_id FROM session WHERE id = ?",
    sessionId,
  )!;

/** Wait until the machine no longer has the session live. */
const goneFrom = async (
  world: World,
  hostId: string,
  native: string,
): Promise<void> => {
  for (const end = Date.now() + 15_000; ; ) {
    const one = (await sessionsOf(world, hostId)).find(
      (it) => it.sessionId === native,
    );
    if (one === undefined || !one.live) return;
    if (Date.now() > end)
      throw new Error(`the session ${native} is live on the machine still`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
};

/** What a turn ended by the machine's word of a session's end says, and must not, here. */
const ENDED_THERE = /stopped before this reply finished|ended on the machine/;

/** Wait until a host's connection is in a status, on a host that is up. */
const standing = (
  world: World,
  hostId: string,
  status: string,
): Promise<void> =>
  until(
    () =>
      world.sshHosts().find((one) => one.id === hostId)?.connection?.status ===
      status,
    `the connection to be ${status}`,
  );

/**
 * Make the scripted CLI's turns long, from a file in the repository the worktree checks out (so
 * `more`, the CLI's other knobs, reach a run in a worktree as well).
 */
const longTurns = (
  repo: string,
  count: number,
  more: Record<string, unknown> = {},
): void => {
  writeFileSync(
    join(repo, ".yuki-script-cli.json"),
    JSON.stringify({ TICK_MS: 150, COUNT: count, ...more }),
  );
  for (const args of [
    ["add", "."],
    ["commit", "--quiet", "-m", "Knobs"],
  ])
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=Tests",
      "-c",
      "user.email=tests@example.invalid",
      ...args,
    ]);
};

/** The lab's fake `claude` on the "host's" PATH: through oar's own Claude adapter, which keeps a session's id when the conversation is resumed. */
const fakeClaude = (lab: {
  dir: string;
  ssh: { plan(next: Plan): void };
}): void => {
  const bin = join(lab.dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "claude"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(
      import.meta.dirname,
      "..",
      "..",
      "remote",
      "test",
      "fixtures",
      "fake-claude.mjs",
    )}" "$@"\n`,
    { mode: 0o755 },
  );
  lab.ssh.plan({ path: `${bin}:${process.env.PATH}` });
};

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
      const { conversation } = await world.freeChat();
      await world.call("conversations", "setGlobalLeader", {
        conversationId: conversation.id,
      });
      await world.call("conversations", "setMemory", {
        enabled: true,
        provider: "mastra",
        agentId: agent.id,
      });
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      const message = await world.send({
        conversationId: conversation.id,
        text: "Use Chinese for reports",
      });
      const [reply] = message.replies;
      assert.isDefined(reply);
      await world.settled(conversation.id, reply.id, "done");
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
        sent.replies[0]!.id,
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
      const set = (agentId: string | null, previousAgentId: string) =>
        world.call("projects", "setRuntime", {
          projectId: project.id,
          agentId,
          previousAgentId,
        });
      await refused(set(local.id, local.id), "agent_other_machine");
      const named = (
        await world.call<AgentResults["create"]>("agents", "create", {
          name: "Remote specialist",
          runtime: "scripted",
          machineId: host.machineId,
        })
      ).agent;
      const here = await world.agent("Local specialist");
      await refused(set(here.id, local.id), "agent_other_machine");
      const far = (await resolve("scripted", host.machineId)).agent;
      expect(far).toMatchObject({
        machineId: host.machineId,
        runtimeOnly: true,
      });
      expect(await set(far.id, local.id)).toMatchObject({
        project: { followsHome: false, leaderAgentId: far.id },
      });
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await refused(resolve("scripted", host.machineId), "machine_offline");
      await refused(set(named.id, far.id), "machine_offline");
      expect(await set(null, far.id)).toMatchObject({
        project: { followsHome: true, leaderAgentId: local.id },
      });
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
      expect(project.leaderAgentId).toBe(local.id);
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
      await world.settled(chat.id, sent.replies[0]!.id, "done");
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
      expect((await ensure()).globalLeader.agentId).toBe(local.id);
      await world.call("conversations", "setGlobalLeader", {
        conversationId: null,
      });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      expect((await ensure(far.id)).globalLeader.agentId).toBe(far.id);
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
      const row = await world.settled(conversation.id, replies[0]!.id, "done");
      expect(row.text).toContain("piece 8/8");
      const session = await world.session(conversation.id, far.id);
      expect(world.core(session)).toMatchObject({ cwd: project.path });
      expect(world.transcript(session).map((one) => one.message.role)).toEqual([
        "user",
        "assistant",
      ]);
      // The machine's session, as the page lists them: the host's own, by its record, which
      // says too whose it is (the agent's) and what it is for (the conversation's).
      const native = world.host.store.value<string>(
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
      const task = made.tasks[0]!;
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      expect(run.session_id).not.toBeNull();
      await until(
        () =>
          world.host.store.value<string>(
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      const worktree = world.host.store.value<string>(
        "SELECT worktree_path FROM task WHERE id = ?",
        task.id,
      );
      expect(worktree).toBe(
        join(lab.home, ".yuki-remote", "worktrees", "task-1"),
      );
      expect(existsSync(worktree!)).toBe(true);
      await world.follow(`sessions.${run.session_id!}`);
      await until(
        () => pieces(world, run.session_id!).length === 8,
        "the whole turn on the page",
        10_000,
      );
      expect(pieces(world, run.session_id!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(textOf(world, run.session_id!)).toContain(
        "Task #1 is now [in_review]",
      );
      // The conversation's session and the task's are both on the machine, and each says
      // whose it is and what it is for: the task's run is the task's.
      const after = await sessionsOf(world, host.id);
      expect(after).toHaveLength(2);
      expect(after.map((one) => one.hostId).sort()).toEqual(
        [session, run.session_id!].sort(),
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

  it("makes a worktree in each remote directory of a task, and takes each away there", async () => {
    const lab = await yard({ runs: true }, (home) => {
      usual(home);
      repository(join(home, "api"));
    });
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project: web } = await addProject(host.machineId, "~/repo");
      // A second directory of the same project, on the machine.
      const { directory: api } = await world.call<
        ProjectResults["addDirectory"]
      >("projects", "addDirectory", {
        projectId: web.id,
        path: "~/api",
        machineId: host.machineId,
      });
      const far = await farAgent(world, host.machineId);
      const conversation = await world.workerChat(web.id, far.id);
      const sent = await world.send({
        conversationId: conversation.id,
        text: "Which repositories are linked?",
      });
      await world.settled(conversation.id, sent.replies[0]!.id, "done");
      const cwd = world.core(await world.session(conversation.id, far.id))!
        .cwd!;
      expect(dirname(cwd)).toBe(join(lab.home, ".yuki-remote", "projects"));
      expect(realpathSync(join(cwd, "repo"))).toBe(realpathSync(web.path));
      expect(realpathSync(join(cwd, "api"))).toBe(realpathSync(api.path));
      expect(existsSync(join(world.dataDir, "projects"))).toBe(false);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        conversationId: conversation.id,
        tasks: [{ title: "Both", assignee: far.id }],
      });
      const task = made.tasks[0]!;
      const at = (directoryId: string) =>
        join(
          lab.home,
          ".yuki-remote",
          "worktrees",
          directoryId === web.primaryDirectoryId
            ? "task-1"
            : `task-1-${directoryId.replaceAll("-", "").slice(0, 8)}`,
        );
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      // One worktree on the machine a directory, the first at task-1, and the session
      // is the first directory's.
      expect(run.session_id).not.toBeNull();
      expect(
        world.host.store.value<string | null>(
          "SELECT workspace FROM task_run WHERE task_id = ?",
          task.id,
        ),
      ).toBe(at(web.primaryDirectoryId!));
      expect(existsSync(at(web.primaryDirectoryId!))).toBe(true);
      expect(existsSync(at(api.id))).toBe(true);
      expect(
        world.host.store.all(
          "SELECT directory_id, path, branch FROM task_workspace WHERE task_id = ? ORDER BY position",
          task.id,
        ),
      ).toEqual([
        {
          directory_id: web.primaryDirectoryId,
          path: at(web.primaryDirectoryId!),
          branch: "yuki/task-1",
        },
        {
          directory_id: api.id,
          path: at(api.id),
          branch: "yuki/task-1",
        },
      ]);
      // Finished: the remote program is asked for both, and both go.
      await world.call("tasks", "update", { taskId: task.id, status: "done" });
      // Each is taken away by a call of its own, and the task's row is set right as each
      // answers: the machine can be done with both a moment before the second is written here.
      await until(
        () =>
          !existsSync(at(web.primaryDirectoryId!)) &&
          !existsSync(at(api.id)) &&
          world.host.store.value<number>(
            "SELECT COUNT(*) FROM task_workspace WHERE task_id = ? AND path IS NOT NULL",
            task.id,
          ) === 0,
        "both worktrees to be taken away on the machine, and said so here",
      );
      expect(
        world.host.store.all(
          "SELECT path FROM task_workspace WHERE task_id = ? ORDER BY position",
          task.id,
        ),
      ).toEqual([{ path: null }, { path: null }]);
    } finally {
      await close();
    }
  });

  it("is told of a record too large to come over the connection: it is left out there, the run goes on to its end, and the page has the rest", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject } = lab;
    try {
      // The CLI's second piece alone makes a record over 4 MiB.
      longTurns(join(lab.home, "repo"), 4, { BIG_BYTES: 3 * 1024 * 1024 });
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Big", description: "Say a lot.", assignee: far.id }],
      });
      const task = made.tasks[0]!;
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = runOf(world, task.id)!.session_id!;
      await world.follow(`sessions.${sessionId}`);
      // Where before, nothing after that record ever came: the run went on "working" with no
      // end and no word, and the machine's stream stayed stuck.
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      await until(
        () => pieces(world, sessionId).length >= 3,
        "the turn's other pieces on the page",
        20_000,
      );
      expect(pieces(world, sessionId)).toEqual([1, 3, 4]);
      expect(textOf(world, sessionId)).not.toContain("xxxxxxxxxx");
      await until(
        () =>
          world.host.store.value<string>(
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      // Said in the Details of the host; and the record in its place was taken as any record is.
      const log = (await lab.details(host.id)).log;
      expect(log).toContain("was too large to come over the connection");
      expect(log).not.toContain("a handler of session.record threw");
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
    }
  });

  it("reads a run on through the connection's death, and through the host's own restart, to its end", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject } = lab;
    let next: World | undefined;
    try {
      // A turn of the scripted CLI that outlasts a reconnection and a restart.
      longTurns(join(lab.home, "repo"), 100);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          { title: "Long", description: "Take your time.", assignee: far.id },
        ],
      });
      const task = made.tasks[0]!;
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = runOf(world, task.id)!.session_id!;
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 3,
        "the first pieces",
        20_000,
      );

      // The connection dies: the session is the machine's, and the transcript goes on without a gap.
      lab.ssh.drop();
      await lab.standing(host.id, "reconnecting");
      await lab.standing(host.id, "connected");
      await until(
        () => pieces(world, sessionId).length >= 12,
        "pieces after the reconnection",
        20_000,
      );
      expect(runOf(world, task.id)?.status).toBe("running");

      // The host stops under the run, and starts again on the same directory: the connection the
      // user asked for is brought up again, the run is taken up from where the transcript stood,
      // and it ends as the run it was.
      const before = pieces(world, sessionId);
      const chat = world.host.product.tasks.board.detail(task.id)!
        .executionConversationId!;
      await world.follow(`conversations.${chat}`);
      const reply = world.timeline(chat).find((row) => row.data.taskRunId)!;
      expect(reply.status).toBe("working");
      await world.halt();
      next = await lab.again();
      await standing(next, host.id, "connected");
      await next.follow(`sessions.${sessionId}`);
      const run = await runIs(next, task.id, "completed");
      expect(run).toMatchObject({
        error: null,
        reported: 1,
        session_id: sessionId,
      });
      // The page's view of a session is paced: it has the whole turn a moment after the run ended.
      await until(
        () => pieces(next!, sessionId).length === 100,
        "the whole turn on the page",
        10_000,
      );
      const read = pieces(next, sessionId);
      expect(read).toEqual(Array.from({ length: 100 }, (_value, at) => at + 1));
      expect(read.slice(0, before.length)).toEqual(before);
      await next.follow(`conversations.${chat}`);
      const replies = next
        .timeline(chat)
        .filter((row) => row.data.taskRunId === reply.data.taskRunId);
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({
        id: reply.id,
        status: "done",
        data: { runFrom: reply.data.runFrom },
      });
      // The folded page and the full log must both retain all public text.
      expect(replies[0]!.data.processDeferred).toBe(true);
      const details = await next.call<HistoryResult>(
        "conversations",
        "history",
        {
          conversationId: chat,
          aroundMessageId: reply.id,
          limit: 1,
          includeProcess: true,
        },
      );
      const full = details.messages.find((one) => one.id === reply.id)!;
      for (const row of [replies[0]!, full]) {
        const transcript = JSON.stringify([row.data.process, row.text]);
        expect(
          [...transcript.matchAll(/piece (\d+)\/100/g)].map((match) =>
            Number(match[1]),
          ),
        ).toEqual(read);
      }

      await until(
        () =>
          next!.host.store.value<string>(
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      expect(
        (await sessionsOf(next, host.id)).map((one) => one.hostId),
      ).toEqual([sessionId]);
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  /** Whether a process is still there. */
  const living = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("with the host stopped, lets a session that is only open go in time, keeps the run's session to its turn's end and what it said until the host is back, and the run ends as the run it was", async () => {
    const lab = await yard(
      { runs: true, idleMs: 1_000, unattendedMs: 1_500 },
      usual,
    );
    const { world, addProject } = lab;
    let next: World | undefined;
    try {
      // A turn of the scripted CLI that outlasts the host's stop.
      longTurns(join(lab.home, "repo"), 100);
      const { host } = await lab.lab();
      const ssh = world.host.ssh;
      const said: {
        sessionId: string;
        record: { body?: { native?: Record<string, unknown> } };
      }[] = [];
      ssh.watch(host.machineId, (method, params) => {
        if (method === "session.record")
          said.push(params as (typeof said)[number]);
      });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      // Another session on that machine, only open: a conversation's, never asked for a turn.
      const idle = await ssh.requireProgram(host.machineId).startSession(
        {
          hostId: "idle-1",
          runtimeId: "scripted",
          installation: {
            kind: "available",
            via: "executable",
            command: process.execPath,
            version: "0.0.0-test",
          },
          options: { cwd: lab.home },
        },
        30_000,
      );
      await until(
        () =>
          said.some(
            (one) =>
              one.sessionId === idle.sessionId &&
              one.record.body?.native?.pid !== undefined,
          ),
        "the CLI of the session only open",
      );
      const idleCli = said.find(
        (one) =>
          one.sessionId === idle.sessionId &&
          one.record.body?.native?.pid !== undefined,
      )!.record.body!.native!.pid as number;
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          { title: "Long", description: "Take your time.", assignee: far.id },
        ],
      });
      const task = made.tasks[0]!;
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = runOf(world, task.id)!.session_id!;
      const native = nativeOf(world, sessionId);
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 3,
        "the first pieces",
        20_000,
      );
      const root = join(lab.home, ".yuki-remote");
      const letGoOf = (id: string): string[] =>
        readFileSync(join(root, "logs", "daemon.log"), "utf8")
          .split("\n")
          .filter(
            (line) =>
              line.includes("let go: open") &&
              line.includes(`"sessionId":"${id}"`),
          );

      // The host stops under the run, as Ctrl-C or a closed terminal stops it: nothing of the
      // host is connected from here on.
      await world.halt();
      // In time the session only open is let go, its CLI with it, where before it waited for
      // good. The run's is not touched: its turn goes on.
      await until(
        () => !living(idleCli),
        "the session only open to be let go",
        15_000,
      );
      expect(letGoOf(idle.sessionId)).toHaveLength(1);
      expect(letGoOf(native)).toEqual([]);
      expect(existsSync(join(root, "run", "agent-1.pid"))).toBe(true);
      // The turn ends, and still nobody comes: let go then. What it said in the turn was read by
      // nobody: the program keeps it, past its idle time, for the host that comes back.
      await until(
        () => letGoOf(native).length > 0,
        "the run's session to be let go after its turn",
        60_000,
      );
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(existsSync(join(root, "run", "agent-1.pid"))).toBe(true);
      // The host starts again on the same directory: the connection comes up by itself, what the
      // turn said is read into the transcript, and the run ends as the run it was.
      next = await lab.again();
      await standing(next, host.id, "connected");
      await next.follow(`sessions.${sessionId}`);
      await expectMissedReport(next, task.id, sessionId);
      // The whole turn is in the transcript from its first piece, read from what the machine kept.
      await until(
        () => pieces(next!, sessionId).length >= 100,
        "the whole turn on the page",
        10_000,
      );
      expect(pieces(next, sessionId).slice(0, 100)).toEqual(
        Array.from({ length: 100 }, (_value, at) => at + 1),
      );
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  it("reads into the transcript the turn that ended on the machine while the host was stopped, and the run goes on from it", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject } = lab;
    let next: World | undefined;
    try {
      // A turn shorter than the host's stop.
      longTurns(join(lab.home, "repo"), 8);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "Short", description: "Be quick.", assignee: far.id }],
      });
      const task = made.tasks[0]!;
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = runOf(world, task.id)!.session_id!;
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 1,
        "the first piece",
        20_000,
      );
      // The host stops under the turn. It ends there with the session left open: nobody is away
      // for long, and a session with nothing under way stays.
      await world.halt();
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      // The host starts again: the turn that went on there is read into the transcript, where
      // before it was passed over, and is the run's; its report could not reach the host that was
      // not there. The host must not start another turn to ask for it.
      next = await lab.again();
      await standing(next, host.id, "connected");
      await next.follow(`sessions.${sessionId}`);
      await expectMissedReport(next, task.id, sessionId);
      await until(
        () => pieces(next!, sessionId).length >= 8,
        "the recovered turn on the page",
        10_000,
      );
      expect(pieces(next, sessionId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
    }
  });

  it("keeps a program of another build for what a session said that no host has read, until it is read, and takes its place at the next connection", async () => {
    const builds = await anotherBuild();
    const lab = await yard(
      {
        runs: true,
        bundle: builds.bundle,
        idleMs: 60_000,
        unattendedMs: 1_500,
      },
      usual,
    );
    const { world, addProject } = lab;
    let next: World | undefined;
    try {
      longTurns(join(lab.home, "repo"), 20);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          { title: "Kept", description: "Take your time.", assignee: far.id },
        ],
      });
      const task = made.tasks[0]!;
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = runOf(world, task.id)!.session_id!;
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 2,
        "the first pieces",
        20_000,
      );
      // The host stops under the turn. The turn ends there, and with no host connected for the
      // time given the session is let go; what it said after the host stopped is kept there,
      // read by nobody.
      await world.halt();
      const daemonLog = (): string =>
        readFileSync(
          join(lab.home, ".yuki-remote", "logs", "daemon.log"),
          "utf8",
        );
      await until(
        () => daemonLog().includes("let go: open"),
        "the session to be let go on the machine",
        30_000,
      );
      // The host starts again with another build to put there. The one running is kept for what
      // no host has read, and reads it now, and the run ends as the run it was.
      next = await lab.again();
      await standing(next, host.id, "connected");
      const connection = () =>
        next!.sshHosts().find((one) => one.id === host.id)!.connection!;
      expect(connection()).toMatchObject({
        remote: { version: builds.first.sha256 },
        program: { status: "update-pending", failure: null },
      });
      expect(
        (
          await next.call<SshHostResults["details"]>("sshHosts", "details", {
            hostId: host.id,
          })
        ).log,
      ).toContain(
        "the remote program there is another build with what a session said that no host has read yet: it is kept until it is read, and this build takes its place at the next connection",
      );
      await next.follow(`sessions.${sessionId}`);
      await expectMissedReport(next, task.id, sessionId);
      expect(pieces(next, sessionId).slice(0, 20)).toEqual(
        Array.from({ length: 20 }, (_value, at) => at + 1),
      );
      // Read now, and nothing under way: no new turn was started, so the
      // next connection puts the new build in its place at once, letting that session go.
      await next.call("sshHosts", "disconnect", { hostId: host.id });
      await next.call("sshHosts", "connect", { hostId: host.id });
      await standing(next, host.id, "connected");
      expect(connection()).toMatchObject({
        remote: { version: builds.another.sha256 },
        program: { status: "running", failure: null },
      });
    } finally {
      await next?.stop();
      await lab.stopDaemon();
      rmSync(lab.dir, { recursive: true, force: true });
      builds.close();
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
      const task = made.tasks[0]!;
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = runOf(world, task.id)!.session_id!;
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 3,
        "the first pieces",
        20_000,
      );
      const native = world.host.store.value<string>(
        "SELECT native_id FROM session WHERE id = ?",
        sessionId,
      )!;

      // Taken down by the user: the program keeps running there, the turn goes on, and the run is
      // still a run.
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await new Promise((resolve) => setTimeout(resolve, 500));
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
      expect(reads(run.error!)).toBe(true);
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
      const reply = working.replies[0]!;
      await world.settled(main.id, reply.id, "working");
      const session = await world.session(main.id, far.id);
      await until(
        () => pieces(world, session).length >= 3,
        "the first pieces",
        20_000,
      );
      const native = nativeOf(world, session);

      // The link is taken down by the user: the turn goes on there, and the agent is still held
      // where its reply is in flight. Nothing is taken for it while the machine is away.
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      const statusOf = () =>
        world.timeline(main.id).find((row) => row.id === reply.id)?.status;
      expect(statusOf()).toBe("working");
      expect(engine.busyAnywhere(project.id, far.id)).toMatchObject({
        conversationId: main.id,
      });
      await refused(
        world.send({
          conversationId: side.id,
          mentions: [far.id],
          text: "From the side.",
        }),
        "machine_offline",
      );

      // Connected again, the turn is still going on there: the agent is still the first chat's,
      // and the other chat's message is refused, as one to an agent at work elsewhere is.
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      expect(statusOf()).toBe("working");
      await refused(
        world.send({
          conversationId: side.id,
          mentions: [far.id],
          text: "From the side.",
        }),
        "agent_busy",
      );
      expect(world.timeline(side.id)).toEqual([]);

      // The turn ended from the machine's page: its reply ends, and the agent is let go. The
      // other chat's message is taken then, and the agent is that chat's from then on.
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: native,
      });
      await until(
        () => statusOf() === "stopped",
        `the reply to be stopped (it reads ${statusOf()})`,
        30_000,
      );
      expect(engine.busyAnywhere(project.id, far.id)).toBeUndefined();
      const next = await world.send({
        conversationId: side.id,
        mentions: [far.id],
        text: "From the side.",
      });
      expect(next.replies).toHaveLength(1);
      const taken = next.replies[0]!;
      await until(
        () => world.row(side.id, taken.id)?.status === "working",
        `the other chat's turn to begin (it reads ${world.row(side.id, taken.id)?.status})`,
        60_000,
      );
      expect(engine.busyAnywhere(project.id, far.id)).toMatchObject({
        conversationId: side.id,
      });
    } finally {
      await close();
    }
  });

  it("ends nothing of a run by another session of the machine ending, and the run reads to its end", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      // A conversation on the machine, with the short turns; its session stays there, idle.
      const chat = await world.workerChat(project.id, far.id);
      const { replies } = await world.send({
        conversationId: chat.id,
        text: "Say hello from over there.",
      });
      await world.settled(chat.id, replies[0]!.id, "done");
      const chatNative = nativeOf(world, await world.session(chat.id, far.id));
      // A task whose turn is long, and going, in a session of its own.
      longTurns(join(lab.home, "repo"), 160);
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
      const task = tasks[0]!;
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = runOf(world, task.id)!.session_id!;
      await world.follow(`sessions.${sessionId}`);
      await until(
        () => pieces(world, sessionId).length >= 3,
        "the first pieces",
        20_000,
      );
      // The conversation's session is ended, as one is from the host's Details: the machine says
      // that one is over, and the run's session is another one.
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: chatNative,
      });
      await goneFrom(world, host.id, chatNative);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(runOf(world, task.id)?.status).toBe("running");
      // Its turn says on to its end: the run is the run it was, with nothing of a failure in it.
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, session_id: sessionId });
      await until(
        () => pieces(world, sessionId).length === 160,
        "the whole turn",
        10_000,
      );
      expect(pieces(world, sessionId)).toEqual(
        Array.from({ length: 160 }, (_value, at) => at + 1),
      );
      expect(textOf(world, sessionId)).not.toMatch(ENDED_THERE);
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
        replies[0]!.id,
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
      const task = tasks[0]!;
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const runSession = runOf(world, task.id)!.session_id!;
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

  it("reads a stream begun again on the machine from its first record: a conversation's session ended there goes on in its next turn, with the program replaced meanwhile and the connection going under the turn", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      // The fake `claude` through oar's own Claude adapter: a conversation opened where it left
      // off is opened under the same session id on the machine, and numbered from 0 again.
      fakeClaude(lab);
      const trace = join(lab.dir, "leader-args");
      longTurns(join(lab.home, "repo"), 40, { LOG: trace });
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
      /** The pieces a session's transcript says from its `from`-th row on. */
      const piecesAfter = (sessionId: string, from: number): number[] =>
        [
          ...world
            .transcript(sessionId)
            .slice(from)
            .map((row) => saidOf(row.message))
            .join("\n")
            .matchAll(/piece (\d+)\/\d+/g),
        ].map((one) => Number(one[1]));

      // A conversation's first turn, read to its end.
      const conversation = await world.conversation(project.id, [far.id]);
      const first = await world.send({
        conversationId: conversation.id,
        text: "Say hello from over there.",
      });
      await world.settled(conversation.id, first.replies[0]!.id, "done");
      const session = await world.session(conversation.id, far.id);
      await until(
        () => piecesAfter(session, 0).length === 40,
        "the whole first turn in the transcript",
        20_000,
      );
      const native = nativeOf(world, session);
      expect(await sessionsOf(world, host.id)).toEqual([
        expect.objectContaining({
          sessionId: native,
          hostId: session,
          live: true,
        }),
      ]);
      const before = world.transcript(session).length;

      // The session ends on the machine, as the idle timer ends an idle one after ten minutes,
      // and the program there is replaced (a new build, a machine started again). The next turn
      // opens the conversation where it left off, under the same id there: a new stream, read
      // from its first record.
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: native,
      });
      await goneFrom(world, host.id, native);
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const second = await world.send({
        conversationId: conversation.id,
        text: "Say hello once more from over there.",
      });
      // The connection goes under the turn: the host attaches again where the new stream stands
      // (not past its end, as the old stream's place would be) and reads the turn whole.
      await until(
        () => piecesAfter(session, before).length >= 3,
        "the second turn's first pieces",
        30_000,
      );
      lab.ssh.drop();
      await lab.standing(host.id, "reconnecting");
      await lab.standing(host.id, "connected");
      await world.settled(conversation.id, second.replies[0]!.id, "done");
      await until(
        () => piecesAfter(session, before).length === 40,
        "the whole second turn in the transcript",
        20_000,
      );
      expect(piecesAfter(session, before)).toEqual(
        Array.from({ length: 40 }, (_value, at) => at + 1),
      );
      // Both turns are in the transcript, each as it was asked and as it was answered.
      expect(
        world.transcript(session).filter((row) => row.message.role === "user"),
      ).toEqual([
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.stringContaining("Say hello from over there."),
          }),
        }),
        expect.objectContaining({
          message: expect.objectContaining({
            content: expect.stringContaining(
              "Say hello once more from over there.",
            ),
          }),
        }),
      ]);
      expect(textOf(world, session)).not.toMatch(ENDED_THERE);
      // What the host keeps of the session is the new stream alone, from its first record, and
      // the client's book of it says where that stream stands.
      const mirror = world.host.ssh.runtimes(host.machineId).mirrorOf(native)!;
      const records = mirror.kernel.records();
      expect(records.map((one) => one.seq)).toEqual(
        Array.from({ length: records.length }, (_value, at) => at),
      );
      expect(JSON.stringify(records)).toContain("once more");
      expect(
        world.host.ssh.program(host.machineId)!.sessions.get(native),
      ).toMatchObject({
        hostId: session,
        dead: false,
        lastSeq: mirror.lastSeq,
      });

      // Nothing of it was a failure: not in the host's log, not in the host's Details.
      expect(world.logs.join("\n")).not.toMatch(
        /records did not come|past the end/,
      );
      const details = await lab.details(host.id);
      expect(details.host.connection).toMatchObject({
        status: "connected",
        program: { status: "running" },
      });
      expect(details.log).not.toMatch(
        /past the end|records did not come|\(error\)|connection failed/,
      );
      const launches = readFileSync(trace, "utf8")
        .split("\n")
        .filter((line) => line.includes("start {") && line.includes('"-p"'));
      expect(launches.length).toBeGreaterThanOrEqual(2);
      // A chat of a project is never a Leader's: its turns run with the ordinary run of the
      // tools, not the read-only restrictions of the door.
      for (const line of launches) {
        expect(line).toContain("--dangerously-skip-permissions");
        expect(line).not.toContain("--restricted");
        expect(line).not.toContain("--strict-mcp-config");
      }
    } finally {
      await close();
    }
  });

  it("reads a task's stream begun again the same way: its session ended on the machine, the run a comment wakes goes on in it, with the host's tools over its bridge again, and reports", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      // The fake `claude` through oar's own Claude adapter, in a task's session opened with the
      // host's tools over MCP.
      fakeClaude(lab);
      longTurns(join(lab.home, "repo"), 40, { RESUME_NOTIFICATION: true });
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = (
        await world.call<AgentResults["create"]>("agents", "create", {
          name: "Again",
          runtime: "claude",
          machineId: host.machineId,
        })
      ).agent;
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Again",
            description: "Say hi, then call finish_task with a summary.",
            assignee: far.id,
          },
        ],
      });
      const task = made.tasks[0]!;
      const run = await runIs(world, task.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      await until(
        () =>
          world.host.store.value<string>(
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      const runSession = run.session_id!;
      await world.follow(`sessions.${runSession}`);
      await until(
        () => textOf(world, runSession).includes("The tool said:"),
        "the first run's whole turn on the page",
        10_000,
      );
      const rows = world.transcript(runSession).length;
      const runNative = nativeOf(world, runSession);

      // The session ends on the machine, as the idle timer ends an idle one after ten minutes.
      // The comment wakes a run in the same session: opened where it left off, under the same
      // id there, with the host's tools again.
      await world.call("sshHosts", "stopSession", {
        hostId: host.id,
        sessionId: runNative,
      });
      await goneFrom(world, host.id, runNative);
      await world.sendTask(task.id, {
        text: "Say hi once more, then call finish_task again with a summary.",
      });
      await until(
        () =>
          world.host.store.value<number>(
            "SELECT COUNT(*) FROM task_run WHERE task_id = ? AND status IN ('completed', 'failed')",
            task.id,
          ) === 2,
        "the continuation run to complete",
        90_000,
      );
      expect(runOf(world, task.id)).toMatchObject({
        status: "completed",
        reported: 1,
      });
      await until(
        () =>
          world.host.store.value<string>(
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review again",
      );
      await until(
        () => textOf(world, runSession).split("The tool said:").length === 3,
        "the continuation's words in the task's transcript",
        10_000,
      );
      expect(world.transcript(runSession).length).toBeGreaterThan(rows + 1);
      expect(textOf(world, runSession)).not.toMatch(ENDED_THERE);
      // The stream the host keeps of the session is the new one, from its first record.
      const records = world.host.ssh
        .runtimes(host.machineId)
        .mirrorOf(runNative)!
        .kernel.records();
      expect(records.map((one) => one.seq)).toEqual(
        Array.from({ length: records.length }, (_value, at) => at),
      );
      expect(JSON.stringify(records)).toContain("once more");
      expect(JSON.stringify(records)).toContain("input_queued");
      // Nothing of it was a failure: not in the host's log, not in the host's Details, and no
      // MCP server of the CLI's was turned away from its bridge on the machine.
      expect(world.logs.join("\n")).not.toMatch(
        /records did not come|past the end/,
      );
      const details = await lab.details(host.id);
      expect(details.host.connection).toMatchObject({
        status: "connected",
        program: { status: "running" },
      });
      expect(details.log).not.toMatch(
        /past the end|records did not come|\(error\)|connection failed/,
      );
      expect(
        readFileSync(
          join(lab.home, ".yuki-remote", "logs", "daemon.log"),
          "utf8",
        ),
      ).not.toContain("shim asked for an unknown bridge");
    } finally {
      await close();
    }
  });

  it("names a task's branch on the machine as it is named here when the first name is another's, and puts what git said of a worktree in the host's Details", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      // Another project's task of the same number, as another host leaves one on a repository
      // it shares: a worktree of the machine's repository on the name that would be this task's.
      const other = join(
        lab.home,
        ".yuki-remote",
        "worktrees",
        "another-project",
        "task-1",
      );
      mkdirSync(dirname(other), { recursive: true });
      execFileSync("git", [
        "-C",
        join(lab.home, "repo"),
        "worktree",
        "add",
        "-b",
        "yuki/task-1",
        other,
      ]);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "First", description: "Greet.", assignee: far.id }],
        },
      );
      const task = tasks[0]!;
      await runIs(world, task.id, "completed");
      // The next of its names, with the directory's mark in it; the worktree where it always is.
      const marked = `yuki/task-1-${project.primaryDirectoryId!.replaceAll("-", "").slice(0, 8)}`;
      expect(
        world.host.store.value<string>(
          "SELECT worktree_branch FROM task WHERE id = ?",
          task.id,
        ),
      ).toBe(marked);
      expect(
        existsSync(join(lab.home, ".yuki-remote", "worktrees", "task-1")),
      ).toBe(true);
      // The other's is left as it was.
      expect(
        execFileSync("git", ["-C", other, "status", "--porcelain"], {
          encoding: "utf8",
        }),
      ).toBe("");
      expect((await lab.details(host.id)).log).not.toMatch(/could not be made/);
      // What a worktree starts at and the repository has not: the run fails in a sentence that
      // says so and reads, and git's words are in the SSH host's Details.
      const made = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Named",
            description: "Greet.",
            assignee: far.id,
            base: "no-such-branch",
          },
        ],
      });
      const run = await runIs(world, made.tasks[0]!.id, "failed");
      expect(run.error).toBe(
        "The worktree could not be made: what it starts at, no-such-branch, is not in the repository. Git's own words are in the SSH host's Details.",
      );
      expect(reads(run.error!)).toBe(true);
      expect((await lab.details(host.id)).log).toContain(
        "fatal: invalid reference: no-such-branch",
      );
    } finally {
      await close();
    }
  });

  it("waits for a worktree to be made on the machine while it installs what the project needs, past a request's usual wait", async () => {
    // The first task of a lockfile on a machine: the program installs the dependencies there
    // before it answers `worktree.create` (minutes, where a request is waited for a minute here),
    // so the host waits for that one answer as long as an install may take.
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      // The machine's PATH: a package manager that takes longer than the host waits for a request.
      const bin = join(lab.dir, "slow-bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "npm"),
        "#!/bin/sh\nsleep 12\nmkdir -p node_modules/slow\nprintf 'ok\\n' > node_modules/slow/index.js\n",
        { mode: 0o755 },
      );
      lab.ssh.plan({ path: `${bin}:${process.env.PATH}` });
      // A project npm installs.
      const repo = join(lab.home, "repo");
      writeFileSync(join(repo, "package.json"), '{"name":"repo"}\n');
      writeFileSync(join(repo, "package-lock.json"), "{}\n");
      for (const args of [
        ["add", "."],
        ["commit", "--quiet", "-m", "Lockfile"],
      ])
        execFileSync("git", [
          "-C",
          repo,
          "-c",
          "user.name=Tests",
          "-c",
          "user.email=tests@example.invalid",
          ...args,
        ]);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Install", description: "Greet.", assignee: far.id },
          ],
        },
      );
      const run = await runIs(world, tasks[0]!.id, "completed");
      expect(run).toMatchObject({ error: null, reported: 1 });
      // The worktree was made there with what the install left in it.
      expect(
        existsSync(
          join(
            lab.home,
            ".yuki-remote",
            "worktrees",
            "task-1",
            "node_modules",
            "slow",
            "index.js",
          ),
        ),
      ).toBe(true);
    } finally {
      await close();
    }
  });

  it("takes a finished task's worktree away on the machine once the machine is linked, when it was away as the task finished", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);
      const { tasks } = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [{ title: "First", description: "Greet.", assignee: far.id }],
        },
      );
      const task = tasks[0]!;
      await runIs(world, task.id, "completed");
      const worktree = join(lab.home, ".yuki-remote", "worktrees", "task-1");
      expect(existsSync(worktree)).toBe(true);
      // The machine away as the task is finished: nothing can be asked of it, and the worktree
      // stays, its path with the task.
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await world.call("tasks", "update", { taskId: task.id, status: "done" });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(existsSync(worktree)).toBe(true);
      // Nothing is asked of a machine that is away — the rules keep it without a word to it —
      // and the path stays with the task, to be asked for again once it is linked.
      expect(
        world.host.store.value<string>(
          "SELECT worktree_path FROM task WHERE id = ?",
          task.id,
        ),
      ).toBe(worktree);
      // Linked again: taken away, and the task has no path any more (its branch stays). The
      // directory goes before the host is told it went, and the path is cleared when it is told:
      // waited for both, since the directory alone can be gone a moment before.
      const pathOf = () =>
        world.host.store.value<string | null>(
          "SELECT worktree_path FROM task WHERE id = ?",
          task.id,
        );
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      await until(
        () => !existsSync(worktree) && pathOf() === null,
        "the worktree to be taken away, and its path with the task",
        30_000,
      );
      expect(pathOf()).toBeNull();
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
      const task = tasks[0]!;
      const run = await runIs(world, task.id, "completed");
      const session = run.session_id!;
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
        10000,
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
      const task = made.tasks[0]!;
      await until(
        () => runOf(world, task.id)?.session_id != null,
        "the run's session",
      );
      const sessionId = runOf(world, task.id)!.session_id!;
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
          .all<{ message: string }>(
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
          .match(/piece (\d+)\/60/g)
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
          world.host.store.value<string>(
            "SELECT status FROM task WHERE id = ?",
            task.id,
          ) === "in_review",
        "the task to be in review",
      );
      await until(
        () =>
          world.host.store
            .all<{ message: string }>(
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
