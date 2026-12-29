/*
 * End-to-end host integration tests for Task Swarm Mode (ADR-0014):
 * Exercises the real `startHost` -> `registerProduct` -> `assembleProduct` -> `Wire` -> `Engine`
 * -> `Tasks` -> `SwarmService` -> `yuki` MCP server stack with isolated temp directories and
 * scripted runtimes (never `~/.yuki`).
 */
import {
  type ScriptedTurn,
  scriptedRuntime,
} from "./fixtures/oar-free-testing";
import {
  type BoardTaskDetail,
  type ConversationResults,
  type GlobalLeaderView,
  type ProjectResults,
  type SwarmGetResult,
  type SwarmResults,
  type SwarmSummaryView,
  type SwarmSnapshotView,
  type TaskResults,
  type TaskWorkspaceResults,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SWARM_COORDINATOR_SKILL,
  SWARM_TOOLS_INSTRUCTIONS,
} from "../src/swarms";
import { SHIP, hostQuestions } from "./fixtures/user-question";
import { toolsAt, toolsOf } from "./tools";
import { refused, registryOf, runtimeOf, section, until, World } from "./world";

type QuestionAnswer = Awaited<
  ReturnType<ReturnType<typeof hostQuestions>["ask"]>
>;

function expectPresent<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

const ALL_SWARM_TOOL_NAMES = [
  "swarm_add",
  "swarm_post",
  "swarm_read",
  "swarm_wait",
  "swarm_status",
  "swarm_title",
  "swarm_plan",
  "swarm_channel",
  "swarm_kill",
  "swarm_model",
] as const;

const SETTLE_STEP_MS = 5000;
const STALL_STEP_MS = 200_000;
const DAY_MS = 86_400_000;

function expectSnapshot(result: SwarmGetResult): SwarmSnapshotView {
  if ("unchanged" in result) {
    throw new Error("Expected full SwarmSnapshotView, got unchanged");
  }
  if (result.swarm === null) {
    throw new Error("Expected non-null SwarmSnapshotView");
  }
  return result;
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: dir, env });
  mkdirSync(join(dir, "packages", "api"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Swarm Repo\n");
  writeFileSync(
    join(dir, "packages", "api", "index.ts"),
    "export const v = 1;\n",
  );
  execFileSync("git", ["add", "."], { cwd: dir, env });
  execFileSync("git", ["commit", "--quiet", "-m", "initial"], {
    cwd: dir,
    env,
  });
}

function gitCommitFile(dir: string, relPath: string, content: string): string {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  writeFileSync(join(dir, relPath), content);
  execFileSync("git", ["add", relPath], { cwd: dir, env });
  execFileSync("git", ["commit", "--quiet", "-m", `add ${relPath}`], {
    cwd: dir,
    env,
  });
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();
}

async function mcpInfoOf(turn: ScriptedTurn): Promise<{
  readonly names: string[];
  readonly instructions: string;
}> {
  const server = turn.options.mcpServers?.[0];
  if (server === undefined || !("url" in server)) {
    return { names: [], instructions: "" };
  }
  const client = toolsAt(server);
  const init = await client.initialize();
  const names = await client.names();
  return { names, instructions: init.instructions ?? "" };
}

function runtimeWithAsks(
  onTurn: (
    turn: ScriptedTurn,
    ask: (body: unknown) => Promise<QuestionAnswer>,
  ) => Promise<void> | void,
): ReturnType<typeof scriptedRuntime> {
  const asksBySession = new Map<
    string,
    (body: unknown) => Promise<QuestionAnswer>
  >();
  let activeSessionId: string | undefined = undefined;
  const inner = scriptedRuntime({
    id: "claude",
    brand: { name: "Claude Code", icon: null },
    turn: async (turn) => {
      const ask =
        activeSessionId === undefined
          ? undefined
          : asksBySession.get(activeSessionId);
      if (ask === undefined) {
        throw new Error("Missing hostQuestions ask bridge");
      }
      await onTurn(turn, ask);
    },
  });
  const { userQuestions: _uq, ...refusedOptions } =
    inner.refusedSessionOptions ?? {};
  return {
    ...inner,
    refusedSessionOptions: refusedOptions,
    session: async (installation, sessionOptions, context) => {
      const base = await inner.session(installation, sessionOptions, context);
      const wrapped = hostQuestions(base);
      asksBySession.set(base.id, wrapped.ask);
      const origPrompt = wrapped.session.prompt.bind(wrapped.session);
      wrapped.session.prompt = async (promptInput, opts) => {
        activeSessionId = base.id;
        return origPrompt(promptInput, opts);
      };
      return wrapped.session;
    },
  };
}

describe("Task Swarm Mode host end-to-end integration", () => {
  const worlds: World[] = [];

  const track = (world: World): World => {
    worlds.push(world);
    return world;
  };

  afterEach(async () => {
    while (worlds.length > 0) {
      const world = worlds.pop();
      if (world !== undefined) {
        await world.stop();
      }
    }
  });

  it("blocks Swarm in ordinary chats and lets only Global Leader create Swarm tasks (draft + direct) with eager SwarmState and stall gating", async () => {
    let now = Date.UTC(2026, 11, 22, 10, 0, 0);
    const observed: {
      readonly label: string;
      readonly input: string;
      readonly names: string[];
      readonly instructions: string;
    }[] = [];
    let refusedNonLeaderDraft = false;
    const draftResults: {
      backlog?: { text: string; refused: boolean };
      direct?: { text: string; refused: boolean };
    } = {};
    let draftProjectName = "";
    let workerAgentName = "";

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const info = await mcpInfoOf(turn);
        const tools = await toolsOf(turn);
        if (turn.input.includes("Direct Todo Swarm Task")) {
          observed.push({
            label: "swarm-coordinator",
            input: turn.input,
            names: info.names,
            instructions: info.instructions,
          });
          turn.say("Coordinator ready.");
          return;
        }
        if (
          turn.input.includes("TRY_DIRECT_CHAT_SWARM") &&
          tools !== undefined
        ) {
          observed.push({
            label: "project-chat",
            input: turn.input,
            names: info.names,
            instructions: info.instructions,
          });
          const res = await tools.call("draft_task", {
            title: "Illegal swarm from project chat",
            goal: "Should fail",
            acceptance: "Refused",
            execution_mode: "swarm",
          });
          refusedNonLeaderDraft = res.refused;
          turn.say("Attempted draft.");
          return;
        }
        if (turn.input.includes("FREE_CHAT_CHECK")) {
          observed.push({
            label: "free-chat",
            input: turn.input,
            names: info.names,
            instructions: info.instructions,
          });
          turn.say("Free chat ok.");
          return;
        }
        if (
          turn.input.includes("LEADER_DIRECT_TODO_SWARM") &&
          tools !== undefined
        ) {
          draftResults.direct = await tools.call("draft_task", {
            title: "Direct Todo Swarm Task",
            project: draftProjectName,
            assignee: workerAgentName,
            goal: "Execute directly as swarm",
            acceptance: "Verified",
            status: "todo",
            execution_mode: "swarm",
          });
          turn.say("Created direct swarm task.");
          return;
        }
        if (
          turn.input.includes("LEADER_DRAFT_BACKLOG_SWARM") &&
          tools !== undefined
        ) {
          observed.push({
            label: "global-leader",
            input: turn.input,
            names: info.names,
            instructions: info.instructions,
          });
          draftResults.backlog = await tools.call("draft_task", {
            title: "Backlog Swarm Task",
            project: draftProjectName,
            assignee: workerAgentName,
            goal: "Coordinate parallel modules",
            acceptance: "All modules pass",
            status: "backlog",
            execution_mode: "swarm",
          });
          turn.say("Drafted backlog swarm task.");
          return;
        }
        turn.say("Acknowledged.");
      }),
    );

    const world = track(
      await World.start({
        runtimes,
        now: () => now,
        timer: false,
      }),
    );

    for (const opName of [
      "tasks.enableSwarm",
      "tasks.stop",
      "swarms.list",
      "swarms.get",
      "swarms.post",
      "swarms.kill",
      "swarms.end",
    ]) {
      expect(world.ops()).toContain(opName);
    }

    const {
      agent,
      project,
      conversation: projectChat,
    } = await world.chat("Ada");
    draftProjectName = project.project.name;
    const { conversation: freeChat } = await world.freeChat("Ben");
    const leaderAgent = await world.agent("Leader");
    const { globalLeader } = await world.call<{
      globalLeader: GlobalLeaderView;
    }>("conversations", "ensureGlobalLeader", { agentId: leaderAgent.id });
    await world.follow(`conversations.${globalLeader.conversationId}`);
    const workerAgent = await world.agent("CoordWorker");
    workerAgentName = workerAgent.name;

    const singleTask = await world.createTask({
      projectId: project.project.id,
      tasks: [{ title: "Existing single task", assignee: workerAgent.id }],
    });
    const singleExecId = expectPresent(
      singleTask.executionConversationId,
      "single task execution conversation",
    );
    await until(
      () =>
        world.host.product.tasks.board.detail(singleTask.id)?.status ===
        "in_review",
      "single task completes initial run",
    );
    const { conversation: taskWorkspaceChat } = await world.call<
      ConversationResults["create"]
    >("conversations", "create", {
      workspaceTask: { taskId: singleTask.id },
      agentIds: [agent.id],
    });

    // No chat advertises `/swarm` in `conversations.commands`.
    for (const convId of [
      projectChat.id,
      freeChat.id,
      globalLeader.conversationId,
      singleExecId,
      taskWorkspaceChat.id,
    ]) {
      const menu = await world.call<ConversationResults["commands"]>(
        "conversations",
        "commands",
        { conversationId: convId },
      );
      expect(menu.commands.map((c) => c.name)).not.toContain("swarm");
    }

    // Ordinary project chat & free chat get ZERO swarm_* tools and cannot draft Swarm tasks.
    const projSent = await world.send({
      conversationId: projectChat.id,
      text: "TRY_DIRECT_CHAT_SWARM",
    });
    await world.settled(
      projectChat.id,
      expectPresent(projSent.replies[0]).id,
      "done",
    );
    expect(refusedNonLeaderDraft).toBe(true);

    const freeSent = await world.send({
      conversationId: freeChat.id,
      text: "FREE_CHAT_CHECK",
    });
    await world.settled(
      freeChat.id,
      expectPresent(freeSent.replies[0]).id,
      "done",
    );

    const projectObserved = expectPresent(
      observed.find((o) => o.label === "project-chat"),
    );
    const freeObserved = expectPresent(
      observed.find((o) => o.label === "free-chat"),
    );
    for (const toolName of ALL_SWARM_TOOL_NAMES) {
      expect(projectObserved.names).not.toContain(toolName);
      expect(freeObserved.names).not.toContain(toolName);
    }
    expect(projectObserved.names).not.toContain("enable_task_swarm");
    expect(freeObserved.names).not.toContain("enable_task_swarm");

    // 1. Global Leader draft mode -> confirmDraft -> backlog Swarm task + eager SwarmState.
    const draftTurn = await world.send({
      conversationId: globalLeader.conversationId,
      text: "LEADER_DRAFT_BACKLOG_SWARM",
    });
    await world.settled(
      globalLeader.conversationId,
      expectPresent(draftTurn.replies[0]).id,
      "done",
    );
    expect(draftResults.backlog?.refused, draftResults.backlog?.text).toBe(
      false,
    );
    const leaderObserved = expectPresent(
      observed.find((o) => o.label === "global-leader"),
    );
    expect(leaderObserved.names).toContain("enable_task_swarm");
    for (const toolName of ALL_SWARM_TOOL_NAMES) {
      expect(leaderObserved.names).not.toContain(toolName);
    }

    const draftRow = expectPresent(
      world
        .timeline(globalLeader.conversationId)
        .find((row) => row.kind === "task_draft"),
      "task_draft row",
    );
    expect(draftRow.data.executionMode).toBe("swarm");

    const confirmed = await world.call<TaskResults["confirmDraft"]>(
      "tasks",
      "confirmDraft",
      {
        conversationId: globalLeader.conversationId,
        messageId: draftRow.id,
      },
    );
    expect(confirmed.task.executionMode).toBe("swarm");
    expect(confirmed.task.status).toBe("backlog");
    expect(confirmed.message.kind).toBe("task_card");
    expect(confirmed.message.data.executionMode).toBe("swarm");

    const backlogExecId = expectPresent(
      confirmed.task.executionConversationId,
      "backlog swarm exec chat",
    );
    const backlogSnap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: backlogExecId,
      }),
    );
    expect(backlogSnap.swarm.taskId).toBe(confirmed.task.id);
    expect(backlogSnap.swarm.counts.workers).toBe(0);

    // Stall monitor must stay silent on 0-worker / backlog Swarm tasks even past 3 minutes.
    now += STALL_STEP_MS;
    await world.host.product.swarms.sweep();
    now += STALL_STEP_MS;
    await world.host.product.swarms.sweep();
    const afterStallSnap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: backlogSnap.swarm.id,
      }),
    );
    expect(afterStallSnap.swarm.stalls).toBe(0);
    expect(afterStallSnap.posts).toHaveLength(0);

    // 2. Direct creation (`createTasksDirectly: true`) -> Swarm Coordinator mounts all 10 tools + skill, omits subtask `draft_task`.
    await world.call("tasks", "setSettings", { createTasksDirectly: true });
    const directTurn = await world.send({
      conversationId: globalLeader.conversationId,
      text: "LEADER_DIRECT_TODO_SWARM",
    });
    await world.settled(
      globalLeader.conversationId,
      expectPresent(directTurn.replies[0]).id,
      "done",
    );
    expect(draftResults.direct?.refused, draftResults.direct?.text).toBe(false);
    const directCard = expectPresent(
      world
        .timeline(globalLeader.conversationId)
        .findLast((row) => row.kind === "task_card"),
      "direct task_card row",
    );
    expect(directCard.data.executionMode).toBe("swarm");
    const directTaskId = String(directCard.data.taskId);
    expect(directTaskId).not.toBe(confirmed.task.id);

    await until(
      () => observed.some((o) => o.label === "swarm-coordinator"),
      "direct swarm coordinator initial run",
    );
    const coordObserved = expectPresent(
      observed.find((o) => o.label === "swarm-coordinator"),
    );
    for (const toolName of ALL_SWARM_TOOL_NAMES) {
      expect(coordObserved.names).toContain(toolName);
    }
    expect(coordObserved.names).not.toContain("draft_task");
    expect(coordObserved.instructions).toContain(SWARM_TOOLS_INSTRUCTIONS);
    expect(coordObserved.input).toContain(SWARM_COORDINATOR_SKILL);

    // Coordinator normal reply keeps direct Swarm task `in_progress` (no auto `in_review`).
    await until(
      () =>
        world.host.product.tasks.board.detail(directTaskId)?.runs[0]?.status ===
        "completed",
      "coordinator initial turn completes",
    );
    expect(world.host.product.tasks.board.detail(directTaskId)?.status).toBe(
      "in_progress",
    );

    // 3. Runtime `tasks.create` ignores injected `executionMode: "swarm"` (only Global Leader creates Swarm tasks).
    const injected = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.project.id,
        status: "backlog",
        tasks: [
          {
            title: "Injected Wire Swarm Task",
            assignee: workerAgent.id,
            executionMode: "swarm",
          },
        ],
      },
    );
    const injectedTask = expectPresent(injected.tasks[0], "injected wire task");
    expect(injectedTask.executionMode).not.toBe("swarm");
    expect(
      world.host.product.tasks.board.find(injectedTask.id)?.executionMode,
    ).toBe("single");
    const injectedSwarm = await world.call<SwarmResults["get"]>(
      "swarms",
      "get",
      {
        conversationId: expectPresent(injectedTask.executionConversationId),
      },
    );
    expect("swarm" in injectedSwarm && injectedSwarm.swarm === null).toBe(true);
  });

  it("enforces one-way leaf switching (Wire & Leader MCP), leaf invariant, and history-preserving idle & mid-turn hot-switch", async () => {
    const midTurnStarted = Promise.withResolvers<void>();
    const releaseMidTurn = Promise.withResolvers<void>();
    const turnsByTask = new Map<
      string,
      {
        readonly resume: string | undefined;
        readonly hasSwarmTools: boolean;
        readonly hasSkill: boolean;
      }[]
    >();
    let leaderSwitchTargetNumber = 0;

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const info = await mcpInfoOf(turn);
        const tools = await toolsOf(turn);
        if (
          turn.input.includes("LEADER_ENABLE_SWARM_NOW") &&
          tools !== undefined
        ) {
          const res = await tools.call("enable_task_swarm", {
            task: `#${String(leaderSwitchTargetNumber)}`,
          });
          expect(res.refused).toBe(false);
          turn.say("Switched via MCP.");
          return;
        }
        const hasSwarmTools = info.names.includes("swarm_add");
        const hasSkill = turn.input.includes(SWARM_COORDINATOR_SKILL);
        if (
          turn.input.includes("Idle HotSwitch Task") ||
          turn.input.includes("IDLE_FOLLOWUP")
        ) {
          const list = turnsByTask.get("idle") ?? [];
          list.push({
            resume: turn.options.resume,
            hasSwarmTools,
            hasSkill,
          });
          turnsByTask.set("idle", list);
          turn.say(`Idle turn ${String(list.length)}.`);
          return;
        }
        if (
          turn.input.includes("MidTurn HotSwitch Task") ||
          turn.input.includes("MIDTURN_FOLLOWUP")
        ) {
          const list = turnsByTask.get("midturn") ?? [];
          list.push({
            resume: turn.options.resume,
            hasSwarmTools,
            hasSkill,
          });
          turnsByTask.set("midturn", list);
          if (list.length === 1) {
            turn.say("Working before switch");
            midTurnStarted.resolve();
            await releaseMidTurn.promise;
            turn.say(" finished.");
            return;
          }
          turn.say("Mid-turn followup complete.");
          return;
        }
        turn.say("Done.");
      }),
    );

    const world = track(await World.start({ runtimes, timer: false }));
    const { project } = await world.project();
    const worker = await world.agent("SwitchWorker");
    const leaderAgent = await world.agent("SwitchLeader");
    const { globalLeader } = await world.call<{
      globalLeader: GlobalLeaderView;
    }>("conversations", "ensureGlobalLeader", { agentId: leaderAgent.id });
    await world.follow(`conversations.${globalLeader.conversationId}`);

    // 1. Backlog & later leaf tasks switch without changing status.
    const backlogTask = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "Backlog Leaf", assignee: worker.id }],
    });
    const enabledBacklog = await world.call<TaskResults["enableSwarm"]>(
      "tasks",
      "enableSwarm",
      { taskId: backlogTask.id },
    );
    expect(enabledBacklog.task.executionMode).toBe("swarm");
    expect(enabledBacklog.task.status).toBe("backlog");

    const laterTask = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "Later Leaf", assignee: worker.id }],
    });
    await world.call("tasks", "update", {
      taskId: laterTask.id,
      status: "later",
    });
    leaderSwitchTargetNumber = laterTask.number;
    const mcpSwitch = await world.send({
      conversationId: globalLeader.conversationId,
      text: "LEADER_ENABLE_SWARM_NOW",
    });
    await world.settled(
      globalLeader.conversationId,
      expectPresent(mcpSwitch.replies[0]).id,
      "done",
    );
    const laterDetail = expectPresent(
      world.host.product.tasks.board.detail(laterTask.id),
    );
    expect(laterDetail.executionMode).toBe("swarm");
    expect(laterDetail.status).toBe("later");

    // Refuses subtasks under a Swarm task (`tasks.create` & `tasks.setParent`).
    await refused(
      world.createTask({
        parent: backlogTask.id,
        tasks: [{ title: "Illegal Subtask", assignee: worker.id }],
      }),
      "swarm_no_subtasks",
    );
    const orphanLeaf = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "Orphan Leaf", assignee: worker.id }],
    });
    await refused(
      world.call("tasks", "setParent", {
        taskId: orphanLeaf.id,
        parent: backlogTask.id,
      }),
      "swarm_no_subtasks",
    );

    // Refuses done, cancelled, archived, and parent tasks with subtasks.
    const doneTask = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "Done Leaf", assignee: worker.id }],
    });
    await world.call("tasks", "update", {
      taskId: doneTask.id,
      status: "done",
    });
    await refused(
      world.call("tasks", "enableSwarm", { taskId: doneTask.id }),
      "swarm_task_ineligible",
    );

    const cancelledTask = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "Cancelled Leaf", assignee: worker.id }],
    });
    await world.call("tasks", "update", {
      taskId: cancelledTask.id,
      status: "cancelled",
    });
    await refused(
      world.call("tasks", "enableSwarm", { taskId: cancelledTask.id }),
      "swarm_task_ineligible",
    );

    const archivedTask = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "Archived Leaf", assignee: worker.id }],
    });
    await world.call("tasks", "archive", { taskId: archivedTask.id });
    await refused(
      world.call("tasks", "enableSwarm", { taskId: archivedTask.id }),
      "swarm_task_ineligible",
    );

    const parentTask = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "Parent Plan", assignee: worker.id }],
    });
    await world.createTask({
      parent: parentTask.id,
      status: "backlog",
      tasks: [{ title: "Child Step", assignee: worker.id }],
    });
    await refused(
      world.call("tasks", "enableSwarm", { taskId: parentTask.id }),
      "swarm_no_subtasks",
    );

    // 2. Idle hot-switch preserves nativeId, reloads swarm_* tools, and injects skill exactly once.
    const idleTask = await world.createTask({
      projectId: project.id,
      tasks: [{ title: "Idle HotSwitch Task", assignee: worker.id }],
    });
    const idleExecId = expectPresent(idleTask.executionConversationId);
    await until(
      () =>
        world.host.product.tasks.board.detail(idleTask.id)?.status ===
        "in_review",
      "idle task completes initial single run",
    );
    const idleSessionId = expectPresent(
      world.host.product.tasks.board.detail(idleTask.id)?.runs[0]?.sessionId,
    );
    const idleNativeId = expectPresent(
      world.host.product.sessions.get(idleSessionId)?.nativeId,
    );

    await world.call("tasks", "enableSwarm", { taskId: idleTask.id });
    await world.call("tasks", "update", {
      taskId: idleTask.id,
      status: "in_progress",
    });
    await world.send({
      conversationId: idleExecId,
      text: "IDLE_FOLLOWUP_1",
    });
    await until(
      () => (turnsByTask.get("idle")?.length ?? 0) === 2,
      "idle hot-switched second turn",
    );
    await until(
      () =>
        world.host.product.tasks.board.detail(idleTask.id)?.runs.at(-1)
          ?.status === "completed",
      "idle hot-switched second turn settles",
    );
    await world.send({
      conversationId: idleExecId,
      text: "IDLE_FOLLOWUP_2",
    });
    await until(
      () => (turnsByTask.get("idle")?.length ?? 0) === 3,
      "idle hot-switched third turn",
    );
    const idleTurns = expectPresent(turnsByTask.get("idle"));
    expect(idleTurns[0]).toEqual({
      resume: undefined,
      hasSwarmTools: false,
      hasSkill: false,
    });
    expect(idleTurns[1]).toEqual({
      resume: idleNativeId,
      hasSwarmTools: true,
      hasSkill: true,
    });
    expect(idleTurns[2]).toEqual({
      resume: idleNativeId,
      hasSwarmTools: true,
      hasSkill: false,
    });

    // 3. Mid-turn hot-switch defers release until runOver, preserving nativeId & loading swarm tools on next turn.
    const midTask = await world.createTask({
      projectId: project.id,
      tasks: [{ title: "MidTurn HotSwitch Task", assignee: worker.id }],
    });
    const midExecId = expectPresent(midTask.executionConversationId);
    await midTurnStarted.promise;
    await world.call("tasks", "enableSwarm", { taskId: midTask.id });
    releaseMidTurn.resolve();

    await until(
      () =>
        world.host.product.tasks.board.detail(midTask.id)?.runs[0]?.status ===
        "completed",
      "mid-turn initial run completes cleanly without interruption",
    );
    // Switched mid-turn to swarm -> normal turn end stays `in_progress`!
    expect(world.host.product.tasks.board.detail(midTask.id)?.status).toBe(
      "in_progress",
    );
    const midSessionId = expectPresent(
      world.host.product.tasks.board.detail(midTask.id)?.runs[0]?.sessionId,
    );
    const midNativeId = expectPresent(
      world.host.product.sessions.get(midSessionId)?.nativeId,
    );

    await world.send({
      conversationId: midExecId,
      text: "MIDTURN_FOLLOWUP",
    });
    await until(
      () => (turnsByTask.get("midturn")?.length ?? 0) === 2,
      "mid-turn followup runs with reloaded swarm tools",
    );
    const midTurns = expectPresent(turnsByTask.get("midturn"));
    expect(midTurns[0]?.hasSwarmTools).toBe(false);
    expect(midTurns[1]).toEqual({
      resume: midNativeId,
      hasSwarmTools: true,
      hasSkill: true,
    });
  });

  it("aligns ADR-0002 state machine: tool-only/normal turns stay in_progress, peer wakes & Coordinator swarm_delivery work, and [done]/finish_task/swarms.end sync in_review", async () => {
    let now = Date.UTC(2026, 11, 22, 11, 0, 0);
    let workerApiToolNames: string[] = [];
    let coordWakeCount = 0;
    let taskCFinishedOnce = false;
    const panelWorkerStarted = Promise.withResolvers<void>();
    const releasePanelWorker = Promise.withResolvers<void>();

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const info = await mcpInfoOf(turn);
        const tools = await toolsOf(turn);
        const sysPrompt = turn.options.appendSystemPrompt ?? "";

        // Worker @api (on Task A): verifies worker toolset & pings @web (peer-to-peer).
        if (
          sysPrompt.includes("You are @api in swarm") &&
          tools !== undefined
        ) {
          workerApiToolNames = info.names;
          const posted = await tools.call("swarm_post", {
            text: "@web schema ready",
          });
          expect(posted.refused).toBe(false);
          turn.say("Posted to web.");
          return;
        }
        // Worker @web (on Task A): receives @api's post and reports [done] to @coordinator.
        if (
          sysPrompt.includes("You are @web in swarm") &&
          turn.input.includes("schema ready") &&
          tools !== undefined
        ) {
          const posted = await tools.call("swarm_post", {
            text: "@coordinator [done] web and api verified",
          });
          expect(posted.refused).toBe(false);
          turn.say("Reported to coordinator.");
          return;
        }
        if (sysPrompt.includes("You are @web in swarm")) {
          turn.say("Web waiting.");
          return;
        }
        // Worker @longrun (on Task D): stays working while user clicks swarms.end.
        if (sysPrompt.includes("You are @longrun in swarm")) {
          turn.say("Working on panel task");
          panelWorkerStarted.resolve();
          await releasePanelWorker.promise;
          turn.say(" done.");
          return;
        }

        // Coordinator for Task A:
        if (
          turn.input.includes("TASK_A_SWARM_FLOW") &&
          !turn.input.includes("web and api verified") &&
          !turn.input.includes("CLOSE_SWARM_NOW") &&
          tools !== undefined
        ) {
          // Tool-only turn (no turn.say!) -> must succeed and stay in_progress.
          const addApi = await tools.call("swarm_add", {
            name: "api",
            brief: "Build API",
            title: "Task A Swarm",
          });
          expect(addApi.refused).toBe(false);
          const addWeb = await tools.call("swarm_add", {
            name: "web",
            brief: "Build Web",
          });
          expect(addWeb.refused).toBe(false);
          return;
        }
        if (turn.input.includes("web and api verified")) {
          coordWakeCount += 1;
          // Visible progress reply without [done] -> must STILL stay in_progress!
          turn.say("Workers finished; running final check.");
          return;
        }
        if (turn.input.includes("CLOSE_SWARM_NOW") && tools !== undefined) {
          const posted = await tools.call("swarm_post", {
            text: "[done] Task A integrated and verified.",
          });
          expect(posted.refused).toBe(false);
          turn.say("Closed swarm.");
          return;
        }

        // Coordinator for Task C: closes via `finish_task` on initial run; stays `in_progress` if reopened via `todo`.
        if (turn.input.includes("TASK_C_FINISH_TOOL") && tools !== undefined) {
          if (!taskCFinishedOnce) {
            taskCFinishedOnce = true;
            const finished = await tools.call("finish_task", {
              status: "in_review",
              summary: "Finished via finish_task tool.",
            });
            expect(finished.refused).toBe(false);
            turn.say("Called finish_task.");
            return;
          }
          turn.say("Reopened after in_review -> todo.");
          return;
        }

        // Coordinator for Task D: spawns @longrun for `swarms.end` test.
        if (turn.input.includes("TASK_D_PANEL_END") && tools !== undefined) {
          const added = await tools.call("swarm_add", {
            name: "longrun",
            brief: "Run long task",
            title: "Panel End Swarm",
          });
          expect(added.refused).toBe(false);
          turn.say("Spawned longrun.");
          return;
        }

        turn.say("Dependent task completed.");
      }),
    );

    const world = track(
      await World.start({
        runtimes,
        now: () => now,
        timer: false,
      }),
    );
    const { project } = await world.project();
    const worker = await world.agent("FlowAgent");

    // Create Task A (backlog -> enableSwarm -> todo) + dependent Task B (`dependsOn: [Task A]`).
    const taskA = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "TASK_A_SWARM_FLOW", assignee: worker.id }],
    });
    await world.call("tasks", "enableSwarm", { taskId: taskA.id });
    const taskAExecId = expectPresent(taskA.executionConversationId);

    const taskB = await world.createTask({
      projectId: project.id,
      status: "todo",
      tasks: [
        {
          title: "Dependent Task B",
          assignee: worker.id,
          dependsOn: [{ task: taskA.id }],
        },
      ],
    });
    expect(world.host.product.tasks.board.detail(taskB.id)?.status).toBe(
      "todo",
    );

    // Start Task A -> tool-only turn spawns @api & @web and MUST stay `in_progress`.
    await world.call("tasks", "update", {
      taskId: taskA.id,
      status: "todo",
    });
    await until(
      () =>
        world.host.product.tasks.board.detail(taskA.id)?.runs[0]?.status ===
        "completed",
      "Task A tool-only coordinator turn completes",
    );
    expect(world.host.product.tasks.board.detail(taskA.id)?.status).toBe(
      "in_progress",
    );

    // Wait for @api initial turn to post `@web schema ready`.
    await until(
      () => workerApiToolNames.length > 0,
      "@api runs initial turn and exposes worker tools",
    );
    for (const toolName of ALL_SWARM_TOOL_NAMES) {
      expect(workerApiToolNames).toContain(toolName);
    }
    for (const forbidden of [
      "draft_task",
      "list_inbox",
      "manage_schedule",
      "request_agent",
    ]) {
      expect(workerApiToolNames).not.toContain(forbidden);
    }

    // Worker conversations are excluded from ordinary `conversations.list`.
    const snapA = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: taskAExecId,
      }),
    );
    const workerConvIds = snapA.members
      .filter((m) => m.role === "worker")
      .map((m) => m.conversationId);
    expect(workerConvIds).toHaveLength(2);
    const listedChatIds = world.host.product.engine.conversations
      .list()
      .map((c) => c.id);
    for (const wId of workerConvIds) {
      expect(listedChatIds).not.toContain(wId);
      const rec = world.host.product.engine.conversations.get(wId);
      expect(rec?.taskId).toBeUndefined();
      expect(rec?.swarmId).toBe(snapA.swarm.id);
    }

    // Advance settle window -> @web wakes peer-to-peer and posts `@coordinator [done] ...`.
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "initial worker turns settle",
    );
    await world.host.product.swarms.sweep();
    now += SETTLE_STEP_MS;
    await world.host.product.swarms.sweep();
    await until(
      () =>
        expectSnapshot(
          world.host.product.swarms.snapshot({ swarmId: snapA.swarm.id }),
        ).posts.some((p) => p.text.includes("web and api verified")),
      "@web posts completion for coordinator",
    );

    // Next settle -> Coordinator wakes via `swarm_delivery` -> TaskRunner.pump().
    await world.host.product.swarms.sweep();
    now += SETTLE_STEP_MS;
    await world.host.product.swarms.sweep();
    await until(
      () =>
        coordWakeCount === 1 &&
        world.host.product.tasks.board.detail(taskA.id)?.runs.length === 2 &&
        world.host.product.tasks.board.detail(taskA.id)?.runs[1]?.status ===
          "completed",
      "coordinator wakes from swarm_delivery and finishes progress turn",
    );
    // Visible progress text without [done] still keeps Task A `in_progress` and Task B waiting.
    expect(world.host.product.tasks.board.detail(taskA.id)?.status).toBe(
      "in_progress",
    );
    expect(world.host.product.tasks.board.detail(taskB.id)?.status).toBe(
      "todo",
    );

    // Coordinator posts `[done] <summary>` -> Task A moves to `in_review`, Swarm done, Task B unlocks!
    await world.send({
      conversationId: taskAExecId,
      text: "CLOSE_SWARM_NOW",
    });
    await until(
      () =>
        world.host.product.tasks.board.detail(taskA.id)?.status === "in_review",
      "Task A moves to in_review on coordinator [done]",
    );
    const doneSnapA = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snapA.swarm.id,
      }),
    );
    expect(doneSnapA.swarm.done?.summary).toBe(
      "Task A integrated and verified.",
    );
    await until(
      () =>
        world.host.product.tasks.board.detail(taskB.id)?.status === "in_review",
      "dependent Task B unlocks and completes after Task A enters in_review",
    );

    // Leaving `in_review` -> `in_progress` via `tasks.update` reopens Swarm (`done === null`).
    await world.call("tasks", "update", {
      taskId: taskA.id,
      status: "in_progress",
    });
    const reopenedASnap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snapA.swarm.id,
      }),
    );
    expect(reopenedASnap.swarm.done).toBeNull();

    // Task C: Coordinator calls `finish_task` -> marks Swarm done without loop.
    const taskC = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "TASK_C_FINISH_TOOL", assignee: worker.id }],
    });
    await world.call("tasks", "enableSwarm", { taskId: taskC.id });
    const taskCExecId = expectPresent(taskC.executionConversationId);
    await world.call("tasks", "update", { taskId: taskC.id, status: "todo" });
    await until(
      () =>
        world.host.product.tasks.board.detail(taskC.id)?.status === "in_review",
      "Task C enters in_review via finish_task",
    );
    const snapC = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: taskCExecId,
      }),
    );
    expect(snapC.swarm.done?.summary).toBe("Finished via finish_task tool.");

    // Leaving `in_review` -> `todo` via `tasks.update` ALSO reopens Swarm (`done === null`).
    await world.call("tasks", "update", {
      taskId: taskC.id,
      status: "todo",
    });
    const reopenedCSnap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snapC.swarm.id,
      }),
    );
    expect(reopenedCSnap.swarm.done).toBeNull();

    // Task D: `swarms.end` stops active workers without killing them and moves task to `in_review`.
    const taskD = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "TASK_D_PANEL_END", assignee: worker.id }],
    });
    await world.call("tasks", "enableSwarm", { taskId: taskD.id });
    const taskDExecId = expectPresent(taskD.executionConversationId);
    await world.call("tasks", "update", { taskId: taskD.id, status: "todo" });
    await panelWorkerStarted.promise;
    const snapDBefore = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: taskDExecId,
      }),
    );
    const endRes = await world.call<SwarmResults["end"]>("swarms", "end", {
      swarmId: snapDBefore.swarm.id,
      summary: "User ended swarm.",
    });
    releasePanelWorker.resolve();
    expect(endRes.done.summary).toBe("User ended swarm.");
    expect(world.host.product.tasks.board.detail(taskD.id)?.status).toBe(
      "in_review",
    );
    const snapDAfter = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snapDBefore.swarm.id,
      }),
    );
    expect(
      snapDAfter.members.find((m) => m.name === "longrun")?.state,
    ).not.toBe("killed");
  });

  it("enforces Full Stop (tasks.stop & conversations.stop), done+reopen, and Retire on cancel/archive/archiveStale/delete + fresh Swarm on unarchive", async () => {
    const now = Date.UTC(2026, 11, 22, 12, 0, 0);
    const apiStarted1 = Promise.withResolvers<void>();
    const webStarted1 = Promise.withResolvers<void>();
    const apiStarted2 = Promise.withResolvers<void>();
    const webStarted2 = Promise.withResolvers<void>();
    const hold = Promise.withResolvers<void>();
    let apiTurns = 0;
    let webTurns = 0;

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        const sysPrompt = turn.options.appendSystemPrompt ?? "";
        if (
          turn.input.includes("STOP_AND_LIFECYCLE_TASK") &&
          tools !== undefined
        ) {
          await tools.call("swarm_add", {
            name: "api",
            brief: "API worker",
            title: "Lifecycle Swarm",
          });
          await tools.call("swarm_add", {
            name: "web",
            brief: "Web worker",
          });
          turn.say("Coordinator parked.");
          return;
        }
        if (sysPrompt.includes("You are @api in swarm")) {
          apiTurns += 1;
          turn.say("api working");
          if (apiTurns === 1) {
            apiStarted1.resolve();
          } else {
            apiStarted2.resolve();
          }
          await new Promise<void>((resolve) => {
            if (turn.signal.aborted) {
              resolve();
              return;
            }
            turn.signal.addEventListener("abort", () => {
              resolve();
            });
            void hold.promise.then(resolve);
          });
          return;
        }
        if (sysPrompt.includes("You are @web in swarm")) {
          webTurns += 1;
          turn.say("web working");
          if (webTurns === 1) {
            webStarted1.resolve();
          } else {
            webStarted2.resolve();
          }
          await new Promise<void>((resolve) => {
            if (turn.signal.aborted) {
              resolve();
              return;
            }
            turn.signal.addEventListener("abort", () => {
              resolve();
            });
            void hold.promise.then(resolve);
          });
          return;
        }
        turn.say("ok");
      }),
    );

    const world = track(
      await World.start({ runtimes, now: () => now, timer: false }),
    );
    try {
      const { project } = await world.project();
      const worker = await world.agent("StopAgent");

      const task = await world.createTask({
        projectId: project.id,
        status: "backlog",
        tasks: [{ title: "STOP_AND_LIFECYCLE_TASK", assignee: worker.id }],
      });
      await world.call("tasks", "enableSwarm", { taskId: task.id });
      const execChatId = expectPresent(task.executionConversationId);

      await world.call("tasks", "update", { taskId: task.id, status: "todo" });
      await Promise.all([apiStarted1.promise, webStarted1.promise]);
      await until(
        () =>
          world.host.product.tasks.board.detail(task.id)?.runs[0]?.status ===
          "completed",
        "coordinator idle while both workers are actively running",
      );

      const snap1 = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          conversationId: execChatId,
        }),
      );
      const apiConvId = expectPresent(
        snap1.members.find((m) => m.name === "api")?.conversationId,
      );
      const webConvId = expectPresent(
        snap1.members.find((m) => m.name === "web")?.conversationId,
      );

      // 1. Archiving or deleting while workers are active is refused without `stopRuns: true`.
      await expect(
        world.call("tasks", "archive", { taskId: task.id }),
      ).rejects.toThrow(/stopRuns/u);
      await expect(
        world.call("tasks", "delete", { taskId: task.id }),
      ).rejects.toThrow(/working on this task/u);

      // 2. Stopping a single worker chat stops ONLY that worker (other worker stays working).
      await world.call("conversations", "stop", { conversationId: apiConvId });
      await until(
        () => world.host.product.engine.timeline.active(apiConvId).length === 0,
        "api worker stopped individually",
      );
      expect(
        world.host.product.engine.timeline.active(webConvId).length,
      ).toBeGreaterThan(0);

      // 3. Full Stop via `tasks.stop` (while Coordinator is idle!) stops remaining active worker without killing.
      const fullStopRes = await world.call<TaskResults["stop"]>(
        "tasks",
        "stop",
        {
          taskId: task.id,
        },
      );
      expect(fullStopRes.stoppedWorkers).toEqual(["web"]);
      await until(
        () => world.host.product.engine.timeline.active(webConvId).length === 0,
        "web worker stopped by tasks.stop",
      );
      const afterStopSnap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          swarmId: snap1.swarm.id,
        }),
      );
      expect(afterStopSnap.members.every((m) => m.state !== "killed")).toBe(
        true,
      );

      // 4. Wake both workers again, then Full Stop via `conversations.stop` on Coordinator chat (while idle!).
      await world.send({ conversationId: apiConvId, text: "resume api" });
      await world.send({ conversationId: webConvId, text: "resume web" });
      await Promise.all([apiStarted2.promise, webStarted2.promise]);
      await world.call("conversations", "stop", { conversationId: execChatId });
      await until(
        () =>
          world.host.product.engine.timeline.active(apiConvId).length === 0 &&
          world.host.product.engine.timeline.active(webConvId).length === 0,
        "both workers stopped by conversations.stop on coordinator",
      );

      // 5. Task `done` marks Swarm done (without killing); reopen restores Swarm cleanly (`done === null`).
      await world.call("tasks", "update", { taskId: task.id, status: "done" });
      const doneSnap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          swarmId: snap1.swarm.id,
        }),
      );
      expect(doneSnap.swarm.done).not.toBeNull();
      await refused(
        world.call("swarms", "post", {
          swarmId: snap1.swarm.id,
          text: "@api resume",
        }),
        "swarm_inactive",
      );
      expect(doneSnap.members.every((m) => m.state !== "killed")).toBe(true);

      await world.call("tasks", "update", {
        taskId: task.id,
        status: "in_progress",
      });
      const reopenedSnap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          swarmId: snap1.swarm.id,
        }),
      );
      expect(reopenedSnap.swarm.done).toBeNull();

      // 6. Archive -> Retire (kills/archives workers, hides from swarms.list); Unarchive -> fresh Swarm!
      await world.call("tasks", "archive", { taskId: task.id, stopRuns: true });
      await until(
        () =>
          world.host.product.engine.conversations.get(apiConvId)?.archived ===
          true,
        "retired worker chats archived",
      );
      const listAfterArchive = await world.call<SwarmResults["list"]>(
        "swarms",
        "list",
      );
      expect(listAfterArchive.swarms.map((s) => s.id)).not.toContain(
        snap1.swarm.id,
      );

      await world.call("tasks", "unarchive", { taskId: task.id });
      const freshSnap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          conversationId: execChatId,
        }),
      );
      expect(freshSnap.swarm.id).not.toBe(snap1.swarm.id);
      expect(freshSnap.swarm.taskId).toBe(task.id);
      expect(freshSnap.swarm.counts.workers).toBe(0);

      await refused(
        world.call("swarms", "end", { swarmId: snap1.swarm.id }),
        "swarm_inactive",
      );
      expect(world.host.product.tasks.board.detail(task.id)?.status).toBe(
        "in_progress",
      );

      // 7. Cancel -> Retire.
      await world.call("tasks", "update", {
        taskId: task.id,
        status: "cancelled",
      });
      await until(
        () =>
          !world.host.product.swarms
            .list()
            .some((s) => s.id === freshSnap.swarm.id),
        "cancelled task retires swarm",
      );

      // 8. `archiveStale` retires stale `done` Swarm task.
      const staleTask = await world.createTask({
        projectId: project.id,
        status: "backlog",
        tasks: [{ title: "Stale Done Swarm", assignee: worker.id }],
      });
      await world.call("tasks", "enableSwarm", { taskId: staleTask.id });
      const staleSnap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          conversationId: expectPresent(staleTask.executionConversationId),
        }),
      );
      await world.call("tasks", "update", {
        taskId: staleTask.id,
        status: "done",
      });
      const archivedIds = world.host.product.tasks.board.archiveStale(
        7,
        now + 30 * DAY_MS,
      );
      expect(archivedIds).toContain(staleTask.id);
      await until(
        () =>
          !world.host.product.swarms
            .list()
            .some((s) => s.id === staleSnap.swarm.id),
        "archiveStale retires swarm",
      );

      // 9. `tasks.delete` retires Swarm cleanly.
      const delTask = await world.createTask({
        projectId: project.id,
        status: "backlog",
        tasks: [{ title: "Delete Swarm", assignee: worker.id }],
      });
      await world.call("tasks", "enableSwarm", { taskId: delTask.id });
      const delSnap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          conversationId: expectPresent(delTask.executionConversationId),
        }),
      );
      await world.call("tasks", "delete", { taskId: delTask.id });
      await until(
        () =>
          !world.host.product.swarms
            .list()
            .some((s) => s.id === delSnap.swarm.id),
        "delete retires swarm",
      );
    } finally {
      hold.resolve();
    }
  });

  it("aligns task-worktree working copies, WorkspaceBindings, cwd containment, switchTaskAgent guard, Codex swarm_model, worker native Ask taskId, and restart recovery", async () => {
    let now = Date.UTC(2026, 11, 22, 13, 0, 0);
    let siblingWorktreePath = "";
    let dataDirPath = "";
    let readerCwd = "";
    let authorCwd = "";
    let clonerCwd = "";
    let subdirCwd = "";
    let siblingRefused = false;
    let dataDirRefused = false;
    let codexModelSwitched = false;
    const workerDeliveries: string[] = [];
    const askRaised = Promise.withResolvers<void>();
    const askAnswered = Promise.withResolvers<QuestionAnswer>();

    const claudeRuntime = runtimeWithAsks(async (turn, ask) => {
      const tools = await toolsOf(turn);
      const sysPrompt = turn.options.appendSystemPrompt ?? "";
      if (turn.input.includes("SWITCH_CODEX_MODEL") && tools !== undefined) {
        const res = await tools.call("swarm_model", {
          name: "codexer",
          model: "o4-mini",
        });
        codexModelSwitched = !res.refused;
        turn.say("Switched codex model.");
        return;
      }
      if (turn.input.includes("GIT_WORKTREE_SWARM") && tools !== undefined) {
        // Add a commit inside the task's allocated worktree before spawning share/branch workers.
        const taskHead = gitCommitFile(
          turn.options.cwd,
          "task-only.txt",
          "from task worktree\n",
        );
        expect(taskHead).toMatch(/^[0-9a-f]{40}$/u);

        const inheritRes = await tools.call("swarm_add", {
          name: "reader",
          brief: "Inspect task worktree",
          workspace: "inherit",
          title: "Git Worktree Swarm",
        });
        expect(inheritRes.refused).toBe(false);

        const shareRes = await tools.call("swarm_add", {
          name: "author",
          brief: "Edit on share worktree",
          workspace: "share",
        });
        expect(shareRes.refused).toBe(false);

        const branchRes = await tools.call("swarm_add", {
          name: "cloner",
          brief: "Edit on branch clone",
          workspace: "branch",
        });
        expect(branchRes.refused).toBe(false);

        const subdirRes = await tools.call("swarm_add", {
          name: "subreader",
          brief: "Read subdirectory inside task worktree",
          workspace: "inherit",
          cwd: join(turn.options.cwd, "packages", "api"),
        });
        expect(subdirRes.refused).toBe(false);

        const codexRes = await tools.call("swarm_add", {
          name: "codexer",
          brief: "Codex worker",
          runtime: "codex",
          workspace: "inherit",
        });
        expect(codexRes.refused).toBe(false);

        // Security containment: sibling task worktree & dataDir root MUST be refused!
        const badSibling = await tools.call("swarm_add", {
          name: "bad-sib",
          brief: "Should fail",
          cwd: siblingWorktreePath,
        });
        siblingRefused = badSibling.refused;

        const badData = await tools.call("swarm_add", {
          name: "bad-data",
          brief: "Should fail",
          cwd: dataDirPath,
        });
        dataDirRefused = badData.refused;

        turn.say("Spawned git workers.");
        return;
      }
      if (sysPrompt.includes("You are @reader in swarm")) {
        readerCwd = turn.options.cwd;
        workerDeliveries.push(turn.input);
        turn.say("Reader checked.");
        return;
      }
      if (sysPrompt.includes("You are @author in swarm")) {
        authorCwd = turn.options.cwd;
        turn.say("Author ready.");
        return;
      }
      if (sysPrompt.includes("You are @cloner in swarm")) {
        clonerCwd = turn.options.cwd;
        turn.say("Cloner ready.");
        return;
      }
      if (sysPrompt.includes("You are @subreader in swarm")) {
        subdirCwd = turn.options.cwd;
        // Raise native Ask to verify `taskId` propagation!
        if (turn.input.includes("RAISE_NATIVE_ASK")) {
          const promise = ask(SHIP);
          askRaised.resolve();
          const answer = await promise;
          askAnswered.resolve(answer);
          turn.say("Ask answered.");
          return;
        }
        turn.say("Subreader ready.");
        return;
      }
      turn.say("Done.");
    });

    const codexRuntime = runtimeOf("codex", (turn) => {
      turn.say("Codex worker done.");
    });
    const runtimes = registryOf(claudeRuntime, codexRuntime);

    let world = track(
      await World.start({ runtimes, now: () => now, timer: false }),
    );
    dataDirPath = world.dataDir;
    const repoDir = join(world.dataDir, "swarm-repo");
    initGitRepo(repoDir);
    const { project } = await world.project(repoDir);
    const mainAgent = await world.agent("MainCoord", "claude");
    const altAgent = await world.agent("AltCoord", "claude");

    // Create sibling single task first so its worktree exists for containment negative check.
    const siblingTask = await world.createTask({
      projectId: project.id,
      tasks: [{ title: "Sibling Task", assignee: mainAgent.id }],
    });
    await until(
      () =>
        world.host.product.tasks.board.detail(siblingTask.id)?.status ===
        "in_review",
      "sibling task completes with allocated worktree",
    );
    siblingWorktreePath = expectPresent(
      world.host.product.tasks.board.detail(siblingTask.id)?.workspace.path,
      "sibling task worktree path",
    );

    // Create main Swarm task on Git repo.
    const swarmTask = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "GIT_WORKTREE_SWARM", assignee: mainAgent.id }],
    });
    await world.call("tasks", "enableSwarm", { taskId: swarmTask.id });
    const execChatId = expectPresent(swarmTask.executionConversationId);
    await world.call("tasks", "update", {
      taskId: swarmTask.id,
      status: "todo",
    });

    await until(
      () =>
        readerCwd !== "" &&
        authorCwd !== "" &&
        clonerCwd !== "" &&
        subdirCwd !== "" &&
        world.host.product.tasks.board.detail(swarmTask.id)?.runs[0]?.status ===
          "completed" &&
        world.host.product.engine.timeline.active().length === 0,
      "git worktree swarm workers finish initial turns",
    );

    const taskDetail = expectPresent(
      world.host.product.tasks.board.detail(swarmTask.id),
    );
    const taskWorktreePath = expectPresent(
      taskDetail.workspace.path,
      "swarm task worktree path",
    );
    const taskWorktreeHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: taskWorktreePath,
      encoding: "utf8",
    }).trim();

    // Verify inherit worker stays in task worktree (NOT main project checkout!), and subdir works.
    expect(realpathSync(readerCwd)).toBe(realpathSync(taskWorktreePath));
    expect(realpathSync(readerCwd)).not.toBe(realpathSync(repoDir));
    expect(realpathSync(subdirCwd)).toBe(
      realpathSync(join(taskWorktreePath, "packages", "api")),
    );
    expect(siblingRefused).toBe(true);
    expect(dataDirRefused).toBe(true);

    // Verify share & branch workers both branched off the task worktree's exact HEAD commit!
    for (const workerDir of [authorCwd, clonerCwd]) {
      expect(
        execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: workerDir,
          encoding: "utf8",
        }).trim(),
      ).toBe(taskWorktreeHead);
    }

    const snap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: execChatId,
      }),
    );
    const authorMember = expectPresent(
      snap.members.find((m) => m.name === "author"),
    );
    const clonerMember = expectPresent(
      snap.members.find((m) => m.name === "cloner"),
    );
    const subreaderMember = expectPresent(
      snap.members.find((m) => m.name === "subreader"),
    );
    expect(authorMember.branch).toMatch(/^swarm\/author-/u);
    expect(clonerMember.branch).toMatch(/^swarm\/cloner-/u);

    // Gap 1: WorkspaceBindings resolves worker `{ conversationId }` to THAT worker's worktree/clone!
    writeFileSync(join(authorCwd, "author-only-change.txt"), "hello\n");
    writeFileSync(join(clonerCwd, "cloner-only-change.txt"), "world\n");
    const authorStatus = await world.call<TaskWorkspaceResults["status"]>(
      "taskWorkspace",
      "status",
      { conversationId: authorMember.conversationId },
    );
    expect(authorStatus.changes.map((c) => c.path)).toContain(
      "author-only-change.txt",
    );
    expect(authorStatus.changes.map((c) => c.path)).not.toContain(
      "cloner-only-change.txt",
    );
    const clonerStatus = await world.call<TaskWorkspaceResults["status"]>(
      "taskWorkspace",
      "status",
      { conversationId: clonerMember.conversationId },
    );
    expect(clonerStatus.changes.map((c) => c.path)).toContain(
      "cloner-only-change.txt",
    );
    expect(clonerStatus.changes.map((c) => c.path)).not.toContain(
      "author-only-change.txt",
    );

    // Worker chat guardrails: refuses `conversations.invite` (`one_agent`), refuses `setSteward` (`swarm_active`), and disables `address`/`switchAgent` abilities.
    await refused(
      world.call("conversations", "invite", {
        conversationId: authorMember.conversationId,
        agentId: altAgent.id,
      }),
      "one_agent",
    );
    await refused(
      world.call("conversations", "setSteward", {
        conversationId: authorMember.conversationId,
        agentId: altAgent.id,
      }),
      "swarm_active",
    );
    await world.follow(`conversations.${authorMember.conversationId}`);
    const workerInfoBeforeRestart = section<{
      id: string;
      abilities: { address: boolean; switchAgent: boolean };
    } | null>(
      world.client,
      `conversations.${authorMember.conversationId}`,
      "info",
    );
    expect(workerInfoBeforeRestart?.abilities.address).toBe(false);
    expect(workerInfoBeforeRestart?.abilities.switchAgent).toBe(false);

    // `conversations.switchTaskAgent`: refuses agent swap (`swarm_active`), allows & syncs same-agent modelOverride!
    await refused(
      world.call("conversations", "switchTaskAgent", {
        conversationId: execChatId,
        previousAgentId: mainAgent.id,
        agentId: altAgent.id,
      }),
      "swarm_active",
    );
    await world.call("conversations", "switchTaskAgent", {
      conversationId: execChatId,
      previousAgentId: mainAgent.id,
      agentId: mainAgent.id,
      modelOverride: "claude:claude-opus-4-6",
    });
    const afterModelSync = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snap.swarm.id,
      }),
    );
    expect(
      afterModelSync.members.find((m) => m.name === "coordinator")?.model,
    ).toBe("claude-opus-4-6");

    // Gap 4a: `swarm_model` succeeds on Codex worker!
    await world.send({
      conversationId: execChatId,
      text: "SWITCH_CODEX_MODEL",
    });
    await until(() => codexModelSwitched, "codex swarm_model succeeds");
    const afterCodexModel = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snap.swarm.id,
      }),
    );
    expect(
      afterCodexModel.members.find((m) => m.name === "codexer")?.model,
    ).toBe("o4-mini");

    // Native `Ask` raised by a Swarm worker attaches owning `taskId` AND keeps `conversationId`.
    await world.send({
      conversationId: subreaderMember.conversationId,
      text: "RAISE_NATIVE_ASK",
    });
    await askRaised.promise;
    const pendingAsk = expectPresent(
      world.host.product.engine.questions
        .pending()
        .find((q) => q.conversationId === subreaderMember.conversationId),
      "pending worker native ask",
    );
    expect(pendingAsk.taskId).toBe(swarmTask.id);
    expect(pendingAsk.conversationId).toBe(subreaderMember.conversationId);
    await world.host.product.engine.questions.answerListed(pendingAsk.id, {
      kind: "freeform",
      text: "Approved",
    });
    await askAnswered.promise;
    await until(
      () => world.host.product.engine.timeline.active().length === 0,
      "native ask turn completes",
    );

    // Host restart recovery: pending mention, monotonic nextSeq, taskId, and hidden worker target survive restart!
    const readerDeliveriesBefore = workerDeliveries.length;
    const beforeRestartSnap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        swarmId: snap.swarm.id,
      }),
    );
    const maxSeqBefore = Math.max(...beforeRestartSnap.posts.map((p) => p.seq));
    const queuedPost = await world.call<SwarmResults["post"]>(
      "swarms",
      "post",
      {
        swarmId: snap.swarm.id,
        text: "@reader PENDING_BEFORE_RESTART",
      },
    );
    expect(queuedPost.post.seq).toBe(maxSeqBefore + 1);

    await world.halt();
    worlds.pop();
    world = track(
      await World.start({
        runtimes,
        dataDir: dataDirPath,
        now: () => now,
        timer: false,
      }),
    );

    const listedAfterRestart = await world.call<SwarmResults["list"]>(
      "swarms",
      "list",
    );
    const recoveredSummary = expectPresent(
      listedAfterRestart.swarms.find((s) => s.id === snap.swarm.id),
    );
    expect(recoveredSummary.taskId).toBe(swarmTask.id);

    // Hidden worker conversation target is immediately subscribable after restart!
    await world.follow(`conversations.${authorMember.conversationId}`);
    const authorInfo = section<{ id: string; name: string } | null>(
      world.client,
      `conversations.${authorMember.conversationId}`,
      "info",
    );
    expect(authorInfo?.id).toBe(authorMember.conversationId);
    expect(
      world.host.product.engine.conversations.list().map((c) => c.id),
    ).not.toContain(authorMember.conversationId);

    // Next post keeps monotonic seq and sweep delivers both pre- and post-restart mentions.
    const afterRestartPost = await world.call<SwarmResults["post"]>(
      "swarms",
      "post",
      {
        swarmId: snap.swarm.id,
        text: "@reader FOLLOWUP_AFTER_RESTART",
      },
    );
    expect(afterRestartPost.post.seq).toBe(maxSeqBefore + 2);
    const stateFile = join(dataDirPath, "swarms", snap.swarm.id, "swarm.json");
    const beforeDelivery = readFileSync(stateFile);
    const engine = world.host.product.engine;
    const deliver = engine.deliver.bind(engine);
    const afterCommit = vi
      .spyOn(engine, "deliver")
      .mockImplementation((...args) => {
        const placed = deliver(...args);
        if (placed?.row.text.includes("FOLLOWUP_AFTER_RESTART") === true) {
          throw new Error("notification failed after commit");
        }
        return placed;
      });

    await world.host.product.swarms.sweep();
    now += SETTLE_STEP_MS;
    await world.host.product.swarms.sweep();
    await until(
      () =>
        workerDeliveries.length > readerDeliveriesBefore &&
        world.host.product.engine.timeline.active().length === 0,
      "recovered worker receives pending mentions after restart",
    );
    afterCommit.mockRestore();
    const committed = expectSnapshot(
      world.host.product.swarms.snapshot({ swarmId: snap.swarm.id }),
    );
    expect(committed.members.find((m) => m.name === "reader")?.unread).toBe(0);
    const deliveredAfter = expectPresent(workerDeliveries.at(-1));
    expect(deliveredAfter).toContain("PENDING_BEFORE_RESTART");
    expect(deliveredAfter).toContain("FOLLOWUP_AFTER_RESTART");

    // Simulate a crash after the SQLite commit but before updating the JSON snapshot.
    await world.halt();
    worlds.pop();
    writeFileSync(stateFile, beforeDelivery);
    world = track(
      await World.start({
        runtimes,
        dataDir: dataDirPath,
        now: () => now,
        timer: false,
      }),
    );
    const restored = expectSnapshot(
      world.host.product.swarms.snapshot({ swarmId: snap.swarm.id }),
    );
    expect(restored.members.find((m) => m.name === "reader")?.unread).toBe(0);

    const finalTask: BoardTaskDetail | undefined =
      world.host.product.tasks.board.detail(swarmTask.id);
    expect(finalTask?.executionMode).toBe("swarm");
  });

  it("reopens Swarm across Bug Review waiting_fix for Round-2 [done] and refuses enableSwarm on Bug Review subtasks", async () => {
    const now = Date.UTC(2026, 11, 22, 14, 0, 0);
    let coordRounds = 0;
    let reviewRounds = 0;
    const round2State: {
      doneBeforePost?: unknown;
      postRefused?: boolean;
    } = {};
    const swarmProbe: {
      readDone?: () => unknown;
    } = {};

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        const names = tools === undefined ? [] : await tools.names();
        if (names.includes("submit_bug_review") && tools !== undefined) {
          reviewRounds += 1;
          if (reviewRounds === 1) {
            const res = await tools.call("submit_bug_review", {
              verdict: "needs_fix",
              summary: "Fix edge case before shipping.",
              findings: [
                {
                  severity: "major",
                  file: "round1.txt",
                  line: 1,
                  title: "Missing null check",
                  evidence: "round1.txt lacks null guard",
                },
              ],
            });
            turn.say(res.text);
            return;
          }
          const res = await tools.call("submit_bug_review", {
            verdict: "clean",
            summary: "Repair verified clean.",
            findings: [],
          });
          turn.say(res.text);
          return;
        }
        if (
          names.includes("swarm_post") &&
          tools !== undefined &&
          turn.input.includes("Internal Bug Review.")
        ) {
          coordRounds += 1;
          round2State.doneBeforePost = swarmProbe.readDone?.();
          writeFileSync(join(turn.options.cwd, "round2.txt"), "repaired\n");
          const postRes = await tools.call("swarm_post", {
            text: "[done] Round 2 repaired and verified.",
          });
          round2State.postRefused = postRes.refused;
          turn.say("Submitted Round 2 repair.");
          return;
        }
        if (
          names.includes("swarm_post") &&
          tools !== undefined &&
          turn.input.includes("BUG_REVIEW_SWARM_TASK")
        ) {
          coordRounds += 1;
          writeFileSync(join(turn.options.cwd, "round1.txt"), "initial\n");
          await tools.call("swarm_post", {
            text: "[done] Round 1 ready for review.",
          });
          turn.say("Submitted Round 1.");
          return;
        }
        turn.say("ok");
      }),
    );

    const world = track(
      await World.start({ runtimes, now: () => now, timer: false }),
    );
    const repoDir = join(world.dataDir, "bug-review-repo");
    initGitRepo(repoDir);
    const { project } = await world.project(repoDir);
    const coordAgent = await world.agent("SwarmCoord");
    const reviewerAgent = await world.agent("BugReviewer");

    const created = await world.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      status: "backlog",
      tasks: [
        {
          title: "BUG_REVIEW_SWARM_TASK",
          assignee: coordAgent.id,
          bugReview: { enabled: true, assignee: reviewerAgent.id },
        },
      ],
    });
    const swarmTask = expectPresent(created.tasks[0], "swarm bug review task");
    const reviewTaskId = expectPresent(
      swarmTask.bugReview?.reviewTaskId,
      "bug review subtask id",
    );

    // Enabling Swarm on a Bug Review subtask is refused (`swarm_task_ineligible`).
    await refused(
      world.call("tasks", "enableSwarm", { taskId: reviewTaskId }),
      "swarm_task_ineligible",
    );

    await world.call("tasks", "enableSwarm", { taskId: swarmTask.id });
    const execChatId = expectPresent(swarmTask.executionConversationId);
    swarmProbe.readDone = (): unknown =>
      expectSnapshot(
        world.host.product.swarms.snapshot({ conversationId: execChatId }),
      ).swarm.done;

    // Start task -> Round 1 `[done]` -> Bug Review `needs_fix` -> `waiting_fix` reopens Swarm -> Round 2 `[done]` -> `clean` -> `in_review`!
    await world.call("tasks", "update", {
      taskId: swarmTask.id,
      status: "todo",
    });

    await until(() => {
      const detail = world.host.product.tasks.board.detail(swarmTask.id);
      return (
        detail?.status === "in_review" && detail.bugReview?.phase === "passed"
      );
    }, "swarm task passes Bug Review round 2 after waiting_fix reopen");

    expect(coordRounds).toBe(2);
    expect(reviewRounds).toBe(2);
    expect(round2State.doneBeforePost).toBeNull();
    expect(round2State.postRefused).toBe(false);

    const finalDetail = expectPresent(
      world.host.product.tasks.board.detail(swarmTask.id),
    );
    expect(finalDetail.bugReview?.round).toBe(2);
    expect(finalDetail.bugReview?.fixedCount).toBe(1);

    const finalSnap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: execChatId,
      }),
    );
    expect(finalSnap.swarm.done?.summary).toBe(
      "Round 2 repaired and verified.",
    );
  });

  it("publishes a settled Coordinator ask and clears it on a task chat reply", async () => {
    const hold = Promise.withResolvers<void>();
    const posted = Promise.withResolvers<void>();
    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        if (
          turn.input.includes("ASK_ONCE") &&
          !turn.input.includes("ANSWER_NOW")
        ) {
          const tools = expectPresent(await toolsOf(turn));
          await tools.call("swarm_post", { text: "@you which next?" });
          posted.resolve();
          await hold.promise;
        }
        turn.say("Waiting.");
      }),
    );
    const world = track(await World.start({ runtimes, timer: false }));
    await world.follow("swarms");
    const { project } = await world.project();
    const agent = await world.agent("Ask");
    const task = await world.createTask({
      projectId: project.id,
      status: "backlog",
      tasks: [{ title: "ASK_ONCE", assignee: agent.id }],
    });
    await world.call("tasks", "enableSwarm", { taskId: task.id });
    await world.call("tasks", "update", { taskId: task.id, status: "todo" });
    await posted.promise;
    const asks = () =>
      section<SwarmSummaryView[]>(world.client, "swarms", "list")?.find(
        (s) => s.taskId === task.id,
      )?.asks;
    hold.resolve();
    await until(() => asks()?.length === 1, "settled ask published");
    await world.send({
      conversationId: expectPresent(task.executionConversationId),
      text: "ANSWER_NOW",
    });
    await until(() => asks()?.length === 0, "answer clears the task ask");
  });

  it("blocks wire mutations and killed-worker MCP escalation, excludes workers from memory search, and guards switchTaskAgent without swarm.json", async () => {
    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        const sysPrompt = turn.options.appendSystemPrompt ?? "";
        if (
          turn.input.includes("GUARDRAILS_SWARM_TASK") &&
          tools !== undefined
        ) {
          const added = await tools.call("swarm_add", {
            name: "guardworker",
            brief: "Run guardrails check",
            title: "Guardrails Swarm",
          });
          expect(added.refused).toBe(false);
          turn.say("Spawned guardworker.");
          return;
        }
        if (sysPrompt.includes("You are @guardworker in swarm")) {
          turn.say("WORKER_MEMORY_LEAK_CANARY_XYZ");
          return;
        }
        turn.say("ORDINARY_MEMORY_CANARY_ABC");
      }),
    );

    const world = track(await World.start({ runtimes, timer: false }));
    const {
      agent,
      project,
      conversation: projectChat,
    } = await world.chat("GuardAgent");
    const altAgent = await world.agent("AltGuardAgent");

    // Seed an ordinary project chat message for memory search contrast.
    await world.call("conversations", "setMemory", { logIndexEnabled: true });
    const projSent = await world.send({
      conversationId: projectChat.id,
      text: "ORDINARY_MEMORY_CANARY_ABC",
    });
    await world.settled(
      projectChat.id,
      expectPresent(projSent.replies[0]).id,
      "done",
    );

    const task = await world.createTask({
      projectId: project.project.id,
      status: "backlog",
      tasks: [{ title: "GUARDRAILS_SWARM_TASK", assignee: agent.id }],
    });
    await world.call("tasks", "enableSwarm", { taskId: task.id });
    const execChatId = expectPresent(task.executionConversationId);
    await world.call("tasks", "update", { taskId: task.id, status: "todo" });

    await until(
      () =>
        world.host.product.tasks.board.detail(task.id)?.runs[0]?.status ===
          "completed" &&
        world.host.product.engine.timeline.active().length === 0,
      "guardrails swarm worker finishes initial turn",
    );

    const snap = expectSnapshot(
      await world.call<SwarmResults["get"]>("swarms", "get", {
        conversationId: execChatId,
      }),
    );
    const workerMember = expectPresent(
      snap.members.find((m) => m.name === "guardworker"),
    );
    const workerConvId = workerMember.conversationId;

    // P1 #2: Worker chat content never leaks into project `conversations.searchMemory`.
    world.host.product.memoryLog.syncStrict();
    const ordinarySearch = await world.call<
      ConversationResults["searchMemory"]
    >("conversations", "searchMemory", {
      conversationId: projectChat.id,
      query: "ORDINARY_MEMORY_CANARY_ABC",
    });
    expect(ordinarySearch.hits.length).toBeGreaterThan(0);
    const leakedSearch = await world.call<ConversationResults["searchMemory"]>(
      "conversations",
      "searchMemory",
      {
        conversationId: projectChat.id,
        query: "WORKER_MEMORY_LEAK_CANARY_XYZ",
      },
    );
    expect(leakedSearch.hits).toEqual([]);

    // P1 #3: Worker chat abilities disable edit/reset and wire RPCs refuse metadata/history mutations.
    await world.follow(`conversations.${workerConvId}`);
    const workerInfo = section<{
      id: string;
      abilities: {
        edit: boolean;
        reset: string;
        switchAgent: boolean;
        address: boolean;
      };
    } | null>(world.client, `conversations.${workerConvId}`, "info");
    expect(workerInfo?.abilities).toMatchObject({
      edit: false,
      reset: "none",
      switchAgent: false,
      address: false,
    });

    await refused(
      world.call("conversations", "update", {
        conversationId: workerConvId,
        archived: true,
      }),
      "task_chat",
    );
    await refused(
      world.call("conversations", "regenerateName", {
        conversationId: workerConvId,
      }),
      "task_chat",
    );
    await refused(
      world.call("conversations", "resetContext", {
        conversationId: workerConvId,
      }),
      "task_chat",
    );
    const firstMsgId = expectPresent(
      world.host.product.engine.timeline.after(workerConvId, 0)[0]?.id,
    );
    await refused(
      world.call("conversations", "rewind", {
        conversationId: workerConvId,
        messageId: firstMsgId,
        text: "edited",
      }),
      "task_chat",
    );
    await refused(
      world.call("conversations", "retract", {
        conversationId: workerConvId,
        messageId: firstMsgId,
      }),
      "task_chat",
    );

    // Worker `conversations.setModelOverride` STILL works.
    await world.call("conversations", "setModelOverride", {
      conversationId: workerConvId,
      agentId: agent.id,
      model: "claude:claude-opus-4-6",
    });
    expect(
      world.host.product.engine.conversations.get(workerConvId)?.modelOverride,
    ).toBe("claude:claude-opus-4-6");

    // P1 #3: Killed worker NEVER falls through to `conversationTools` (`draft_task`, `manage_schedule`, etc.).
    await world.call("swarms", "kill", {
      swarmId: snap.swarm.id,
      name: "guardworker",
    });
    await refused(
      world.send({ conversationId: workerConvId, text: "resume" }),
      "swarm_inactive",
    );
    await refused(
      world.call("taskWorkspace", "status", { conversationId: workerConvId }),
      "no_workspace",
    );

    // Nit (`task-read-wire.ts`): `switchTaskAgent` refuses agent swap on a Swarm task even if `isSwarmConversation` returns false.
    const spySwarmConv = vi
      .spyOn(world.host.product.swarms, "isSwarmConversation")
      .mockReturnValue(false);
    try {
      await refused(
        world.call("conversations", "switchTaskAgent", {
          conversationId: execChatId,
          previousAgentId: agent.id,
          agentId: altAgent.id,
        }),
        "swarm_active",
      );
    } finally {
      spySwarmConv.mockRestore();
    }
  });

  it("defers enableSwarm release while task run is mid-open() and reloads Swarm tools cleanly on the next turn", async () => {
    const openStarted = Promise.withResolvers<void>();
    const releaseOpen = Promise.withResolvers<void>();
    let gatedFirstOpen = false;
    const seenTurns: {
      readonly resume: string | undefined;
      readonly hasSwarmTools: boolean;
    }[] = [];

    const baseRuntime = runtimeOf("claude", async (turn) => {
      const info = await mcpInfoOf(turn);
      seenTurns.push({
        resume: turn.options.resume,
        hasSwarmTools: info.names.includes("swarm_add"),
      });
      turn.say(`Turn ${String(seenTurns.length)} ok.`);
    });
    const gatedRuntime: typeof baseRuntime = {
      ...baseRuntime,
      session: async (installation, options, context) => {
        if (!gatedFirstOpen) {
          gatedFirstOpen = true;
          openStarted.resolve();
          await releaseOpen.promise;
        }
        return baseRuntime.session(installation, options, context);
      },
    };

    const world = track(
      await World.start({ runtimes: registryOf(gatedRuntime), timer: false }),
    );
    try {
      const { project } = await world.project();
      const worker = await world.agent("OpenRaceWorker");
      const task = await world.createTask({
        projectId: project.id,
        tasks: [{ title: "OPEN_RACE_SWARM_SWITCH", assignee: worker.id }],
      });
      const execChatId = expectPresent(task.executionConversationId);

      // Pause while the task's first run is inside `sessions.open()`.
      await openStarted.promise;
      await world.call("tasks", "enableSwarm", { taskId: task.id });
      releaseOpen.resolve();

      await until(
        () =>
          world.host.product.tasks.board.detail(task.id)?.runs[0]?.status ===
          "completed",
        "initial run completes without abort after mid-open enableSwarm",
      );
      expect(world.host.product.tasks.board.detail(task.id)?.status).toBe(
        "in_progress",
      );

      const sessionId = expectPresent(
        world.host.product.tasks.board.detail(task.id)?.runs[0]?.sessionId,
      );
      const nativeId = expectPresent(
        world.host.product.sessions.get(sessionId)?.nativeId,
      );

      // Next turn resumes the exact same nativeId with Swarm tools loaded.
      await world.send({
        conversationId: execChatId,
        text: "AFTER_MID_OPEN_SWITCH",
      });
      await until(
        () => seenTurns.length === 2,
        "second turn runs with reloaded Swarm tools",
      );
      expect(seenTurns).toEqual([
        { resume: undefined, hasSwarmTools: false },
        { resume: nativeId, hasSwarmTools: true },
      ]);
    } finally {
      releaseOpen.resolve();
    }
  });

  it("stops active inherit Swarm workers in finish_task BEFORE Bug Review captures its workspace snapshot", async () => {
    const workerStarted = Promise.withResolvers<void>();
    const releaseWorker = Promise.withResolvers<void>();
    let workerAbortedBeforeReview = false;
    let workerSignalAborted = false;

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        const names = tools === undefined ? [] : await tools.names();
        const sysPrompt = turn.options.appendSystemPrompt ?? "";

        if (names.includes("submit_bug_review") && tools !== undefined) {
          workerAbortedBeforeReview = workerSignalAborted;
          const res = await tools.call("submit_bug_review", {
            verdict: "clean",
            summary: "Workspace clean and stable.",
            findings: [],
          });
          turn.say(res.text);
          return;
        }
        if (sysPrompt.includes("You are @mutator in swarm")) {
          workerStarted.resolve();
          await new Promise<void>((resolve) => {
            if (turn.signal.aborted) {
              workerSignalAborted = true;
              resolve();
              return;
            }
            turn.signal.addEventListener("abort", () => {
              workerSignalAborted = true;
              resolve();
            });
            void releaseWorker.promise.then(resolve);
          });
          // Only mutate if NOT aborted (verifies stop arrived before Bug Review snapshot).
          if (!workerSignalAborted) {
            writeFileSync(join(turn.options.cwd, "late-mutation.txt"), "bad\n");
          }
          return;
        }
        if (
          names.includes("finish_task") &&
          tools !== undefined &&
          turn.input.includes("FINISH_TASK_STOPS_WORKERS")
        ) {
          writeFileSync(join(turn.options.cwd, "feature.txt"), "ready\n");
          const added = await tools.call("swarm_add", {
            name: "mutator",
            brief: "Long running inherit worker",
            workspace: "inherit",
            title: "Finish Task Stop Swarm",
          });
          expect(added.refused).toBe(false);
          await workerStarted.promise;
          const finished = await tools.call("finish_task", {
            status: "in_review",
            summary: "Submitted via finish_task while worker running.",
          });
          expect(finished.refused).toBe(false);
          turn.say("Submitted.");
          return;
        }
        turn.say("ok");
      }),
    );

    const world = track(await World.start({ runtimes, timer: false }));
    try {
      const repoDir = join(world.dataDir, "finish-stop-repo");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const coord = await world.agent("FinishCoord");
      const reviewer = await world.agent("FinishReviewer");

      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          status: "backlog",
          tasks: [
            {
              title: "FINISH_TASK_STOPS_WORKERS",
              assignee: coord.id,
              bugReview: { enabled: true, assignee: reviewer.id },
            },
          ],
        },
      );
      const swarmTask = expectPresent(created.tasks[0]);
      await world.call("tasks", "enableSwarm", { taskId: swarmTask.id });
      const execChatId = expectPresent(swarmTask.executionConversationId);

      await world.call("tasks", "update", {
        taskId: swarmTask.id,
        status: "todo",
      });

      await until(() => {
        const detail = world.host.product.tasks.board.detail(swarmTask.id);
        return (
          detail?.status === "in_review" && detail.bugReview?.phase === "passed"
        );
      }, "Bug Review passes cleanly after finish_task stopped worker");

      expect(workerAbortedBeforeReview).toBe(true);
      const snap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          conversationId: execChatId,
        }),
      );
      expect(snap.members.find((m) => m.name === "mutator")?.state).not.toBe(
        "killed",
      );
      const revertNotice = world.host.product.engine.timeline
        .after(execChatId, 0)
        .find((row) => row.data.code === "bug_review_write_reverted");
      expect(revertNotice).toBeUndefined();
    } finally {
      releaseWorker.resolve();
    }
  });

  it("routes 2-dir project Swarm workers cleanly in WorkspaceBindings and allows projects.removeDirectory after task deletion", async () => {
    let dirBPath = "";
    let workerBPath = "";

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        const sysPrompt = turn.options.appendSystemPrompt ?? "";
        if (
          turn.input.includes("TWO_DIR_SWARM_BINDINGS") &&
          tools !== undefined
        ) {
          const added = await tools.call("swarm_add", {
            name: "dirbworker",
            brief: "Work in dirB",
            workspace: "share",
            cwd: dirBPath,
            title: "Two Dir Swarm",
          });
          expect(added.refused).toBe(false);
          turn.say("Spawned dirB worker.");
          return;
        }
        if (sysPrompt.includes("You are @dirbworker in swarm")) {
          workerBPath = turn.options.cwd;
          writeFileSync(join(turn.options.cwd, "worker-b-change.txt"), "b\n");
          turn.say("Edited dirB worktree.");
          return;
        }
        turn.say("ok");
      }),
    );

    const world = track(await World.start({ runtimes, timer: false }));
    const reposRoot = mkdtempSync(join(tmpdir(), "swarm-two-dir-"));
    try {
      const dirA = join(reposRoot, "two-dir-a");
      const dirB = join(reposRoot, "two-dir-b");
      dirBPath = dirB;
      initGitRepo(dirA);
      initGitRepo(dirB);

      const createdProj = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: dirA },
      );
      const addedDirB = await world.call<ProjectResults["addDirectory"]>(
        "projects",
        "addDirectory",
        { projectId: createdProj.project.id, path: dirB },
      );
      const projectId = createdProj.project.id;
      const dirAId = expectPresent(createdProj.project.primaryDirectoryId);
      const dirBId = addedDirB.directory.id;
      const workerAgent = await world.agent("TwoDirAgent");

      const swarmTask = await world.createTask({
        projectId,
        directoryIds: [dirAId, dirBId],
        status: "backlog",
        tasks: [{ title: "TWO_DIR_SWARM_BINDINGS", assignee: workerAgent.id }],
      });
      await world.call("tasks", "enableSwarm", { taskId: swarmTask.id });
      const execChatId = expectPresent(swarmTask.executionConversationId);
      await world.call("tasks", "update", {
        taskId: swarmTask.id,
        status: "todo",
      });

      await until(
        () =>
          workerBPath !== "" &&
          world.host.product.tasks.board.detail(swarmTask.id)?.runs[0]
            ?.status === "completed" &&
          world.host.product.engine.timeline.active().length === 0,
        "dirB share worker finishes editing",
      );

      writeFileSync(join(dirA, "dir-a-only.txt"), "a\n");

      const snap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          conversationId: execChatId,
        }),
      );
      const workerConvId = expectPresent(
        snap.members.find((m) => m.name === "dirbworker")?.conversationId,
      );

      const defaultStatus = await world.call<TaskWorkspaceResults["status"]>(
        "taskWorkspace",
        "status",
        { conversationId: workerConvId },
      );
      expect(defaultStatus.changes.map((c) => c.path)).toContain(
        "worker-b-change.txt",
      );
      expect(defaultStatus.changes.map((c) => c.path)).not.toContain(
        "dir-a-only.txt",
      );

      const dirBStatus = await world.call<TaskWorkspaceResults["status"]>(
        "taskWorkspace",
        "status",
        { conversationId: workerConvId, directoryId: dirBId },
      );
      expect(dirBStatus.changes.map((c) => c.path)).toContain(
        "worker-b-change.txt",
      );

      const dirAStatus = await world.call<TaskWorkspaceResults["status"]>(
        "taskWorkspace",
        "status",
        { conversationId: workerConvId, directoryId: dirAId },
      );
      expect(dirAStatus.changes.map((c) => c.path)).toContain("dir-a-only.txt");
      expect(dirAStatus.changes.map((c) => c.path)).not.toContain(
        "worker-b-change.txt",
      );

      // Deleting the task retires the hidden worker chat; its `conversation_directory` rows must NOT block `projects.removeDirectory`.
      await world.call("tasks", "delete", { taskId: swarmTask.id });
      const removedDir = await world.call<ProjectResults["removeDirectory"]>(
        "projects",
        "removeDirectory",
        { projectId, directoryId: dirBId },
      );
      expect(removedDir.project.directories?.map((d) => d.id)).toEqual([
        dirAId,
      ]);
    } finally {
      rmSync(reposRoot, { recursive: true, force: true });
    }
  });

  it("syncs Coordinator swarm_model to task.modelOverride, avoids double stopAll on conversations.stop, and reopens in_review task on direct @worker post", async () => {
    let now = Date.UTC(2026, 11, 22, 15, 0, 0);
    const coordModels: (string | undefined)[] = [];
    const coordRunning = Promise.withResolvers<void>();
    const workerRunning = Promise.withResolvers<void>();
    const holdStop = Promise.withResolvers<void>();
    let reopenWorkerRan = false;

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        const tools = await toolsOf(turn);
        const sysPrompt = turn.options.appendSystemPrompt ?? "";

        if (sysPrompt.includes("You are @helper in swarm")) {
          if (turn.input.includes("HOLD_FOR_FULL_STOP")) {
            workerRunning.resolve();
            await new Promise<void>((resolve) => {
              if (turn.signal.aborted) {
                resolve();
                return;
              }
              turn.signal.addEventListener("abort", () => {
                resolve();
              });
              void holdStop.promise.then(resolve);
            });
            return;
          }
          if (turn.input.includes("REOPEN_DIRECT_WORKER")) {
            reopenWorkerRan = true;
            turn.say("Reopened worker handled follow-up.");
            return;
          }
          turn.say("Helper ready.");
          return;
        }

        if (turn.input.includes("VERIFY_COORDINATOR_MODEL")) {
          coordModels.push(turn.options.model);
          turn.say("Verified new model.");
          return;
        }
        if (turn.input.includes("COORD_HOLD_FOR_STOP")) {
          coordRunning.resolve();
          await new Promise<void>((resolve) => {
            if (turn.signal.aborted) {
              resolve();
              return;
            }
            turn.signal.addEventListener("abort", () => {
              resolve();
            });
            void holdStop.promise.then(resolve);
          });
          return;
        }
        if (
          turn.input.includes("MARK_DONE_FOR_REOPEN") &&
          tools !== undefined
        ) {
          const posted = await tools.call("swarm_post", {
            text: "[done] Ready for human review.",
          });
          expect(posted.refused).toBe(false);
          turn.say("Marked done.");
          return;
        }
        if (
          turn.input.includes("MODEL_STOP_REOPEN_SWARM") &&
          tools !== undefined
        ) {
          coordModels.push(turn.options.model);
          const added = await tools.call("swarm_add", {
            name: "helper",
            brief: "Help with task",
            title: "Sync Swarm",
          });
          expect(added.refused).toBe(false);
          turn.say("Spawned helper.");
          return;
        }
        turn.say("ok");
      }),
    );

    const world = track(
      await World.start({ runtimes, now: () => now, timer: false }),
    );
    try {
      const { project } = await world.project();
      const agent = await world.agent("SyncAgent");
      const task = await world.createTask({
        projectId: project.id,
        status: "backlog",
        tasks: [{ title: "MODEL_STOP_REOPEN_SWARM", assignee: agent.id }],
      });
      await world.call("tasks", "enableSwarm", { taskId: task.id });
      const execChatId = expectPresent(task.executionConversationId);

      await world.call("tasks", "update", { taskId: task.id, status: "todo" });
      await until(
        () =>
          world.host.product.tasks.board.detail(task.id)?.runs[0]?.status ===
            "completed" &&
          world.host.product.engine.timeline.active().length === 0,
        "initial swarm setup turn finishes",
      );

      // P1 #8: Switching Coordinator model via SwarmService updates `task.modelOverride` and next Coordinator run uses it!
      const snap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          conversationId: execChatId,
        }),
      );
      await world.host.product.swarms.model(
        { kind: "you" },
        {
          swarmId: snap.swarm.id,
          name: "coordinator",
          model: "claude-opus-4-6",
        },
      );
      expect(
        world.host.product.tasks.board.detail(task.id)?.modelOverride,
      ).toBe("claude:claude-opus-4-6");
      await world.send({
        conversationId: execChatId,
        text: "VERIFY_COORDINATOR_MODEL",
      });
      await until(
        () =>
          coordModels.length === 2 &&
          world.host.product.tasks.board.detail(task.id)?.runs[1]?.status ===
            "completed",
        "second coordinator turn executes on switched model",
      );
      expect(coordModels[1]).toBe("claude-opus-4-6");

      // P2 #10: `conversations.stop` on a running Swarm Coordinator invokes `stopAllByTask` ONCE and unwinds both!
      const helperConvId = expectPresent(
        snap.members.find((m) => m.name === "helper")?.conversationId,
      );
      await world.send({
        conversationId: helperConvId,
        text: "HOLD_FOR_FULL_STOP",
      });
      await world.send({
        conversationId: execChatId,
        text: "COORD_HOLD_FOR_STOP",
      });
      await Promise.all([coordRunning.promise, workerRunning.promise]);

      const stopAllSpy = vi.spyOn(world.host.product.swarms, "stopAllByTask");
      try {
        await world.call("conversations", "stop", {
          conversationId: execChatId,
        });
        expect(stopAllSpy).toHaveBeenCalledTimes(1);
      } finally {
        stopAllSpy.mockRestore();
      }
      expect(world.host.product.tasks.hasOpenExecutorRun(task.id)).toBe(false);
      await until(
        () =>
          world.host.product.engine.timeline.active(helperConvId).length === 0,
        "helper worker stopped cleanly",
      );

      // P2 #13: Direct `@worker` post on an `in_review` Swarm reopens Swarm AND returns task to `in_progress`!
      await world.send({
        conversationId: execChatId,
        text: "MARK_DONE_FOR_REOPEN",
      });
      await until(
        () =>
          world.host.product.tasks.board.detail(task.id)?.status ===
          "in_review",
        "task moves to in_review on [done]",
      );
      const doneSnap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          swarmId: snap.swarm.id,
        }),
      );
      expect(doneSnap.swarm.done).not.toBeNull();

      await world.call("swarms", "post", {
        swarmId: snap.swarm.id,
        text: "@helper REOPEN_DIRECT_WORKER",
      });
      expect(world.host.product.tasks.board.detail(task.id)?.status).toBe(
        "in_progress",
      );
      const reopenedSnap = expectSnapshot(
        await world.call<SwarmResults["get"]>("swarms", "get", {
          swarmId: snap.swarm.id,
        }),
      );
      expect(reopenedSnap.swarm.done).toBeNull();

      await world.host.product.swarms.sweep();
      now += SETTLE_STEP_MS;
      await world.host.product.swarms.sweep();
      await until(
        () =>
          reopenWorkerRan &&
          world.host.product.engine.timeline.active().length === 0,
        "reopened @helper completes direct follow-up",
      );
    } finally {
      holdStop.resolve();
    }
  });
});
