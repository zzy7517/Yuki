/*
 * Worker collaboration guardrails:
 * 1. Same-turn reverse `message_worker` anti-ping-pong protection:
 *    - When Worker A's `message_worker` drives Worker B's current turn, Worker B cannot call
 *      `message_worker` back to A in that same turn, while messaging a third Worker C or calling
 *      `report_to_leader` / `finish_task` remains allowed.
 *    - Legitimate parent replies (`ask_leader` / `report_to_leader` -> parent `message_worker`)
 *      are NOT blocked.
 *    - A new human message clears the reverse-sender restriction.
 * 2. Automated delegation / messaging chain-depth budget:
 *    - Counts hops since the last human message across `create_subtask`, `draft_task`,
 *      `message_worker`, and auto-woken Global Leader follow-ups.
 *    - Appends an objective budget reminder starting at hop 8 (`CHAIN_DEPTH_SOFT_THRESHOLD`).
 *    - Refuses hop 17 (`> CHAIN_DEPTH_HARD_LIMIT = 16`) with a human-intervention prompt while
 *      still allowing `finish_task` and `report_to_leader`.
 *    - Resets to 0 when the human sends a new message.
 */
import { expectPresent } from "../../../test/expect-present";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  BoardTaskDetail,
  TaskResults,
  TaskRunView,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNoReverseMessageWorker,
  CHAIN_DEPTH_HARD_LIMIT,
  CHAIN_DEPTH_SOFT_THRESHOLD,
  checkChainDepthBudget,
  deriveTurnOrchestrationState,
} from "../src/tasks/worker-messages";
import { toolsOf, type Tools } from "./tools";
import { registryOf, runtimeOf, section, until, World } from "./world";

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), "# repo\n");
  for (const args of [
    ["init", "--quiet", "-b", "main"],
    ["add", "."],
    ["commit", "--quiet", "-m", "Initial"],
  ]) {
    execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.name=Tests",
        "-c",
        "user.email=tests@example.invalid",
        ...args,
      ],
      { encoding: "utf8" },
    );
  }
}

const taskDetail = (
  world: World,
  taskId: string,
): BoardTaskDetail | undefined =>
  section<BoardTaskDetail | undefined>(world.client, `tasks.${taskId}`, "task");

const taskRuns = (world: World, taskId: string): TaskRunView[] =>
  taskDetail(world, taskId)?.runs ?? [];

async function waitRun(
  world: World,
  taskId: string,
  status: TaskRunView["status"],
  index = 0,
): Promise<TaskRunView> {
  await until(
    () => taskRuns(world, taskId)[index]?.status === status,
    `run #${index} of ${taskId} to be ${status} (is ${taskRuns(world, taskId)[index]?.status ?? "none"})`,
    20_000,
  );
  return expectPresent(taskRuns(world, taskId)[index]);
}

describe("Worker orchestration guardrails unit tests", () => {
  it("derives reverse-sender and chain depth accurately and resets on human messages", () => {
    // 1. Initial task creation depth (no follow-up inputs).
    const initial = deriveTurnOrchestrationState(5, []);
    expect(initial.chainDepth).toBe(5);
    expect(initial.messageWorkerSenders.size).toBe(0);

    // 2. Driven by message_worker from task A -> blocks reverse to A, allows C.
    const fromWorkerMsg = deriveTurnOrchestrationState(0, [
      {
        author: "agent",
        data: {
          taskRole: "worker",
          sourceTaskId: "task-a",
          sourceTaskNumber: 1,
          workerMessageKind: "message",
          chainDepth: 7,
        },
      },
    ]);
    expect(fromWorkerMsg.chainDepth).toBe(7);
    expect(() => {
      assertNoReverseMessageWorker(fromWorkerMsg, "task-a", 1);
    }).toThrow(/Reverse message_worker to #1 is forbidden in this turn/u);
    expect(() => {
      assertNoReverseMessageWorker(fromWorkerMsg, "task-c", 3);
    }).not.toThrow();

    // 3. Driven by ask_leader / report_to_leader -> carries chainDepth, does NOT block parent replying via message_worker.
    const fromSubtaskQuestion = deriveTurnOrchestrationState(0, [
      {
        author: "agent",
        data: {
          taskRole: "worker",
          sourceTaskId: "task-child",
          sourceTaskNumber: 2,
          workerMessageKind: "question",
          chainDepth: 4,
        },
      },
    ]);
    expect(fromSubtaskQuestion.chainDepth).toBe(4);
    expect(fromSubtaskQuestion.messageWorkerSenders.size).toBe(0);
    expect(() => {
      assertNoReverseMessageWorker(fromSubtaskQuestion, "task-child", 2);
    }).not.toThrow();

    // 4. Human message arriving after a Worker message resets depth to 0 and clears reverse block.
    const resetByHuman = deriveTurnOrchestrationState(0, [
      {
        author: "agent",
        data: {
          taskRole: "worker",
          sourceTaskId: "task-a",
          sourceTaskNumber: 1,
          workerMessageKind: "message",
          chainDepth: 15,
        },
      },
      { author: "user", data: {} },
    ]);
    expect(resetByHuman.chainDepth).toBe(0);
    expect(resetByHuman.messageWorkerSenders.size).toBe(0);
    expect(() => {
      assertNoReverseMessageWorker(resetByHuman, "task-a", 1);
    }).not.toThrow();
  });

  it("enforces soft reminder at hop 8 and hard refusal past hop 16", () => {
    expect(CHAIN_DEPTH_SOFT_THRESHOLD).toBe(8);
    expect(CHAIN_DEPTH_HARD_LIMIT).toBe(16);

    const hop7 = checkChainDepthBudget(6);
    expect(hop7.nextDepth).toBe(7);
    expect(hop7.remaining).toBe(9);
    expect(hop7.reminder).toBeUndefined();

    const hop8 = checkChainDepthBudget(7);
    expect(hop8.nextDepth).toBe(8);
    expect(hop8.remaining).toBe(8);
    expect(hop8.reminder).toContain("hop 8/16");
    expect(hop8.reminder).toContain("8 remaining");

    const hop16 = checkChainDepthBudget(15);
    expect(hop16.nextDepth).toBe(16);
    expect(hop16.remaining).toBe(0);
    expect(hop16.reminder).toContain("hop 16/16");
    expect(hop16.reminder).toContain("0 remaining");

    expect(() => checkChainDepthBudget(16)).toThrow(
      /Delegation chain depth limit \(16\/16\) reached/u,
    );
  });
});

describe("Worker orchestration guardrails host integration", () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.stop();
    world = undefined;
  });

  it("blocks same-turn reverse message_worker while allowing third-party messages, parent answers to ask_leader, child report_to_leader, and post-human replies", async () => {
    const results: Record<string, { text: string; refused: boolean }> = {};
    let taskANum = 0;
    let taskBNum = 0;
    let taskCNum = 0;
    let childNum = 0;

    const turn = async (said: ScriptedTurn) => {
      const tools = (await toolsOf(said)) as Tools;
      const input = said.input;

      if (input.includes("WORKER_A_START")) {
        results.aToB = await tools.call("message_worker", {
          task: `#${taskBNum}`,
          body: "PING_FROM_A",
        });
        await tools.call("finish_task", { summary: "A sent ping to B." });
        said.say("A sent ping to B.");
        return;
      }

      if (input.includes("WORKER_B_START")) {
        said.say("B ready.");
        return;
      }

      if (input.includes("PING_FROM_A")) {
        // Same-turn reverse back to A -> MUST be refused!
        results.bReverseToA = await tools.call("message_worker", {
          task: `#${taskANum}`,
          body: "Reverse ping back to A",
        });
        // Messaging a DIFFERENT Worker C in the same turn -> ALLOWED!
        results.bForwardToC = await tools.call("message_worker", {
          task: `#${taskCNum}`,
          body: "FORWARD_TO_C",
        });
        said.say("B handled A without ping-pong.");
        return;
      }

      if (input.includes("HUMAN_UNBLOCK_B")) {
        // Human message cleared reverse-sender state -> B can now message A!
        results.bToAAfterHuman = await tools.call("message_worker", {
          task: `#${taskANum}`,
          body: "Follow-up after human check-in",
        });
        await tools.call("finish_task", { summary: "B sent follow-up." });
        said.say("B sent follow-up.");
        return;
      }

      if (input.includes("PARENT_START")) {
        results.parentCreateChild = await tools.call("create_subtask", {
          title: "Child worker",
          goal: "CHILD_START",
          acceptance: "Ask parent and report back",
        });
        said.say("Parent delegated child.");
        return;
      }

      if (input.includes("CHILD_START")) {
        results.childAskParent = await tools.call("ask_leader", {
          question: "CHILD_QUESTION_FOR_PARENT",
        });
        said.say("Child waiting for parent.");
        return;
      }

      if (input.includes("CHILD_QUESTION_FOR_PARENT")) {
        // Parent answering child's `ask_leader` via `message_worker` -> ALLOWED (not ping-pong)!
        results.parentAnswerChild = await tools.call("message_worker", {
          task: `#${childNum}`,
          body: "PARENT_ANSWER_TO_CHILD",
        });
        said.say("Parent answered child.");
        return;
      }

      if (input.includes("PARENT_ANSWER_TO_CHILD")) {
        // Child's turn was driven by parent's `message_worker`:
        // reverse `message_worker` back to parent is REFUSED, while `report_to_leader` is ALLOWED!
        results.childReverseMsgToParent = await tools.call("message_worker", {
          task: `#${taskANum}`,
          body: "Should not reverse message_worker to parent",
        });
        results.childReportToParent = await tools.call("report_to_leader", {
          body: "Legitimate child report back to parent",
        });
        await tools.call("finish_task", { summary: "Child done." });
        said.say("Child done.");
        return;
      }

      said.say("Ack.");
    };

    world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
    });
    const repoDir = join(world.dataDir, "repo-reverse");
    initGitRepo(repoDir);
    const { project } = await world.project(repoDir);
    const ada = await world.agent("Ada", "claude");
    await world.call("tasks", "setSettings", { createTasksDirectly: true });

    // Part 1: Peer Workers A, B, C
    const created = await world.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        { title: "Worker B", description: "WORKER_B_START", assignee: ada.id },
        { title: "Worker C", description: "WORKER_C_START", assignee: ada.id },
      ],
    });
    const taskB = expectPresent(created.tasks[0]);
    const taskC = expectPresent(created.tasks[1]);
    taskBNum = taskB.number;
    taskCNum = taskC.number;
    await world.follow(`tasks.${taskB.id}`);
    await world.follow(`tasks.${taskC.id}`);
    await waitRun(world, taskB.id, "completed", 0);
    await waitRun(world, taskC.id, "completed", 0);

    const createdA = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.id,
        tasks: [
          {
            title: "Worker A",
            description: "WORKER_A_START",
            assignee: ada.id,
          },
        ],
      },
    );
    const taskA = expectPresent(createdA.tasks[0]);
    taskANum = taskA.number;
    await world.follow(`tasks.${taskA.id}`);
    await waitRun(world, taskA.id, "completed", 0);
    await waitRun(world, taskB.id, "completed", 1);
    await waitRun(world, taskC.id, "completed", 1);

    expect(results.aToB?.refused).toBe(false);
    expect(results.bReverseToA?.refused).toBe(true);
    expect(results.bReverseToA?.text).toMatch(/Reverse message_worker/u);
    expect(results.bForwardToC?.refused).toBe(false);

    // Human message resets reverse block on B -> B can now message A.
    await world.call("tasks", "update", {
      taskId: taskA.id,
      status: "in_progress",
    });
    await world.send({
      conversationId: expectPresent(
        expectPresent(taskDetail(world, taskB.id)).executionConversationId,
      ),
      text: "HUMAN_UNBLOCK_B",
    });
    await waitRun(world, taskB.id, "completed", 2);
    expect(results.bToAAfterHuman?.refused).toBe(false);

    // Part 2: Parent <-> Child (`ask_leader` -> parent `message_worker` answer -> child `report_to_leader` vs reverse `message_worker`)
    const parentMade = await world.call<TaskResults["create"]>(
      "tasks",
      "create",
      {
        projectId: project.id,
        tasks: [
          {
            title: "Parent task",
            description: "PARENT_START",
            assignee: ada.id,
          },
        ],
      },
    );
    const parentTask = expectPresent(parentMade.tasks[0]);
    taskANum = parentTask.number;
    await world.follow(`tasks.${parentTask.id}`);
    await waitRun(world, parentTask.id, "completed", 0);
    expect(results.parentCreateChild?.refused).toBe(false);

    const childTask = expectPresent(
      world.host.product.tasks.board
        .list()
        .find((t) => t.parentId === parentTask.id),
    );
    expect(childTask).toBeDefined();
    childNum = childTask.number;
    await world.follow(`tasks.${childTask.id}`);

    // Wait for child ask_leader -> parent answer -> child report_to_leader + finish_task.
    await waitRun(world, childTask.id, "completed", 1);
    expect(results.childAskParent?.refused).toBe(false);
    expect(results.parentAnswerChild?.refused).toBe(false);
    expect(results.childReverseMsgToParent?.refused).toBe(true);
    expect(results.childReverseMsgToParent?.text).toMatch(
      /Reverse message_worker/u,
    );
    expect(results.childReportToParent?.refused).toBe(false);
  }, 30_000);

  it("propagates delegation chain depth across create_subtask/message_worker/Leader, emits soft reminder at hop 8, blocks hop 17, and resets on human message", async () => {
    const hopReplies = new Map<number, { text: string; refused: boolean }>();
    let depth16MsgBlocked: { text: string; refused: boolean } | undefined;
    let depth16SubtaskBlocked: { text: string; refused: boolean } | undefined;
    let depth16ReportToLeader: { text: string; refused: boolean } | undefined;
    let leaderBlockedDispatch: { text: string; refused: boolean } | undefined;
    let leaderAfterHumanDispatch:
      | { text: string; refused: boolean }
      | undefined;
    let workerAfterHumanSubtask: { text: string; refused: boolean } | undefined;
    let depth16TaskId = "";
    let sideTargetNum = 0;
    let thirdTargetNum = 0;

    const turn = async (said: ScriptedTurn) => {
      const tools = (await toolsOf(said)) as Tools;
      const names = await tools.names();

      if (!names.includes("finish_task")) {
        // Global Leader turns
        const lastLine = said.input.trimEnd().split("\n").at(-1) ?? "";
        if (
          said.input.includes("DEPTH_16_REPORT") &&
          !lastLine.includes("HUMAN_RESET_LEADER")
        ) {
          leaderBlockedDispatch = await tools.call("draft_task", {
            project: "repo-chain",
            title: "Should fail at depth 16",
            goal: "Cannot dispatch hop 17",
            acceptance: "Blocked",
          });
          said.say("Leader hit chain cap.");
          return;
        }
        if (lastLine.includes("HUMAN_RESET_LEADER")) {
          leaderAfterHumanDispatch = await tools.call("draft_task", {
            project: "repo-chain",
            title: "Fresh task after human reset",
            goal: "NOOP_LEAF",
            acceptance: "Done",
            status: "backlog",
          });
          said.say("Leader dispatched after human reset.");
          return;
        }
        said.say("Leader ok.");
        return;
      }

      const hopMatch = /CHAIN_STEP_(\d+)/u.exec(said.input);
      if (hopMatch !== null && !said.input.includes("HUMAN_RESET_WORKER")) {
        const currentHop = Number(hopMatch[1]);
        if (currentHop < CHAIN_DEPTH_HARD_LIMIT - 1) {
          const nextHop = currentHop + 1;
          const res = await tools.call("create_subtask", {
            title: `Chain hop ${nextHop}`,
            goal: `CHAIN_STEP_${nextHop}`,
            acceptance: "Pass chain",
          });
          hopReplies.set(nextHop, res);
          said.say(`Delegated hop ${nextHop}.`);
          return;
        }
        if (currentHop === CHAIN_DEPTH_HARD_LIMIT - 1) {
          // Hop 15 -> hop 16 via `message_worker` to standalone Side Worker (which has no parent task,
          // so its `report_to_leader` routes directly to the Global Leader!).
          const res = await tools.call("message_worker", {
            task: `#${sideTargetNum}`,
            body: `CHAIN_STEP_${CHAIN_DEPTH_HARD_LIMIT}`,
          });
          hopReplies.set(CHAIN_DEPTH_HARD_LIMIT, res);
          said.say(`Messaged hop ${CHAIN_DEPTH_HARD_LIMIT}.`);
          return;
        }
        // At depth 16 (standalone Side Worker): further automatic delegation and Worker messaging
        // to another Worker MUST be refused, while `report_to_leader` to Global Leader MUST succeed!
        depth16SubtaskBlocked = await tools.call("create_subtask", {
          title: "Hop 17 refused",
          goal: "Should never run",
          acceptance: "Refused",
        });
        depth16MsgBlocked = await tools.call("message_worker", {
          task: `#${thirdTargetNum}`,
          body: "Hop 17 message refused",
        });
        depth16ReportToLeader = await tools.call("report_to_leader", {
          body: "DEPTH_16_REPORT: Need human decision to continue.",
        });
        said.say("Paused at depth 16.");
        return;
      }

      if (said.input.includes("HUMAN_RESET_WORKER")) {
        workerAfterHumanSubtask = await tools.call("create_subtask", {
          title: "Post-reset child",
          goal: "NOOP_LEAF",
          acceptance: "Created cleanly",
          status: "backlog",
        });
        await tools.call("finish_task", {
          summary: "Continued after human reset.",
        });
        said.say("Continued after human reset.");
        return;
      }

      said.say("Leaf ack.");
    };

    world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
      leaderReportBatch: {
        batchWindowMs: 50,
        rateLimitWindowMs: 1000,
        rateLimitMax: 5,
      },
    });
    const repoDir = join(world.dataDir, "repo-chain");
    initGitRepo(repoDir);
    const { project } = await world.project(repoDir);
    const leader = await world.agent("Leader", "claude");
    const worker = await world.agent("Worker", "claude");
    const opened = await world.call<{
      globalLeader: { conversationId: string; agentId: string };
    }>("conversations", "ensureGlobalLeader", { agentId: leader.id });
    const doorId = opened.globalLeader.conversationId;
    await world.follow(`conversations.${doorId}`);
    await world.call("tasks", "setSettings", { createTasksDirectly: true });

    const side = await world.call<TaskResults["create"]>("tasks", "create", {
      projectId: project.id,
      tasks: [
        { title: "Side Worker", description: "NOOP_LEAF", assignee: worker.id },
        {
          title: "Third Worker",
          description: "NOOP_LEAF",
          assignee: worker.id,
        },
      ],
    });
    const sideTask = expectPresent(side.tasks[0]);
    const thirdTask = expectPresent(side.tasks[1]);
    sideTargetNum = sideTask.number;
    thirdTargetNum = thirdTask.number;
    depth16TaskId = sideTask.id;
    await world.follow(`tasks.${sideTask.id}`);
    await world.follow(`tasks.${thirdTask.id}`);
    await waitRun(world, sideTask.id, "completed", 0);
    await waitRun(world, thirdTask.id, "completed", 0);

    // Seed a task directly at hop 6 (so the next hops cleanly test hop 7 -> hop 8 soft threshold -> ... -> hop 16 -> hop 17 hard cap quickly without spawning 16 git worktrees).
    const seedTask = expectPresent(
      world.host.product.tasks.board.make(
        {
          projectId: project.id,
          tasks: [
            {
              title: "Chain hop 6",
              description: "CHAIN_STEP_6",
              assignee: worker.id,
            },
          ],
          workspace: "local",
          chainDepth: 6,
        },
        { kind: "user", agentId: null },
      )[0],
    );
    await world.follow(`tasks.${seedTask.id}`);

    // Wait for the chain to reach depth 16, hit refusal on hop 17, and wake Leader with DEPTH_16_REPORT.
    await until(
      () => leaderBlockedDispatch !== undefined,
      "chain to reach depth 16 and Leader auto-wake refusal",
      30_000,
    );

    // Hop 7: below soft threshold -> no budget reminder.
    expect(hopReplies.get(7)?.refused).toBe(false);
    expect(hopReplies.get(7)?.text).not.toContain("[Chain budget:");

    // Hop 8: soft threshold reached -> objective remaining budget note attached!
    expect(hopReplies.get(8)?.refused).toBe(false);
    expect(hopReplies.get(8)?.text).toContain(
      "[Chain budget: hop 8/16 (8 remaining",
    );

    // Hop 16: final allowed hop -> 0 remaining warning attached.
    expect(hopReplies.get(16)?.refused).toBe(false);
    expect(hopReplies.get(16)?.text).toContain(
      "[Chain budget: hop 16/16 (0 remaining",
    );

    // At depth 16: both create_subtask and message_worker are refused, while report_to_leader succeeded!
    expect(depth16SubtaskBlocked?.refused).toBe(true);
    expect(depth16SubtaskBlocked?.text).toMatch(
      /Delegation chain depth limit \(16\/16\) reached/u,
    );
    expect(depth16MsgBlocked?.refused).toBe(true);
    expect(depth16MsgBlocked?.text).toMatch(
      /Delegation chain depth limit \(16\/16\) reached/u,
    );
    expect(depth16ReportToLeader?.refused).toBe(false);

    // Global Leader woken by depth-16 report inherited depth 16 -> cannot auto-dispatch hop 17!
    expect(leaderBlockedDispatch?.refused).toBe(true);
    expect(leaderBlockedDispatch?.text).toMatch(
      /Delegation chain depth limit \(16\/16\) reached/u,
    );

    // Human sends a new message to Leader -> resets Leader's chain depth to 0 -> dispatch succeeds with no budget warning!
    const sentLeader = await world.send({
      conversationId: doorId,
      text: "HUMAN_RESET_LEADER",
    });
    await world.settled(
      doorId,
      expectPresent(sentLeader.replies.at(-1)).id,
      "done",
    );
    expect(leaderAfterHumanDispatch?.refused).toBe(false);
    expect(leaderAfterHumanDispatch?.text).not.toContain("[Chain budget:");

    // Human sends a new message to the depth-16 Worker -> resets Worker's chain depth to 0 -> create_subtask succeeds!
    await waitRun(world, depth16TaskId, "completed", 1);
    await world.send({
      conversationId: expectPresent(
        expectPresent(taskDetail(world, depth16TaskId)).executionConversationId,
      ),
      text: "HUMAN_RESET_WORKER",
    });
    await waitRun(world, depth16TaskId, "completed", 2);
    expect(workerAfterHumanSubtask?.refused).toBe(false);
    expect(workerAfterHumanSubtask?.text).not.toContain("[Chain budget:");
  }, 45_000);
});
