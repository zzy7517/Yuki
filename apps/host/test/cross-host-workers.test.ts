/*
 * Cross-project and cross-host Worker discovery, messaging (`message_worker`), and delegation
 * (`create_subtask` / `draft_task`), including host-level anti-loop guardrails, `queue` default
 * delivery, machine mismatch refusals, offline SSH host queuing -> reconnect startup, and
 * cross-repository `derivedBase` protection.
 */
import { sqlText, rowOf, sqlNullableText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  BoardTaskDetail,
  ProjectResults,
  TaskActivityView,
  TaskResults,
  TaskRunView,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TaskGraph } from "../src/tasks/graph";
import {
  WORKER_MESSAGE_BURST_WINDOW_MS,
  WORKER_MESSAGE_MAX_BODY_BYTES,
  WORKER_MESSAGE_MAX_INBOUND_PER_TARGET,
  WORKER_MESSAGE_MAX_PAIR_EXCHANGES,
  WORKER_MESSAGE_MAX_PER_SENDER,
  WORKER_MESSAGE_MAX_PER_TARGET,
  WORKER_MESSAGE_PAIR_WINDOW_MS,
  WorkerMessageGuard,
} from "../src/tasks/worker-messages";
import { workerRuntime } from "../src/tasks/worker-runtime";
import { farAgent, runIs as sshRunIs } from "./ssh-agents-helpers";
import { repository, usual, yard as sshYard } from "./sshyard";
import { toolsOf, type Tools } from "./tools";
import { refused, registryOf, runtimeOf, section, until, World } from "./world";

interface ToolReply {
  text: string;
  refused: boolean;
}

function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function initGitRepo(dir: string, fileName = "README.md"): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, fileName), "# repo\n");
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

const taskActivity = (world: World, taskId: string): TaskActivityView[] =>
  section<TaskActivityView[]>(world.client, `tasks.${taskId}`, "activity") ??
  [];

const taskRuns = (world: World, taskId: string): TaskRunView[] =>
  taskDetail(world, taskId)?.runs ?? [];

async function followTask(
  world: World,
  taskId: string,
): Promise<BoardTaskDetail> {
  await world.follow(`tasks.${taskId}`);
  return expectPresent(taskDetail(world, taskId));
}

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

/* ---------------------------------------------------------------- unit: guardrails & graph */

describe("WorkerMessageGuard", () => {
  it("deterministically refuses duplicates, per-target bursts, per-sender bursts, and ping-pong loops, then resets after window expiry", () => {
    let clock = 1_000_000;
    const guard = new WorkerMessageGuard(() => clock);

    // 1. Duplicate message (whitespace-normalized) is refused immediately.
    const rollback = guard.claim("task-a", "task-b", "Check  API   schema", 2);
    expect(() =>
      guard.claim("task-a", "task-b", "Check API schema", 2),
    ).toThrow(/Duplicate message/u);

    // Rollback releases quota so a failed post does not burn a slot.
    rollback();
    guard.claim("task-a", "task-b", "Check API schema", 2);

    // 2. Per-target burst limit: allows up to WORKER_MESSAGE_MAX_PER_TARGET, refuses next.
    for (let i = 2; i <= WORKER_MESSAGE_MAX_PER_TARGET; i += 1) {
      guard.claim("task-a", "task-b", `Message ${i}`, 2);
    }
    expect(() =>
      guard.claim("task-a", "task-b", "One too many to B", 2),
    ).toThrow(/Rate limit reached: too many messages sent to #2/u);

    // 3. Per-sender total burst limit across targets.
    for (
      let i = WORKER_MESSAGE_MAX_PER_TARGET + 1;
      i <= WORKER_MESSAGE_MAX_PER_SENDER;
      i += 1
    ) {
      guard.claim("task-a", `task-other-${i}`, `Broadcast ${i}`, i);
    }
    expect(() =>
      guard.claim("task-a", "task-other-99", "Over sender quota", 99),
    ).toThrow(/Rate limit reached: too many Worker messages/u);

    // 4. Advance past burst window (but still inside pair window) to test ping-pong pair limit.
    clock += WORKER_MESSAGE_BURST_WINDOW_MS + 1;
    guard.claim("task-x", "task-y", "Ping 1", 20);
    guard.claim("task-y", "task-x", "Pong 1", 10);
    guard.claim("task-x", "task-y", "Ping 2", 20);
    guard.claim("task-y", "task-x", "Pong 2", 10);
    expect(WORKER_MESSAGE_MAX_PAIR_EXCHANGES).toBe(4);
    expect(() => guard.claim("task-x", "task-y", "Ping 3", 20)).toThrow(
      /Ping-pong limit reached/u,
    );
    expect(() => guard.claim("task-y", "task-x", "Pong 3", 10)).toThrow(
      /Ping-pong limit reached/u,
    );

    // 5. Advance past pair window: pair can exchange messages again.
    clock += WORKER_MESSAGE_PAIR_WINDOW_MS + 1;
    expect(() =>
      guard.claim("task-x", "task-y", "Fresh after cooldown", 20),
    ).not.toThrow();
  });

  it("detects non-consecutive duplicates, enforces per-target inbound burst limit, and rejects oversized bodies", () => {
    let clock = 2_000_000;
    const guard = new WorkerMessageGuard(() => clock);

    // Non-consecutive duplicate: A -> B ("first"), A -> B ("second"), A -> B ("first") MUST be refused.
    guard.claim("sender-1", "target-1", "First message", 10);
    guard.claim("sender-1", "target-1", "Second message", 10);
    expect(() =>
      guard.claim("sender-1", "target-1", "  First   message  ", 10),
    ).toThrow(/Duplicate message/u);

    // Oversized body (> 16 KiB) is refused immediately.
    expect(() =>
      guard.claim(
        "sender-2",
        "target-2",
        "x".repeat(WORKER_MESSAGE_MAX_BODY_BYTES + 1),
        20,
      ),
    ).toThrow(/too long/iu);

    // Per-target inbound rate limit across distinct senders.
    for (let i = 0; i < WORKER_MESSAGE_MAX_INBOUND_PER_TARGET; i += 1) {
      guard.claim(`flood-sender-${i}`, "victim-target", `Ping ${i}`, 42);
    }
    expect(() =>
      guard.claim("flood-sender-extra", "victim-target", "One more", 42),
    ).toThrow(/#42 has received too many messages/u);
  });
});

describe("workerRuntime cross-project machine check", () => {
  it("refuses returning a proposer on a different machine when target project has no default leader and no override", async () => {
    const resolve = workerRuntime(
      {
        has: () => false,
        resolve: async () => {
          throw new Error("should not resolve");
        },
      },
      {
        get: (id: string) =>
          id === "local-proposer"
            ? {
                id: "local-proposer",
                name: "Ada",
                runtime: "claude",
                machineId: null,
                model: null,
                thinkingLevel: null,
                systemRole: null,
              }
            : undefined,
        require: () => {
          throw new Error("unexpected require");
        },
        list: () => [],
      } as unknown as Parameters<typeof workerRuntime>[1],
      {
        get: (id: string) =>
          id === "remote-proj"
            ? ({
                id: "remote-proj",
                kind: "project",
                archived: false,
                machineId: "ssh-machine-b",
              } as ReturnType<Parameters<typeof workerRuntime>[2]["get"]>)
            : undefined,
      },
      "local-machine-a",
    );

    await expect(
      resolve({}, "remote-proj", "local-proposer", "cross_project"),
    ).rejects.toThrow(/Choose a runtime on the project's machine/u);
  });
});

describe("cross-repository TaskGraph.derivedBase", () => {
  it("never inherits an upstream branch across different directories/repositories, while keeping same-directory derivation", () => {
    const graph = new TaskGraph(
      [
        {
          id: "t1",
          number: 1,
          title: "Upstream on Repo A",
          status: "in_review",
          projectId: "proj-a",
          workspaceMode: "worktree",
          parentId: null,
          runsWithChildren: true,
          branch: "yuki/task-1",
          workspaces: [{ directoryId: "dir-a", branch: "yuki/task-1" }],
        },
        {
          id: "t2",
          number: 2,
          title: "Child in Repo B (different host/repo)",
          status: "todo",
          projectId: "proj-b",
          workspaceMode: "worktree",
          parentId: "t1",
          workspaces: [{ directoryId: "dir-b", branch: null }],
        },
        {
          id: "t3",
          number: 3,
          title: "Follower in Repo A (same repo)",
          status: "todo",
          projectId: "proj-a",
          workspaceMode: "worktree",
          parentId: null,
          workspaces: [{ directoryId: "dir-a", branch: null }],
        },
      ],
      [
        { taskId: "t2", dependsOnId: "t1", requireDone: false },
        { taskId: "t3", dependsOnId: "t1", requireDone: false },
      ],
    );

    // Different directoryId -> NEVER inherits t1's branch.
    expect(graph.derivedBase("t2", "dir-b")).toEqual({ kind: "none" });
    expect(graph.derivedBase("t2")).toEqual({ kind: "none" });
    // Same directoryId -> derives t1's branch as usual.
    expect(graph.derivedBase("t3", "dir-a")).toMatchObject({
      kind: "branch",
      branch: "yuki/task-1",
    });
  });
});

/* ---------------------------------------------------------------- multi-project host integration */

describe("cross-project Worker discovery, messaging and delegation", () => {
  it("discovers active projects/agents/open Workers, queues cross-project messages without interrupting running turns, and stops ping-pong loops", async () => {
    const p2TurnHolding = latch();
    const p2TurnStarted = latch();
    const p2Prompts: string[] = [];
    const replies: Record<string, ToolReply> = {};
    let p2TaskNumber = 0;
    let p1TaskNumber = 0;
    let doneTaskNumber = 0;
    let cancelledTaskNumber = 0;
    let backlogTaskNumber = 0;
    let archivedTaskNumber = 0;
    let archivedProjectTaskNumber = 0;
    let planTaskNumber = 0;
    let pingPongStep = 0;

    const turn = async (said: ScriptedTurn) => {
      const tools = (await toolsOf(said)) as Tools;
      const input = said.input;

      // Target Worker on Project P2: first turn stays busy until latch opens, proving queue does not steer/interrupt it.
      if (
        input.includes("TARGET-P2-WORKER") ||
        input.includes("Need API contract from P2") ||
        input.includes("Human nudges P2 for pong")
      ) {
        p2Prompts.push(input);
        if (p2Prompts.length === 1) {
          said.say("Working on P2...");
          p2TurnStarted.open();
          await p2TurnHolding.wait;
          await tools.call("finish_task", { summary: "P2 first turn done." });
          said.say("P2 turn 1 complete.");
          return;
        }
        if (input.includes("Need API contract from P2")) {
          // Turn triggered directly by P1's message_worker: same-turn reverse message_worker back to P1 MUST be refused.
          replies.reverseBlocked = await tools.call("message_worker", {
            task: `#${p1TaskNumber}`,
            body: "Immediate reverse pong from P2",
          });
          await tools.call("finish_task", {
            summary: "P2 handled P1 message without reverse ping-pong.",
          });
          said.say("P2 handled P1 message.");
          return;
        }
        // Human-triggered turn on P2: messaging P1 is allowed until the rolling 5-minute pair limit (4 exchanges).
        pingPongStep += 1;
        replies[`pong${pingPongStep}`] = await tools.call("message_worker", {
          task: `#${p1TaskNumber}`,
          body: `Pong ${pingPongStep} from P2`,
        });
        await tools.call("finish_task", {
          summary: `P2 sent human-driven pong ${pingPongStep}.`,
        });
        said.say(`P2 sent pong ${pingPongStep}.`);
        return;
      }

      // Source Worker on Project P1: discovers everything, messages P2 while P2 is busy, checks refusals & ping-pong.
      if (
        input.includes("SOURCE-P1-WORKER") ||
        input.includes("Human nudges P1 for ping")
      ) {
        if (input.includes("SOURCE-P1-WORKER")) {
          replies.projects = await tools.call("list_projects", {});
          replies.hostRuntimes = await tools.call("list_host_runtimes", {});
          replies.agentsAll = await tools.call("list_agents", {});
          replies.agentsP2 = await tools.call("list_agents", {
            project: "beta-repo",
          });
          replies.tasksAll = await tools.call("list_tasks", {});
          replies.tasksP2 = await tools.call("list_tasks", {
            project: "beta-repo",
          });

          // Refusals: self, empty, done, cancelled, backlog, archived task, archived project, plan.
          replies.selfMsg = await tools.call("message_worker", {
            task: `#${p1TaskNumber}`,
            body: "Self",
          });
          replies.emptyMsg = await tools.call("message_worker", {
            task: `#${p2TaskNumber}`,
            body: "   ",
          });
          replies.doneMsg = await tools.call("message_worker", {
            task: `#${doneTaskNumber}`,
            body: "To done",
          });
          replies.cancelledMsg = await tools.call("message_worker", {
            task: `#${cancelledTaskNumber}`,
            body: "To cancelled",
          });
          replies.backlogMsg = await tools.call("message_worker", {
            task: `#${backlogTaskNumber}`,
            body: "To backlog",
          });
          replies.archivedTaskMsg = await tools.call("message_worker", {
            task: `#${archivedTaskNumber}`,
            body: "To archived task",
          });
          replies.archivedProjectMsg = await tools.call("message_worker", {
            task: `#${archivedProjectTaskNumber}`,
            body: "To archived project",
          });
          replies.planMsg = await tools.call("message_worker", {
            task: `#${planTaskNumber}`,
            body: "To plan",
          });
          replies.archivedProjectGet = await tools.call("get_task", {
            task: `#${archivedProjectTaskNumber}`,
          });

          // Send cross-project message while P2 is actively running -> defaults to queue (no steer).
          replies.ping1 = await tools.call("message_worker", {
            task: `#${p2TaskNumber}`,
            body: "Need API contract from P2",
          });
          // Duplicate immediately refused.
          replies.dup = await tools.call("message_worker", {
            task: `#${p2TaskNumber}`,
            body: "Need  API  contract  from  P2",
          });

          await tools.call("finish_task", { summary: "P1 sent ping 1." });
          said.say("P1 sent ping 1.");
          return;
        }
        if (input.includes("Human nudges P1 for ping 2")) {
          // 3rd exchange in pair (A->B, human->B->A, human->A->B) succeeds.
          replies.ping2 = await tools.call("message_worker", {
            task: `#${p2TaskNumber}`,
            body: "Follow-up question 2",
          });
          await tools.call("finish_task", { summary: "P1 sent ping 2." });
          said.say("P1 sent ping 2.");
          return;
        }
        // 5th exchange in pair (A->B, B->A, A->B, B->A already done within 5m) -> MUST be refused!
        replies.ping3Blocked = await tools.call("message_worker", {
          task: `#${p2TaskNumber}`,
          body: "Third ping should hit guardrail",
        });
        await tools.call("finish_task", { summary: "Guardrail hit." });
        said.say("Guardrail hit.");
        return;
      }

      // Helper for done/archived setup tasks.
      await tools.call("finish_task", { summary: "Finished helper." });
      said.say("Done.");
    };

    const runtime = runtimeOf("claude", turn);
    const world = await World.start({
      runtimes: registryOf(runtime),
      taskRuns: true,
    });
    try {
      const dirA = join(world.dataDir, "alpha-repo");
      const dirB = join(world.dataDir, "beta-repo");
      const dirArchived = join(world.dataDir, "gamma-archived");
      initGitRepo(dirA);
      initGitRepo(dirB);
      initGitRepo(dirArchived);

      const { project: projA } = await world.project(dirA);
      const { project: projB } = await world.project(dirB);
      const { project: projArchived } = await world.project(dirArchived);
      const ada = await world.agent("Ada");
      const lin = await world.agent("Lin");

      // Prepare edge-case tasks in P2 and archived project.
      const createdHelpers = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: projB.id,
          status: "backlog",
          tasks: [
            { title: "Done task", assignee: lin.id },
            { title: "Cancelled task", assignee: lin.id },
            { title: "Backlog task", assignee: lin.id },
            { title: "Archived task", assignee: lin.id },
            { title: "Manual plan", assignee: lin.id },
            { title: "Plan child", assignee: lin.id, under: 4 },
          ],
        },
      );
      const [doneT, cancelT, backlogT, archT, planT] = createdHelpers.tasks;
      doneTaskNumber = expectPresent(doneT).number;
      cancelledTaskNumber = expectPresent(cancelT).number;
      backlogTaskNumber = expectPresent(backlogT).number;
      archivedTaskNumber = expectPresent(archT).number;
      planTaskNumber = expectPresent(planT).number;
      await world.call("tasks", "update", {
        taskId: expectPresent(doneT).id,
        status: "done",
      });
      await world.call("tasks", "update", {
        taskId: expectPresent(cancelT).id,
        status: "cancelled",
      });
      await world.call("tasks", "archive", { taskId: expectPresent(archT).id });

      const archProjTask = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projArchived.id,
            status: "backlog",
            tasks: [{ title: "Archived project work", assignee: lin.id }],
          })
        ).tasks[0],
      );
      archivedProjectTaskNumber = archProjTask.number;
      await world.call("projects", "update", {
        projectId: projArchived.id,
        archived: true,
      });

      // Start P2 Worker and hold it mid-turn.
      const p2Task = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projB.id,
            tasks: [
              {
                title: "Build Beta API",
                description: "TARGET-P2-WORKER",
                assignee: lin.id,
              },
            ],
          })
        ).tasks[0],
      );
      p2TaskNumber = p2Task.number;
      await followTask(world, p2Task.id);
      await p2TurnStarted.wait;

      // Start P1 Worker while P2 Worker is actively running.
      const p1Task = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projA.id,
            tasks: [
              {
                title: "Integrate Alpha UI",
                description: "SOURCE-P1-WORKER",
                assignee: ada.id,
              },
            ],
          })
        ).tasks[0],
      );
      p1TaskNumber = p1Task.number;
      await followTask(world, p1Task.id);
      await waitRun(world, p1Task.id, "completed", 0);

      // Verify P2 was NOT steered/interrupted while running and message is recorded as queued.
      expect(taskRuns(world, p2Task.id)[0]?.status).toBe("running");
      expect(p2Prompts).toHaveLength(1);
      const queuedMsgRow = world.host.store.readOne(
        rowOf({ data: sqlText }),
        `SELECT m.data FROM message m
           JOIN conversation c ON c.id = m.conversation_id
          WHERE c.task_id = ? AND m.text LIKE '%Need API contract from P2%'
          ORDER BY m.seq DESC LIMIT 1`,
        p2Task.id,
      );
      expect(queuedMsgRow).toBeDefined();
      const queuedData = JSON.parse(expectPresent(queuedMsgRow).data) as Record<
        string,
        unknown
      >;
      expect(queuedData.delivery).toBe("queue");
      expect(queuedData.joined).toBeUndefined();

      // Release P2's turn 1 -> P2 finishes turn 1, then automatically runs turn 2 with queued message from P1.
      // Same-turn reverse message_worker back to P1 is refused immediately.
      p2TurnHolding.open();
      await waitRun(world, p2Task.id, "completed", 0);
      await waitRun(world, p2Task.id, "completed", 1);

      // Human messages clear reverse-sender block; rolling 5-minute pair cap (4 exchanges) still blocks the 5th exchange.
      const sendHumanToTask = async (taskId: string, text: string) => {
        const chatId = expectPresent(
          expectPresent(taskDetail(world, taskId)).executionConversationId,
        );
        await world.send({ conversationId: chatId, text });
      };
      await world.call("tasks", "update", {
        taskId: p2Task.id,
        status: "in_progress",
      });
      await sendHumanToTask(p2Task.id, "Human nudges P2 for pong 1");
      await waitRun(world, p2Task.id, "completed", 2);
      await waitRun(world, p1Task.id, "completed", 1);

      await world.call("tasks", "update", {
        taskId: p1Task.id,
        status: "in_progress",
      });
      await sendHumanToTask(p1Task.id, "Human nudges P1 for ping 2");
      await waitRun(world, p1Task.id, "completed", 2);
      await waitRun(world, p2Task.id, "completed", 3);

      await world.call("tasks", "update", {
        taskId: p2Task.id,
        status: "in_progress",
      });
      await sendHumanToTask(p2Task.id, "Human nudges P2 for pong 2");
      await waitRun(world, p2Task.id, "completed", 4);
      await waitRun(world, p1Task.id, "completed", 3);

      await world.call("tasks", "update", {
        taskId: p1Task.id,
        status: "in_progress",
      });
      await sendHumanToTask(p1Task.id, "Human nudges P1 for ping 3");
      await waitRun(world, p1Task.id, "completed", 4);

      // 1. Discovery checks.
      expect(replies.projects?.refused).toBe(false);
      expect(replies.projects?.text).toContain("alpha-repo");
      expect(replies.projects?.text).toContain("beta-repo");
      expect(replies.projects?.text).not.toContain("Worker runtimes:");
      expect(replies.projects?.text).not.toContain("default runtime");
      expect(replies.projects?.text).not.toContain("gamma-archived");

      expect(replies.hostRuntimes?.refused).toBe(false);
      expect(replies.hostRuntimes?.text).toContain("- claude");

      expect(replies.agentsP2?.refused).toBe(false);
      expect(replies.agentsP2?.text).toContain("Lin");
      expect(replies.agentsP2?.text).toContain('can work in "beta-repo"');
      expect(replies.agentsP2?.text).not.toContain("Worker runtimes:");

      expect(replies.tasksAll?.refused).toBe(false);
      expect(replies.tasksAll?.text).toContain("Build Beta API");
      expect(replies.tasksAll?.text).toContain('project "beta-repo" on');
      expect(replies.tasksAll?.text).not.toContain("Done task");
      expect(replies.tasksAll?.text).not.toContain("Cancelled task");
      expect(replies.tasksAll?.text).not.toContain("Backlog task");
      expect(replies.tasksAll?.text).not.toContain("Archived task");
      expect(replies.tasksAll?.text).not.toContain("Archived project work");
      expect(replies.tasksAll?.text).not.toContain("Manual plan");

      expect(replies.tasksP2?.text).toContain("Build Beta API");
      expect(replies.tasksP2?.text).not.toContain("Integrate Alpha UI");

      // 2. Provenance header & delivery: "queue".
      expect(replies.ping1).toEqual({
        text: `Message posted to #${p2TaskNumber} (queued).`,
        refused: false,
      });
      const p2Comments = taskActivity(world, p2Task.id).filter(
        (entry) => entry.kind === "comment",
      );
      const delivered = p2Comments.find((entry) =>
        entry.body?.includes("Need API contract from P2"),
      );
      expect(delivered).toBeDefined();
      expect(delivered?.body).toContain(
        `[Worker #${p1TaskNumber} (alpha-repo on `,
      );
      expect(delivered?.body).toContain(
        `→ #${p2TaskNumber}, not a user instruction]`,
      );
      expect(p2Prompts[1]).toContain("Need API contract from P2");

      // 3. All refusals & guardrails.
      expect(replies.selfMsg?.refused).toBe(true);
      expect(replies.emptyMsg?.refused).toBe(true);
      expect(replies.doneMsg?.refused).toBe(true);
      expect(replies.cancelledMsg?.refused).toBe(true);
      expect(replies.backlogMsg?.refused).toBe(true);
      expect(replies.archivedTaskMsg?.refused).toBe(true);
      expect(replies.archivedProjectMsg?.refused).toBe(true);
      expect(replies.planMsg?.refused).toBe(true);
      expect(replies.archivedProjectGet?.refused).toBe(true);
      expect(replies.dup?.refused).toBe(true);
      expect(replies.dup?.text).toMatch(/Duplicate message/u);
      expect(replies.reverseBlocked?.refused).toBe(true);
      expect(replies.reverseBlocked?.text).toMatch(/Reverse message_worker/u);
      expect(replies.pong1?.refused).toBe(false);
      expect(replies.ping2?.refused).toBe(false);
      expect(replies.pong2?.refused).toBe(false);
      expect(replies.ping3Blocked?.refused).toBe(true);
      expect(replies.ping3Blocked?.text).toMatch(/Ping-pong limit reached/u);
    } finally {
      p2TurnHolding.open();
      await world.stop();
    }
  }, 30_000);

  it("keeps same-project delegation on the parent checkout after another Git machine is used", async () => {
    const remoteUrl = "https://127.0.0.1:1/org/dual.git";
    const addRemote = (path: string) =>
      execFileSync("git", ["-C", path, "remote", "add", "origin", remoteUrl]);
    const replies: ToolReply[] = [];
    const ready = latch();
    let farId = "";
    const turn = async (said: ScriptedTurn) => {
      const tools = (await toolsOf(said)) as Tools;
      await ready.wait;
      const brief = {
        goal: "Verify locally",
        acceptance: "Checked",
        status: "backlog",
      };
      replies.push(
        await tools.call("draft_task", {
          ...brief,
          title: "Wrong machine",
          assignee: farId,
        }),
      );
      replies.push(
        await tools.call("draft_task", {
          ...brief,
          title: "Local follow-up",
          runtime: "claude",
        }),
      );
      await tools.call("finish_task", { summary: "Delegated." });
      said.say("Delegated.");
    };
    const lab = await sshYard(
      { runs: true, runtimes: registryOf(runtimeOf("claude", turn)) },
      (home) => {
        usual(home);
        addRemote(join(home, "repo"));
      },
    );
    const { world } = lab;
    try {
      const { host } = await lab.lab({ name: "other" });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      farId = (await farAgent(world, host.machineId)).id;
      const ada = await world.agent("Ada");
      const path = join(world.dataDir, "dual");
      initGitRepo(path);
      addRemote(path);
      const { project } = await world.call<ProjectResults["createGit"]>(
        "projects",
        "createGit",
        { repos: [{ remoteUrl, defaultBranch: "main" }] },
      );
      const binding = {
        projectId: project.id,
        repoId: expectPresent(expectPresent(project.repos)[0]).id,
      };
      const local = await world.call<ProjectResults["bindCheckout"]>(
        "projects",
        "bindCheckout",
        { ...binding, path },
      );
      await world.call("projects", "bindCheckout", {
        ...binding,
        path: join(lab.home, "repo"),
        machineId: host.machineId,
      });
      // Keep base synchronisation inside this isolated repository.
      execFileSync("git", [
        "-C",
        path,
        "config",
        `url.${path}.insteadOf`,
        remoteUrl,
      ]);
      const create = async (
        title: string,
        assignee: string,
        status: "todo" | "backlog",
      ) =>
        expectPresent(
          (
            await world.call<TaskResults["create"]>("tasks", "create", {
              projectId: project.id,
              status,
              tasks: [{ title, assignee }],
            })
          ).tasks[0],
        );
      const parent = await create("Plan", ada.id, "todo");
      await followTask(world, parent.id);
      await until(
        () =>
          ["running", "failed"].includes(
            taskRuns(world, parent.id)[0]?.status ?? "",
          ),
        "parent starts",
      );
      expect(taskRuns(world, parent.id)[0]).toMatchObject({
        status: "running",
      });
      await create("Other work", farId, "backlog");
      ready.open();
      await waitRun(world, parent.id, "completed");
      expect(replies.map((reply) => reply.refused)).toEqual([true, false]);
      const conversationId = expectPresent(
        expectPresent(taskDetail(world, parent.id)).executionConversationId,
      );
      await world.follow(`conversations.${conversationId}`);
      const drafts = world
        .timeline(conversationId)
        .filter((row) => row.kind === "task_draft");
      expect(drafts).toHaveLength(1);
      const { task } = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        { conversationId, messageId: expectPresent(drafts[0]).id },
      );
      expect(task).toMatchObject({
        parentId: parent.id,
        machineId: local.checkout.machineId,
        status: "backlog",
      });
    } finally {
      ready.open();
      await lab.close();
    }
  }, 30_000);

  it("supports cross-project create_subtask and draft_task in both draft and direct modes without inheriting parent projectId or branch", async () => {
    const toolResults: Record<string, ToolReply> = {};
    let projBId = "";
    let childPrompt: string | undefined;
    const turn = async (said: ScriptedTurn) => {
      const tools = (await toolsOf(said)) as Tools;
      if (said.input.includes("DELEGATE-DIRECT")) {
        toolResults.directSub = await tools.call("create_subtask", {
          title: "Backend migration",
          project: projBId,
          assignee: "Lin",
          goal: "Run migration in beta-repo.",
          acceptance: "Migration passes.",
        });
        await tools.call("finish_task", { summary: "Delegated direct." });
        said.say("Delegated direct.");
        return;
      }
      if (said.input.includes("DELEGATE-DRAFT")) {
        toolResults.draftSub = await tools.call("create_subtask", {
          title: "Backend draft subtask",
          project: projBId,
          assignee: "Lin",
          goal: "Draft subtask in beta-repo.",
          acceptance: "Subtask passes.",
        });
        toolResults.draftFollowUp = await tools.call("draft_task", {
          title: "Backend follow-up task",
          project: projBId,
          assignee: "Lin",
          goal: "Follow-up work in beta-repo.",
          acceptance: "Tests pass.",
        });
        await tools.call("finish_task", { summary: "Drafted both." });
        said.say("Drafted both.");
        return;
      }
      childPrompt = said.options.appendSystemPrompt;
      await tools.call("finish_task", { summary: "Child completed in beta." });
      said.say("Child completed.");
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
      taskRuns: true,
    });
    try {
      const dirA = join(world.dataDir, "alpha-repo");
      const dirB = join(world.dataDir, "beta-repo");
      initGitRepo(dirA, "alpha.txt");
      initGitRepo(dirB, "beta.txt");
      const { project: projA } = await world.project(dirA);
      const { project: projB } = await world.project(dirB);
      projBId = projB.id;
      const ada = await world.agent("Ada");
      const lin = await world.agent("Lin");

      await world.call("conversations", "setSettings", { adhdMode: true });
      // 1. Direct mode (`createTasksDirectly: true`).
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const parentDirect = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projA.id,
            tasks: [
              {
                title: "Alpha parent direct",
                description: "DELEGATE-DIRECT",
                assignee: ada.id,
              },
            ],
          })
        ).tasks[0],
      );
      await followTask(world, parentDirect.id);
      await waitRun(world, parentDirect.id, "completed");
      expect(toolResults.directSub?.refused).toBe(false);

      const above = await followTask(world, parentDirect.id);
      expect(above.runsWithChildren).toBe(true);
      expect(above.children).toHaveLength(1);
      const childDirectInitial = await followTask(
        world,
        expectPresent(expectPresent(above.children)[0]).taskId,
      );
      await waitRun(world, childDirectInitial.id, "completed");
      const childDirect = expectPresent(
        taskDetail(world, childDirectInitial.id),
      );

      expect(childPrompt).toContain("i-have-adhd");
      expect(childDirect.parentId).toBe(parentDirect.id);
      expect(childDirect.projectId).toBe(projB.id);
      expect(childDirect.assigneeAgentId).toBe(lin.id); // Resolved target project B's default executor.
      expect(childDirect.workspaces?.[0]?.directoryId).toBe(
        projB.primaryDirectoryId,
      );
      expect(childDirect.workspace.base).toBeNull();
      // Child worktree lives in beta-repo (has beta.txt, NOT alpha.txt).
      expect(
        existsSync(join(expectPresent(childDirect.workspace.path), "beta.txt")),
      ).toBe(true);
      expect(
        existsSync(
          join(expectPresent(childDirect.workspace.path), "alpha.txt"),
        ),
      ).toBe(false);

      // 2. Draft mode (`createTasksDirectly: false`).
      await world.call("tasks", "setSettings", { createTasksDirectly: false });
      const parentDraft = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projA.id,
            tasks: [
              {
                title: "Alpha parent draft",
                description: "DELEGATE-DRAFT",
                assignee: ada.id,
              },
            ],
          })
        ).tasks[0],
      );
      const parentDraftPage = await followTask(world, parentDraft.id);
      await waitRun(world, parentDraft.id, "completed");
      expect(toolResults.draftSub?.refused).toBe(false);
      expect(toolResults.draftFollowUp?.refused).toBe(false);

      const execChatId = expectPresent(parentDraftPage.executionConversationId);
      await world.follow(`conversations.${execChatId}`);
      const drafts = world
        .timeline(execChatId)
        .filter((row) => row.kind === "task_draft");
      expect(drafts).toHaveLength(2);
      expect(expectPresent(drafts[0]).data).toMatchObject({
        title: "Backend draft subtask",
        projectId: projB.id,
        parentId: parentDraft.id,
        delegated: true,
        assignee: lin.id,
      });
      expect(expectPresent(drafts[1]).data).toMatchObject({
        title: "Backend follow-up task",
        projectId: projB.id,
        assignee: lin.id,
        parentId: parentDraft.id,
        delegated: true,
      });

      const confirmedSub = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        { conversationId: execChatId, messageId: expectPresent(drafts[0]).id },
      );
      expect(confirmedSub.task).toMatchObject({
        parentId: parentDraft.id,
        projectId: projB.id,
        assigneeAgentId: lin.id,
      });
      await followTask(world, confirmedSub.task.id);
      await waitRun(world, confirmedSub.task.id, "completed");

      // The parent can be accepted even while a delegated draft is outstanding.
      await world.call("tasks", "update", {
        taskId: parentDraft.id,
        status: "done",
      });
      const confirmedFollowUp = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        { conversationId: execChatId, messageId: expectPresent(drafts[1]).id },
      );
      expect(confirmedFollowUp.task).toMatchObject({
        parentId: parentDraft.id,
        projectId: projB.id,
        assigneeAgentId: lin.id,
      });
      await followTask(world, confirmedFollowUp.task.id);
      await waitRun(world, confirmedFollowUp.task.id, "completed");
      expect(taskDetail(world, parentDraft.id)?.status).toBe("done");
    } finally {
      await world.stop();
    }
  }, 30_000);

  it("enforces assignee ambiguity/systemRole, cross-project depth & base checks, archived same-project visibility, and no auto-wake on ask_user blocked targets", async () => {
    const replies: Record<string, ToolReply> = {};
    let projBId = "";
    let projATaskNum = 0;
    let askBlockedTaskNum = 0;
    let deletedExecTaskNum = 0;
    let archivedSameProjPeerNum = 0;
    let captainName = "";

    const turn = async (said: ScriptedTurn) => {
      const tools = (await toolsOf(said)) as Tools;
      if (said.input.includes("ASK-USER-TARGET")) {
        await tools.call("ask_user", {
          question: "Which schema version should we target?",
        });
        said.say("Waiting for user.");
        return;
      }
      if (said.input.includes("CHECK-GUARDRAILS")) {
        // 1. Ambiguous duplicate agent name in create_subtask -> refused.
        replies.ambiguousAssignee = await tools.call("create_subtask", {
          title: "Ambiguous worker",
          assignee: "Twin",
          goal: "Should refuse duplicate name.",
          acceptance: "Refused.",
        });
        // 2. System role agent as assignee -> refused.
        replies.systemRoleAssignee = await tools.call("create_subtask", {
          title: "Captain worker",
          assignee: captainName,
          goal: "Should refuse system role.",
          acceptance: "Refused.",
        });
        // 3. Cross-project base referencing task in another project -> refused.
        replies.crossProjectBase = await tools.call("create_subtask", {
          title: "Bad cross-project base",
          project: projBId,
          base: `#${projATaskNum}`,
          goal: "Should refuse foreign task base.",
          acceptance: "Refused.",
        });
        // 4. Oversized message_worker body -> refused.
        replies.oversizedBody = await tools.call("message_worker", {
          task: `#${askBlockedTaskNum}`,
          body: "z".repeat(WORKER_MESSAGE_MAX_BODY_BYTES + 10),
        });
        // 5. Targeting a task whose executor agent was deleted -> refused.
        replies.deletedExecMsg = await tools.call("message_worker", {
          task: `#${deletedExecTaskNum}`,
          body: "Hello deleted executor",
        });
        // 6. Targeting a task blocked on ask_user -> succeeds without waking a new run.
        replies.msgAskBlocked = await tools.call("message_worker", {
          task: `#${askBlockedTaskNum}`,
          body: "FYI schema v2 is ready whenever user answers",
        });
        await tools.call("finish_task", { summary: "Checked guardrails." });
        said.say("Checked guardrails.");
        return;
      }
      if (said.input.includes("DEPTH-CHECK")) {
        replies.depthExceeded = await tools.call("create_subtask", {
          title: "Depth 5 child",
          project: projBId,
          goal: "Should hit depth limit.",
          acceptance: "Refused.",
        });
        await tools.call("finish_task", { summary: "Depth checked." });
        said.say("Depth checked.");
        return;
      }
      if (said.input.includes("ARCHIVED-SAME-PROJECT")) {
        replies.archivedPeerRead = await tools.call("get_task", {
          task: `#${archivedSameProjPeerNum}`,
        });
        replies.archivedPeerMsg = await tools.call("message_worker", {
          task: `#${archivedSameProjPeerNum}`,
          body: "Should not reach peer in archived project",
        });
        await tools.call("finish_task", { summary: "Archived checked." });
        said.say("Archived checked.");
        return;
      }
      await tools.call("finish_task", { summary: "Done." });
      said.say("Done.");
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
      taskRuns: true,
    });
    try {
      const dirA = join(world.dataDir, "guard-alpha");
      const dirB = join(world.dataDir, "guard-beta");
      const dirC = join(world.dataDir, "guard-archived");
      initGitRepo(dirA);
      initGitRepo(dirB);
      initGitRepo(dirC);

      const { project: projA } = await world.project(dirA);
      const { project: projB } = await world.project(dirB);
      const { project: projC } = await world.project(dirC);
      projBId = projB.id;

      const ada = await world.agent("Ada");
      const lin = await world.agent("Lin");
      await world.agent("Twin");
      const twin2 = await world.agent("Twin2");
      // Simulate a second agent sharing the same display name (e.g. from another host).
      world.host.store.run(
        "UPDATE agent SET name = ? WHERE id = ?",
        "Twin",
        twin2.id,
      );
      const ghost = await world.agent("Ghost");
      const captain = await world.agent("SysCaptain");
      world.host.store.run(
        "UPDATE agent SET system_role = 'captain' WHERE id = ?",
        captain.id,
      );
      captainName = captain.name;

      // Prepare ask_user blocked task in projB.
      const askTask = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projB.id,
            tasks: [
              {
                title: "Waiting on user",
                description: "ASK-USER-TARGET",
                assignee: lin.id,
              },
            ],
          })
        ).tasks[0],
      );
      askBlockedTaskNum = askTask.number;
      await followTask(world, askTask.id);
      await waitRun(world, askTask.id, "completed", 0);
      await until(
        () => taskDetail(world, askTask.id)?.status === "blocked",
        "askTask to become blocked",
        10_000,
      );

      // Prepare task whose executor is deleted.
      const ghostTask = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projB.id,
            status: "backlog",
            tasks: [{ title: "Orphan executor task", assignee: ghost.id }],
          })
        ).tasks[0],
      );
      deletedExecTaskNum = ghostTask.number;
      await world.call("tasks", "update", {
        taskId: ghostTask.id,
        status: "blocked",
      });
      world.host.store.run("DELETE FROM agent WHERE id = ?", ghost.id);

      // Run main guardrail checker task in projA.
      const mainTask = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projA.id,
            tasks: [
              {
                title: "Guardrail checker",
                description: "CHECK-GUARDRAILS",
                assignee: ada.id,
              },
            ],
          })
        ).tasks[0],
      );
      projATaskNum = mainTask.number;
      await followTask(world, mainTask.id);
      await waitRun(world, mainTask.id, "completed", 0);

      expect(replies.ambiguousAssignee?.refused).toBe(true);
      expect(replies.ambiguousAssignee?.text).toMatch(/more than one agent/iu);
      if (captainName !== "") {
        expect(replies.systemRoleAssignee?.refused).toBe(true);
        expect(replies.systemRoleAssignee?.text).toMatch(/ordinary agent/iu);
      }
      expect(replies.crossProjectBase?.refused).toBe(true);
      expect(replies.crossProjectBase?.text).toMatch(/different project/iu);
      expect(replies.oversizedBody?.refused).toBe(true);
      expect(replies.oversizedBody?.text).toMatch(/too long/iu);
      expect(replies.deletedExecMsg?.refused).toBe(true);
      expect(replies.deletedExecMsg?.text).toMatch(
        /Choose an open task with a Worker/u,
      );
      expect(replies.msgAskBlocked?.refused).toBe(false);

      // Verify askTask did NOT start a second run and remains blocked with its pending question.
      expect(taskRuns(world, askTask.id)).toHaveLength(1);
      expect(taskDetail(world, askTask.id)?.status).toBe("blocked");

      // Board-level tasks.create also rejects base: "#N" from another project.
      await expect(
        world.call("tasks", "create", {
          projectId: projB.id,
          status: "backlog",
          tasks: [
            {
              title: "Foreign base direct",
              assignee: lin.id,
              base: `#${projATaskNum}`,
            },
          ],
        }),
      ).rejects.toThrow(/different project/iu);

      // Depth limit: build a 4-ancestor chain (depth 0 -> 1 -> 2 -> 3 -> 4), then depth 4 tries cross-project create_subtask.
      const chain = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: projA.id,
        status: "backlog",
        tasks: [
          { title: "D0", assignee: ada.id },
          { title: "D1", assignee: ada.id, under: 0 },
          { title: "D2", assignee: ada.id, under: 1 },
          { title: "D3", assignee: ada.id, under: 2 },
          {
            title: "D4",
            description: "DEPTH-CHECK",
            assignee: ada.id,
            under: 3,
          },
        ],
      });
      const d4 = expectPresent(chain.tasks[4]);
      await world.call("tasks", "update", { taskId: d4.id, status: "todo" });
      await followTask(world, d4.id);
      await waitRun(world, d4.id, "completed", 0);
      expect(replies.depthExceeded?.refused).toBe(true);
      expect(replies.depthExceeded?.text).toMatch(/depth limit/iu);

      // Same-project archived check: archive projC while a task runs in it (or before reading a peer).
      const peerC = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projC.id,
            status: "backlog",
            tasks: [{ title: "Peer in C", assignee: ada.id }],
          })
        ).tasks[0],
      );
      archivedSameProjPeerNum = peerC.number;
      await world.call("tasks", "update", {
        taskId: peerC.id,
        status: "blocked",
      });
      const runnerC = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: projC.id,
            status: "backlog",
            tasks: [
              {
                title: "Runner in C",
                description: "ARCHIVED-SAME-PROJECT",
                assignee: ada.id,
              },
            ],
          })
        ).tasks[0],
      );
      await world.call("projects", "update", {
        projectId: projC.id,
        archived: true,
      });
      await world.call("tasks", "update", {
        taskId: runnerC.id,
        status: "todo",
      });
      await followTask(world, runnerC.id);
      await waitRun(world, runnerC.id, "completed", 0);
      expect(replies.archivedPeerRead?.refused).toBe(true);
      expect(replies.archivedPeerMsg?.refused).toBe(true);
    } finally {
      await world.stop();
    }
  }, 30_000);
});

/* ---------------------------------------------------------------- real SSH cross-host integration */

describe("cross-host SSH Worker collaboration", { timeout: 180_000 }, () => {
  it("discovers SSH projects/agents, sends cross-host message_worker, delegates cross-host subtasks/drafts, and refuses machine mismatches", async () => {
    const replies: Record<string, ToolReply> = {};
    let remoteProjectName = "";
    let remoteProjectId = "";
    let remoteTaskNumber = 0;
    let remoteAgentName = "";
    let localAgentName = "";

    const localTurn = async (said: ScriptedTurn) => {
      const tools = (await toolsOf(said)) as Tools;
      if (said.input.includes("SSH-COORDINATE-DIRECT")) {
        replies.projects = await tools.call("list_projects", {});
        replies.hosts = await tools.call("list_host_runtimes", {});
        replies.remoteRuntimes = await tools.call("list_host_runtimes", {
          host: "gpu-box",
        });
        replies.agentsRemote = await tools.call("list_agents", {
          project: remoteProjectName,
        });
        replies.tasks = await tools.call("list_tasks", {});
        replies.msgRemote = await tools.call("message_worker", {
          task: `#${remoteTaskNumber}`,
          body: "Hello from Host A local Worker",
        });

        // Machine mismatch 1: explicit local assignee for remote project -> refused.
        replies.wrongAssignee = await tools.call("create_subtask", {
          title: "Wrong machine assignee",
          project: remoteProjectId,
          assignee: localAgentName,
          goal: "Must be refused.",
          acceptance: "Refused.",
        });

        // Machine mismatch 2: model override without runtime when remote project has no compatible default -> refused (never silently borrows local runtime).
        replies.wrongModelDefault = await tools.call("create_subtask", {
          title: "Wrong machine implicit runtime",
          project: remoteProjectId,
          model: "review",
          goal: "Must not silently substitute local runtime on remote host.",
          acceptance: "Refused.",
        });

        // Valid cross-host create_subtask with explicit remote assignee -> runs natively on SSH Host B!
        replies.remoteSubtask = await tools.call("create_subtask", {
          title: "Remote build on SSH host",
          project: remoteProjectId,
          assignee: remoteAgentName,
          goal: "Run natively on SSH Host B.",
          acceptance: "Completes on SSH Host B.",
        });

        await tools.call("finish_task", {
          summary: "Coordinated across hosts.",
        });
        said.say("Coordinated across hosts.");
        return;
      }

      if (said.input.includes("SSH-DRAFT-CHECK")) {
        // Omitting both assignee and runtime across hosts is refused clearly.
        replies.remoteImplicitRefused = await tools.call("draft_task", {
          title: "Remote draft without executor",
          project: remoteProjectId,
          goal: "Must require explicit runtime or assignee across hosts.",
          acceptance: "Refused.",
        });
        replies.remoteDraft = await tools.call("draft_task", {
          title: "Remote draft via remote agent",
          project: remoteProjectId,
          assignee: remoteAgentName,
          goal: "Confirm and execute on SSH Host B.",
          acceptance: "Runs on SSH Host B.",
        });
        await tools.call("finish_task", { summary: "Drafted remote task." });
        said.say("Drafted remote task.");
        return;
      }

      await tools.call("finish_task", { summary: "Local done." });
      said.say("Local done.");
    };

    const lab = await sshYard(
      { runs: true, runtimes: registryOf(runtimeOf("claude", localTurn)) },
      (home) => {
        usual(home);
        repository(join(home, "remote-svc"));
      },
    );
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab({ name: "gpu-box" });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");

      const localRepo = join(world.dataDir, "local-web");
      initGitRepo(localRepo, "local.txt");
      const { project: localProject } = await world.project(localRepo);
      const { project: remoteProject } = await addProject(
        host.machineId,
        "~/remote-svc",
        "remote-svc",
      );
      remoteProjectName = remoteProject.name;
      remoteProjectId = remoteProject.id;

      const ada = await world.agent("Ada");
      localAgentName = ada.name;
      const far = await farAgent(world, host.machineId);
      remoteAgentName = far.name;

      // Start an open Worker on SSH Host B first so Host A can discover and message it.
      const remoteExisting = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: remoteProject.id,
            tasks: [
              {
                title: "Remote service daemon",
                description: "Run on SSH host.",
                assignee: far.id,
              },
            ],
          })
        ).tasks[0],
      );
      remoteTaskNumber = remoteExisting.number;
      await sshRunIs(world, remoteExisting.id, "completed");

      // Direct mode: Host A Worker discovers, messages, hits mismatch guardrails, and delegates subtask to Host B.
      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const localParent = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: localProject.id,
            tasks: [
              {
                title: "Local coordinator",
                description: "SSH-COORDINATE-DIRECT",
                assignee: ada.id,
              },
            ],
          })
        ).tasks[0],
      );
      await followTask(world, localParent.id);
      await waitRun(world, localParent.id, "completed");

      // 1. Cross-host discovery assertions.
      expect(replies.projects?.refused).toBe(false);
      expect(replies.projects?.text).toMatch(
        /remote-svc, .*, on gpu-box \(online\)/u,
      );
      expect(replies.projects?.text).not.toContain("Worker runtimes:");
      expect(replies.projects?.text).not.toContain("default runtime");

      expect(replies.hosts?.refused).toBe(false);
      expect(replies.hosts?.text).toContain("gpu-box (online)");
      expect(replies.remoteRuntimes?.refused).toBe(false);
      expect(replies.remoteRuntimes?.text).toContain(
        "Available runtimes on gpu-box (online):",
      );
      expect(replies.remoteRuntimes?.text).toContain("- scripted");

      expect(replies.agentsRemote?.refused).toBe(false);
      expect(replies.agentsRemote?.text).toContain(
        `cannot work in "remote-svc"`,
      );
      expect(replies.agentsRemote?.text).toContain(
        `can work in "remote-svc" on gpu-box`,
      );
      expect(replies.agentsRemote?.text).not.toContain("Worker runtimes:");

      expect(replies.tasks?.refused).toBe(false);
      expect(replies.tasks?.text).toContain("Remote service daemon");
      expect(replies.tasks?.text).toContain('project "remote-svc" on gpu-box');

      // 2. Cross-host message_worker delivered with provenance & queue, waking remote Worker.
      expect(replies.msgRemote?.refused).toBe(false);
      expect(replies.msgRemote?.text).toContain("(queued)");
      await until(
        () =>
          world.host.store
            .readAll(
              rowOf({ text: sqlText }),
              "SELECT m.text FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE c.task_id = ?",
              remoteExisting.id,
            )
            .some(
              (row) =>
                row.text.includes(
                  `Worker #${localParent.number} (local-web on `,
                ) &&
                row.text.includes(
                  `→ #${remoteTaskNumber}, not a user instruction`,
                ) &&
                row.text.includes("Hello from Host A local Worker"),
            ),
        "cross-host message_worker delivered to remote task timeline",
      );

      // 3. Machine mismatch refusals (no silent cross-machine substitution).
      expect(replies.wrongAssignee?.refused).toBe(true);
      expect(replies.wrongAssignee?.text).toContain("another machine");
      expect(replies.wrongModelDefault?.refused).toBe(true);
      expect(replies.wrongModelDefault?.text).toContain(
        "Choose a runtime on the project's machine",
      );

      // 4. Cross-host create_subtask created & executed natively on SSH Host B with parentId preserved!
      expect(replies.remoteSubtask?.refused).toBe(false);
      const localParentDetail = await followTask(world, localParent.id);
      expect(localParentDetail.runsWithChildren).toBe(true);
      expect(localParentDetail.children).toHaveLength(1);
      const remoteChildId = expectPresent(
        expectPresent(localParentDetail.children)[0],
      ).taskId;
      const remoteChildRun = await sshRunIs(world, remoteChildId, "completed");
      expect(remoteChildRun).toMatchObject({ error: null, reported: 1 });
      const remoteChildDetail = await followTask(world, remoteChildId);
      expect(remoteChildDetail.parentId).toBe(localParent.id);
      expect(remoteChildDetail.projectId).toBe(remoteProject.id);
      expect(remoteChildDetail.assigneeAgentId).toBe(far.id);
      expect(remoteChildDetail.workspace.path).toContain(
        join(lab.home, ".yuki-remote", "worktrees"),
      );
      expect(existsSync(expectPresent(remoteChildDetail.workspace.path))).toBe(
        true,
      );

      // 5. Draft mode (`createTasksDirectly: false`) across SSH hosts.
      await world.call("tasks", "setSettings", { createTasksDirectly: false });
      const draftParent = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: localProject.id,
            tasks: [
              {
                title: "Local drafter",
                description: "SSH-DRAFT-CHECK",
                assignee: ada.id,
              },
            ],
          })
        ).tasks[0],
      );
      const draftParentPage = await followTask(world, draftParent.id);
      await waitRun(world, draftParent.id, "completed");
      expect(replies.remoteImplicitRefused?.refused).toBe(true);
      expect(replies.remoteImplicitRefused?.text).toContain(
        "list_host_runtimes",
      );
      expect(replies.remoteDraft?.refused).toBe(false);

      const execChatId = expectPresent(draftParentPage.executionConversationId);
      await world.follow(`conversations.${execChatId}`);
      const draftRow = world
        .timeline(execChatId)
        .find((row) => row.kind === "task_draft");
      expect(draftRow).toBeDefined();
      expect(expectPresent(draftRow).data).toMatchObject({
        title: "Remote draft via remote agent",
        projectId: remoteProject.id,
        assignee: far.id,
      });

      // Confirming with wrong-machine assignee edit is refused.
      await refused(
        world.call("tasks", "confirmDraft", {
          conversationId: execChatId,
          messageId: expectPresent(draftRow).id,
          edits: { assignee: ada.id },
        }),
        "agent_other_machine",
      );

      // Confirming as-is starts and completes natively on SSH Host B.
      const confirmed = await world.call<TaskResults["confirmDraft"]>(
        "tasks",
        "confirmDraft",
        { conversationId: execChatId, messageId: expectPresent(draftRow).id },
      );
      expect(confirmed.task.projectId).toBe(remoteProject.id);
      expect(confirmed.task.assigneeAgentId).toBe(far.id);
      const confirmedRun = await sshRunIs(
        world,
        confirmed.task.id,
        "completed",
      );
      expect(confirmedRun).toMatchObject({ error: null, reported: 1 });
    } finally {
      await close();
    }
  });

  it("queues a cross-host subtask with machine_offline when the SSH host is disconnected and starts it on reconnect", async () => {
    let remoteProjectId = "";
    let remoteAgentName = "";
    const localTurn = async (said: ScriptedTurn) => {
      const tools = (await toolsOf(said)) as Tools;
      await tools.call("create_subtask", {
        title: "Deferred remote subtask",
        project: remoteProjectId,
        assignee: remoteAgentName,
        status: "backlog",
        goal: "Queue while offline, start on reconnect.",
        acceptance: "Runs on SSH Host B after reconnect.",
      });
      await tools.call("finish_task", { summary: "Queued backlog child." });
      said.say("Done.");
    };

    const lab = await sshYard(
      { runs: true, runtimes: registryOf(runtimeOf("claude", localTurn)) },
      usual,
    );
    const { world, addProject, close } = lab;
    try {
      const { host } = await lab.lab({ name: "offline-box" });
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");

      const localRepo = join(world.dataDir, "local-app");
      initGitRepo(localRepo);
      const { project: localProject } = await world.project(localRepo);
      const { project: remoteProject } = await addProject(
        host.machineId,
        "~/repo",
        "remote-repo",
      );
      remoteProjectId = remoteProject.id;

      const ada = await world.agent("Ada");
      const far = await farAgent(world, host.machineId);
      remoteAgentName = far.name;

      await world.call("tasks", "setSettings", { createTasksDirectly: true });
      const parent = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: localProject.id,
            tasks: [
              {
                title: "Local parent",
                description: "Create backlog child on remote.",
                assignee: ada.id,
              },
            ],
          })
        ).tasks[0],
      );
      await followTask(world, parent.id);
      await waitRun(world, parent.id, "completed");
      const parentDetail = await followTask(world, parent.id);
      const childId = expectPresent(
        expectPresent(parentDetail.children)[0],
      ).taskId;
      const childPage = await followTask(world, childId);
      expect(childPage).toMatchObject({
        parentId: parent.id,
        projectId: remoteProject.id,
        status: "backlog",
      });

      // Disconnect SSH host, then move child to todo -> queues with machine_offline.
      await lab.disconnect(host.id);
      await lab.standing(host.id, "disconnected");
      await world.call("tasks", "update", { taskId: childId, status: "todo" });

      await until(
        () =>
          world.host.store.readValue(
            sqlNullableText,
            "SELECT queue_reason FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
            childId,
          ) === "machine_offline",
        "cross-host subtask run to queue with machine_offline",
        15_000,
      );

      // Reconnect SSH host -> queued run starts automatically and completes on SSH Host B!
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const completed = await sshRunIs(world, childId, "completed");
      expect(completed).toMatchObject({ error: null, reported: 1 });
      const after = await followTask(world, childId);
      expect(after.workspace.path).toContain(
        join(lab.home, ".yuki-remote", "worktrees"),
      );
      expect(existsSync(expectPresent(after.workspace.path))).toBe(true);
    } finally {
      await close();
    }
  });
});
