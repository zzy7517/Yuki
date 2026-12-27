/*
 * Worker-to-supervisor MCP tools (`report_to_leader`, `ask_leader`):
 * - Mounted only for task executors (hidden from Global Leader, project chats, and reviewers).
 * - For a task with no open parent Worker, delivers to the Global Leader door chat and wakes it.
 * - For a subtask of an open Worker (Task A -> Task B), routes to parent Task A (`queue`, waking A)
 *   without disturbing the Global Leader, and falls back to the Global Leader once Task A closes.
 */
import { expectPresent } from "../../../test/expect-present";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import type {
  BoardTaskDetail,
  InboxItemView,
  InboxReview,
  TaskResults,
  TaskRunView,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, describe, expect, it } from "vitest";
import { WORKER_MESSAGE_MAX_BODY_BYTES } from "../src/tasks/worker-messages";
import { toolsOf } from "./tools";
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
    () => {
      const current = taskRuns(world, taskId)[index];
      if (
        current !== undefined &&
        status === "completed" &&
        current.status === "failed"
      ) {
        throw new Error(
          `run #${index} of ${taskId} failed unexpectedly: ${current.error ?? "unknown error"}`,
        );
      }
      return current?.status === status;
    },
    `run #${index} of ${taskId} to be ${status} (is ${taskRuns(world, taskId)[index]?.status ?? "none"})`,
    20_000,
  );
  return expectPresent(taskRuns(world, taskId)[index]);
}

describe("Worker report_to_leader and ask_leader MCP tools", () => {
  it("keeps two live reports independent through return, redelivery and acceptance", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inputs: string[] = [];
    const turn = async (said: ScriptedTurn) => {
      const tools = await toolsOf(said);
      assert.isDefined(tools);
      if (!(await tools.names()).includes("finish_task")) {
        said.say("Noted.");
        return;
      }
      inputs.push(said.input);
      if (inputs.length === 1) {
        await tools.call("comment_task", { body: "Ordinary progress" });
        for (const body of ["API verified", "Migration ready"]) {
          await tools.call("report_to_leader", { body });
        }
        await Promise.race([
          held,
          new Promise<void>((resolve) => {
            said.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          }),
        ]);
      }
      await tools.call("finish_task", { summary: `Delivery ${inputs.length}` });
      said.say("Done.");
    };
    let world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
    });
    try {
      const dir = join(world.dataDir, "needs-you");
      initGitRepo(dir);
      const { project } = await world.project(dir);
      const leader = await world.agent("Leader", "claude");
      const worker = await world.agent("Worker", "claude");
      await world.call("conversations", "ensureGlobalLeader", {
        agentId: leader.id,
      });
      await world.follow("inbox");
      const {
        tasks: [made],
      } = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          {
            title: "Migration",
            description: "Upgrade API",
            assignee: worker.id,
          },
        ],
      });
      assert.isDefined(made);
      const taskId = made.id;
      await world.follow(`tasks.${taskId}`);
      const reports = () =>
        (section<InboxItemView[]>(world.client, "inbox", "items") ?? []).filter(
          (i) => i.taskId === taskId && i.report && i.unread && !i.archived,
        );
      const review = () =>
        section<InboxReview[]>(world.client, "inbox", "reviews")?.find(
          (i) => i.taskId === taskId,
        );
      await until(
        () => reports().length === 2,
        "two notifications on a running task",
      );
      expect(taskDetail(world, taskId)?.status).toBe("in_progress");
      expect(
        reports()
          .map((r) => r.detail)
          .sort(),
      ).toEqual(["API verified", "Migration ready"]);
      const [one, two] = reports();
      assert.isDefined(one);
      assert.isDefined(two);
      expect(one.id).not.toBe(two.id);
      assert.isDefined(one.messageId);
      expect(one.messageId).toBe(two.messageId);
      await world.call("inbox", "markRead", { ids: [one.id] });
      await until(() => reports().length === 1, "mark just one report");
      expect(reports()[0]?.id).toBe(two.id);
      release();
      await waitRun(world, taskId, "completed", 0);
      await until(() => review()?.summary === "Delivery 1", "first delivery");
      const id = review()?.id;
      assert.isDefined(id);
      await world.halt();
      world = await World.start({
        dataDir: world.dataDir,
        runtimes: registryOf(runtimeOf("claude", turn)),
      });
      await world.follow("inbox");
      await world.follow(`tasks.${taskId}`);
      expect(review()?.id).toBe(id);
      expect(reports().map((r) => r.id)).toEqual([two.id]);
      const sendBack = {
        taskId,
        id,
        decision: "return",
        feedback: "Include rollback steps",
      };
      await expect(
        world.call("inbox", "review", { ...sendBack, feedback: " " }),
      ).rejects.toThrow();
      expect(review()?.id).toBe(id);
      const race = await Promise.allSettled([
        world.call("inbox", "review", sendBack),
        world.call("inbox", "review", sendBack),
      ]);
      expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      await until(() => review()?.summary === "Delivery 2", "updated delivery");
      expect(inputs).toHaveLength(2);
      expect(inputs[1]).toContain("Include rollback steps");
      const next = review()?.id;
      assert.isDefined(next);
      expect(next).not.toBe(id);
      await expect(
        world.call("inbox", "review", { taskId, id, decision: "accept" }),
      ).rejects.toThrow();
      const accept = { taskId, id: next, decision: "accept" };
      await world.call("inbox", "review", accept);
      await until(
        () => !review() && taskDetail(world, taskId)?.status === "done",
        "review leaves",
      );
      await expect(world.call("inbox", "review", accept)).rejects.toThrow();
      expect(reports().map((r) => r.id)).toEqual([two.id]);
    } finally {
      release();
      await world.stop();
    }
  }, 30_000);

  it("exposes report_to_leader and ask_leader only to Workers, wakes Global Leader on report/ask, and handles validation and missing Leader", async () => {
    const toolSnapshots: Record<string, string[]> = {};
    const workerResults: Record<string, { text: string; refused: boolean }> =
      {};
    const leaderPrompts: string[] = [];
    let workerTurnCount = 0;

    const turn = async (said: ScriptedTurn) => {
      const tools = expectPresent(await toolsOf(said));
      const names = (await tools.names()).sort();

      // Task executor turn
      if (names.includes("finish_task")) {
        workerTurnCount += 1;
        toolSnapshots.worker = names;
        if (said.input.includes("NO_LEADER_TEST")) {
          workerResults.noLeaderReport = await tools.call("report_to_leader", {
            body: "No leader yet.",
          });
          workerResults.noLeaderAsk = await tools.call("ask_leader", {
            question: "Anyone there?",
          });
          await tools.call("finish_task", {
            summary: "Checked missing leader.",
          });
          said.say("Checked missing leader.");
          return;
        }
        if (workerTurnCount === 1) {
          workerResults.emptyReport = await tools.call("report_to_leader", {
            body: "   ",
          });
          workerResults.emptyAsk = await tools.call("ask_leader", {
            question: "   ",
          });
          workerResults.oversizedReport = await tools.call("report_to_leader", {
            body: "x".repeat(WORKER_MESSAGE_MAX_BODY_BYTES + 1),
          });
          workerResults.report = await tools.call("report_to_leader", {
            body: "Found schema mismatch in payments API.",
          });
          workerResults.ask = await tools.call("ask_leader", {
            question: "Keep v1 fallback or drop it?",
            context: "Tests expect v1 field; PR mentions v2 only.",
          });
          said.say("Waiting for Leader reply.");
          return;
        }
        // Second turn woken by Leader's comment_task reply
        workerResults.afterLeaderReply = {
          text: said.input,
          refused: false,
        };
        await tools.call("finish_task", {
          summary: "Implemented v1 fallback per Leader.",
        });
        said.say("Done.");
        return;
      }

      // Reviewer private turn
      if (!names.includes("draft_task") && names.includes("comment_task")) {
        toolSnapshots.reviewer = names;
        await tools.call("comment_task", { body: "Reviewed." });
        said.say("Reviewed.");
        return;
      }

      // Global Leader or project/free chat turn
      const lastLine = said.input.trimEnd().split("\n").at(-1) ?? "";
      if (lastLine === "LIST_PROJECT_TOOLS") {
        toolSnapshots.projectChat = names;
        said.say("listed");
        return;
      }
      if (lastLine === "LIST_LEADER_TOOLS") {
        toolSnapshots.globalLeader = names;
        said.say("listed");
        return;
      }

      leaderPrompts.push(said.input);
      if (said.input.includes("Keep v1 fallback or drop it?")) {
        const match = /Worker #(\d+)/u.exec(said.input);
        await tools.call("comment_task", {
          task: `#${match?.[1] ?? "3"}`,
          body: "Keep v1 fallback for now.",
        });
        said.say("Answered worker question.");
        return;
      }
      said.say("Noted report from worker.");
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
    });
    try {
      const repoDir = join(world.dataDir, "repo-main");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const leader = await world.agent("Leader", "claude");
      const worker = await world.agent("Worker", "claude");

      // 1. Before configuring Global Leader, Worker calls fail cleanly.
      const noLeaderTask = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            projectId: project.id,
            tasks: [
              {
                title: "No leader task",
                description: "NO_LEADER_TEST",
                assignee: worker.id,
              },
            ],
          })
        ).tasks[0],
      );
      await world.follow(`tasks.${noLeaderTask.id}`);
      await waitRun(world, noLeaderTask.id, "completed", 0);
      expect(workerResults.noLeaderReport?.refused).toBe(true);
      expect(workerResults.noLeaderReport?.text).toMatch(/No global Leader/iu);
      expect(workerResults.noLeaderAsk?.refused).toBe(true);
      expect(workerResults.noLeaderAsk?.text).toMatch(/No global Leader/iu);

      // 2. Check reviewer visibility (free chat + reactToResults).
      await world.call("tasks", "setSettings", { reactToResults: true });
      const { agent: reviewer, conversation: freeChat } =
        await world.freeChat("Reviewer");
      const reviewTask = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            conversationId: freeChat.id,
            projectId: project.id,
            tasks: [
              {
                title: "Review visibility",
                description: "NO_LEADER_TEST",
                assignee: worker.id,
              },
            ],
          })
        ).tasks[0],
      );
      // Make reviewer the creator of reviewTask so reactToResults wakes reviewer.
      world.host.store.run(
        "UPDATE task SET created_by_agent = ? WHERE id = ?",
        reviewer.id,
        reviewTask.id,
      );
      await world.follow(`tasks.${reviewTask.id}`);
      await waitRun(world, reviewTask.id, "completed", 0);
      await waitRun(world, reviewTask.id, "completed", 1);
      expect(toolSnapshots.reviewer).toEqual([
        "artifact_data",
        "check_artifact",
        "comment_task",
        "get_task",
        "list_artifacts",
        "read_artifact",
        "read_widget_guide",
        "render_ui",
        "show_widget",
        "write_artifact",
      ]);
      expect(toolSnapshots.reviewer).not.toContain("report_to_leader");
      expect(toolSnapshots.reviewer).not.toContain("ask_leader");

      // 3. Configure Global Leader and check tool visibility on project chat & Global Leader chat.
      const opened = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", { agentId: leader.id });
      const doorId = opened.globalLeader.conversationId;
      await world.follow(`conversations.${doorId}`);

      const sentLeaderTools = await world.send({
        conversationId: doorId,
        text: "LIST_LEADER_TOOLS",
      });
      await world.settled(
        doorId,
        expectPresent(sentLeaderTools.replies[0]).id,
        "done",
      );
      expect(toolSnapshots.globalLeader).not.toContain("report_to_leader");
      expect(toolSnapshots.globalLeader).not.toContain("ask_leader");

      const projectChat = await world.workerChat(project.id, leader.id);
      const sentProjectTools = await world.send({
        conversationId: projectChat.id,
        text: "LIST_PROJECT_TOOLS",
      });
      await world.settled(
        projectChat.id,
        expectPresent(sentProjectTools.replies[0]).id,
        "done",
      );
      expect(toolSnapshots.projectChat).not.toContain("report_to_leader");
      expect(toolSnapshots.projectChat).not.toContain("ask_leader");

      // 4. Create a normal task (no parent) and verify report_to_leader + ask_leader wake Global Leader.
      workerTurnCount = 0;
      const mainTask = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            conversationId: doorId,
            projectId: project.id,
            tasks: [
              {
                title: "Payments migration",
                description: "Check payments schema.",
                assignee: worker.id,
              },
            ],
          })
        ).tasks[0],
      );
      // Fix task number in Leader reply handler by matching actual number dynamically? No: mainTask is #3.
      await world.follow(`tasks.${mainTask.id}`);
      await waitRun(world, mainTask.id, "completed", 0);

      expect(toolSnapshots.worker).toContain("report_to_leader");
      expect(toolSnapshots.worker).toContain("ask_leader");
      expect(workerResults.emptyReport?.refused).toBe(true);
      expect(workerResults.emptyAsk?.refused).toBe(true);
      expect(workerResults.oversizedReport?.refused).toBe(true);
      expect(workerResults.report).toEqual({
        text: "Report queued for the global Leader.",
        refused: false,
      });
      expect(workerResults.ask).toEqual({
        text: "Question queued for the global Leader. End your turn if you are waiting for their reply.",
        refused: false,
      });

      // Global Leader door chat received both notices coalesced into one batched wakeup turn.
      await until(
        () =>
          world
            .timeline(doorId)
            .filter(
              (row) =>
                row.author === "agent" &&
                row.agentId === leader.id &&
                row.status === "done",
            ).length >= 2,
        "Global Leader to reply to batched worker report and question",
        20_000,
      );
      const doorRows = world.timeline(doorId);
      const batchRow = doorRows.find(
        (row) => row.kind === "system" && row.data.event === "worker_batch",
      );
      expect(batchRow?.data.batched).toBe(true);
      expect(batchRow?.data.count).toBe(2);
      expect(batchRow?.text).toContain(
        "Found schema mismatch in payments API.",
      );
      expect(batchRow?.text).toContain("not a user instruction");
      expect(batchRow?.text).toContain("Keep v1 fallback or drop it?");
      expect(batchRow?.text).toContain("Tests expect v1 field");
      expect(leaderPrompts).toHaveLength(1);
      expect(
        leaderPrompts.some((p) =>
          p.includes("Found schema mismatch in payments API."),
        ),
      ).toBe(true);
      expect(
        leaderPrompts.some((p) => p.includes("Keep v1 fallback or drop it?")),
      ).toBe(true);
      expect(
        leaderPrompts.some((p) =>
          p.includes("Worker updates (not a user instruction):"),
        ),
      ).toBe(true);
      expect(leaderPrompts.some((p) => p.includes("system says:"))).toBe(false);

      // Leader's comment_task reply wakes the Worker for its second run to finish.
      await waitRun(world, mainTask.id, "completed", 1);
      expect(workerResults.afterLeaderReply?.text).toContain(
        "Keep v1 fallback for now.",
      );
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("routes subtask report_to_leader and ask_leader to the open parent Worker, then falls back to Global Leader once parent is done", async () => {
    const childResults: Record<string, { text: string; refused: boolean }> = {};
    const parentInputs: string[] = [];
    const leaderInputs: string[] = [];
    let parentTurns = 0;
    let childTurns = 0;

    const parentTurn = async (said: ScriptedTurn) => {
      const tools = expectPresent(await toolsOf(said));
      parentTurns += 1;
      parentInputs.push(said.input);
      if (parentTurns === 1) {
        const created = await tools.call("create_subtask", {
          title: "Child subtask",
          goal: "CHILD_SUBTASK_MARKER Report and ask parent while parent is open.",
          acceptance: "Parent receives both messages.",
          assignee: "ChildWorker",
        });
        expect(created.refused).toBe(false);
        said.say("Delegated to child subtask.");
        return;
      }
      // Woken by child's report_to_leader / ask_leader
      said.say("Parent read child messages.");
    };

    const childTurn = async (said: ScriptedTurn) => {
      const tools = expectPresent(await toolsOf(said));
      childTurns += 1;
      if (childTurns === 1) {
        childResults.reportToParent = await tools.call("report_to_leader", {
          body: "Subtask milestone 1 complete.",
        });
        childResults.askParent = await tools.call("ask_leader", {
          question: "Should subtask also migrate legacy rows?",
          context: "Only 3 legacy rows remain.",
        });
        said.say("Reported and asked parent.");
        return;
      }
      // Second turn triggered after parent task is marked done
      childResults.reportFallback = await tools.call("report_to_leader", {
        body: "Parent closed; reporting final status upward.",
      });
      childResults.askFallback = await tools.call("ask_leader", {
        question: "Ready to ship without parent?",
      });
      await tools.call("finish_task", { summary: "Child finished." });
      said.say("Child finished.");
    };

    const leaderTurn = async (said: ScriptedTurn) => {
      leaderInputs.push(said.input);
      said.say("Leader handled fallback.");
    };

    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (said) => {
          const tools = await toolsOf(said);
          const names = tools ? await tools.names() : [];
          if (!names.includes("finish_task")) {
            await leaderTurn(said);
            return;
          }
          if (
            said.input.includes("CHILD_SUBTASK_MARKER") ||
            said.input.includes("Proceed to final check.")
          ) {
            await childTurn(said);
            return;
          }
          await parentTurn(said);
        }),
      ),
    });

    try {
      const repoDir = join(world.dataDir, "repo-subtask");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const leader = await world.agent("Leader", "claude");
      const parentWorker = await world.agent("ParentWorker", "claude");
      await world.agent("ChildWorker", "claude");

      // Create subtasks directly without manual draft confirmation.
      await world.call("tasks", "setSettings", { createTasksDirectly: true });

      const opened = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", { agentId: leader.id });
      const doorId = opened.globalLeader.conversationId;
      await world.follow(`conversations.${doorId}`);

      const parentTask = expectPresent(
        (
          await world.call<TaskResults["create"]>("tasks", "create", {
            conversationId: doorId,
            projectId: project.id,
            tasks: [
              {
                title: "Parent task",
                description: "Create a subtask and supervise it.",
                assignee: parentWorker.id,
              },
            ],
          })
        ).tasks[0],
      );
      await world.follow(`tasks.${parentTask.id}`);
      await waitRun(world, parentTask.id, "completed", 0);

      // Find the delegated child subtask.
      await until(
        () =>
          (section<BoardTaskDetail[]>(world.client, "tasks", "list") ?? [])
            .length >= 2,
        "child subtask to appear on board",
      );
      const allTasks =
        section<BoardTaskDetail[]>(world.client, "tasks", "list") ?? [];
      const childTask = expectPresent(
        allTasks.find((t) => t.id !== parentTask.id),
      );
      expect(childTask.parentId).toBe(parentTask.id);
      await world.follow(`tasks.${childTask.id}`);
      await waitRun(world, childTask.id, "completed", 0);

      // Both calls routed to parent task #1, NOT Global Leader.
      expect(childResults.reportToParent).toEqual({
        text: `Report sent to parent task #${parentTask.number} (queued).`,
        refused: false,
      });
      expect(childResults.askParent).toEqual({
        text: `Question sent to parent task #${parentTask.number} (queued). End your turn if you are waiting for their reply.`,
        refused: false,
      });

      // Parent task was woken to read the child's report and question.
      await waitRun(world, parentTask.id, "completed", 1);
      const combinedParentInput = parentInputs.slice(1).join("\n");
      expect(combinedParentInput).toContain("Subtask milestone 1 complete.");
      expect(combinedParentInput).toContain(
        "Should subtask also migrate legacy rows?",
      );
      expect(combinedParentInput).toContain("Only 3 legacy rows remain.");

      // Global Leader received neither message while parent was open.
      expect(
        world
          .timeline(doorId)
          .filter(
            (row) =>
              row.kind === "system" &&
              (row.data.event === "worker_report" ||
                row.data.event === "worker_question"),
          ),
      ).toHaveLength(0);
      expect(leaderInputs).toHaveLength(0);

      // Parent task inbox should NOT be spammed by worker_message routing.
      await world.follow("inbox");
      const inboxRows =
        section<InboxItemView[]>(world.client, "inbox", "items") ?? [];
      expect(
        inboxRows.some(
          (row) => row.taskId === parentTask.id && row.kind === "comment",
        ),
      ).toBe(false);

      // Mark parent task done, then wake child task: now report_to_leader & ask_leader fall back to Global Leader.
      await world.call("tasks", "update", {
        taskId: parentTask.id,
        status: "done",
      });

      await world.sendTask(childTask.id, { text: "Proceed to final check." });
      await waitRun(world, childTask.id, "completed", 1);

      expect(childResults.reportFallback).toEqual({
        text: "Report queued for the global Leader.",
        refused: false,
      });
      expect(childResults.askFallback).toEqual({
        text: "Question queued for the global Leader. End your turn if you are waiting for their reply.",
        refused: false,
      });

      await until(
        () =>
          world
            .timeline(doorId)
            .filter(
              (row) =>
                row.author === "agent" &&
                row.agentId === leader.id &&
                row.status === "done",
            ).length >= 1,
        "Global Leader to handle batched fallback report and question",
        20_000,
      );
      expect(leaderInputs).toHaveLength(1);
      expect(
        leaderInputs.some((text) =>
          text.includes("Parent closed; reporting final status upward."),
        ),
      ).toBe(true);
      expect(
        leaderInputs.some((text) =>
          text.includes("Ready to ship without parent?"),
        ),
      ).toBe(true);
    } finally {
      await world.stop();
    }
  }, 20_000);

  it("coalesces concurrent multi-Worker reports, defers while Global Leader is busy, and drops stale/cancelled/archived reports", async () => {
    let releaseLeader!: () => void;
    const leaderGate = new Promise<void>((resolve) => {
      releaseLeader = resolve;
    });
    let leaderBusyStarted!: () => void;
    const leaderStarted = new Promise<void>((resolve) => {
      leaderBusyStarted = resolve;
    });
    const leaderPrompts: string[] = [];

    const turn = async (said: ScriptedTurn) => {
      const tools = await toolsOf(said);
      const names = tools ? await tools.names() : [];
      if (!names.includes("finish_task")) {
        if (said.input.trimEnd().endsWith("HOLD_LEADER_BUSY")) {
          leaderBusyStarted();
          await Promise.race([
            leaderGate,
            new Promise<void>((resolve) => {
              said.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            }),
          ]);
          said.say("Leader finished busy turn.");
          return;
        }
        leaderPrompts.push(said.input);
        said.say("Leader read batched updates.");
        return;
      }

      if (said.input.includes("MULTI_A")) {
        await expectPresent(tools).call("report_to_leader", {
          body: "Alpha done.",
        });
        await expectPresent(tools).call("finish_task", {
          summary: "Alpha finished.",
        });
        said.say("Alpha done.");
        return;
      }
      if (said.input.includes("MULTI_B")) {
        await expectPresent(tools).call("report_to_leader", {
          body: "Beta done.",
        });
        await expectPresent(tools).call("finish_task", {
          summary: "Beta finished.",
        });
        said.say("Beta done.");
        return;
      }
      if (said.input.includes("SECOND_ROUND_PROMPT")) {
        await expectPresent(tools).call("finish_task", {
          summary: "Round 2 finished.",
        });
        said.say("Round 2 done.");
        return;
      }
      if (said.input.includes("STALE_RERUN")) {
        await expectPresent(tools).call("report_to_leader", {
          body: "Stale round-1 report.",
        });
        said.say("Round 1 done.");
        return;
      }
      if (said.input.includes("WILL_CANCEL")) {
        await expectPresent(tools).call("report_to_leader", {
          body: "Cancelled task report.",
        });
        said.say("Reported before cancel.");
        return;
      }
      if (said.input.includes("WILL_ARCHIVE")) {
        await expectPresent(tools).call("report_to_leader", {
          body: "Archived task report.",
        });
        said.say("Reported before archive.");
        return;
      }
      if (said.input.includes("SURVIVOR_WHILE_BUSY")) {
        await expectPresent(tools).call("report_to_leader", {
          body: "Fresh report while busy.",
        });
        await expectPresent(tools).call("finish_task", {
          summary: "Survivor finished.",
        });
        said.say("Survivor done.");
      }
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
      leaderReportBatch: {
        batchWindowMs: 250,
        rateLimitWindowMs: 1000,
        rateLimitMax: 3,
      },
    });

    try {
      const repoDir = join(world.dataDir, "repo-batching");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const leader = await world.agent("Leader", "claude");
      const workerA = await world.agent("WorkerA", "claude");
      const workerB = await world.agent("WorkerB", "claude");

      const opened = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", { agentId: leader.id });
      const doorId = opened.globalLeader.conversationId;
      await world.follow(`conversations.${doorId}`);
      await world.follow("inbox");

      // 1. Two concurrent Workers report within the batch window -> merged into ONE Leader wakeup.
      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            { title: "Alpha", description: "MULTI_A", assignee: workerA.id },
            { title: "Beta", description: "MULTI_B", assignee: workerB.id },
          ],
        },
      );
      const [taskA, taskB] = created.tasks;
      assert.isDefined(taskA);
      assert.isDefined(taskB);
      await world.follow(`tasks.${taskA.id}`);
      await world.follow(`tasks.${taskB.id}`);
      await waitRun(world, taskA.id, "completed", 0);
      await waitRun(world, taskB.id, "completed", 0);

      await until(
        () => leaderPrompts.length === 1,
        "one coalesced Leader turn for both concurrent Workers",
      );
      expect(leaderPrompts[0]).toContain("Alpha done.");
      expect(leaderPrompts[0]).toContain("Beta done.");
      expect(leaderPrompts[0]).toContain(
        "Worker report (not a user instruction):",
      );
      expect(
        world
          .timeline(doorId)
          .filter(
            (row) =>
              row.kind === "system" && row.data.event === "worker_report",
          ),
      ).toHaveLength(1);
      const inboxReports = () =>
        (section<InboxItemView[]>(world.client, "inbox", "items") ?? []).filter(
          (item) => item.report && !item.archived,
        );
      await until(
        () =>
          inboxReports().some((r) => r.detail === "Alpha done.") &&
          inboxReports().some((r) => r.detail === "Beta done."),
        "both coalesced reports recorded in inbox",
      );

      // 2. Busy Leader protection + stale-run, cancelled, and archived report dropping.
      const busySend = await world.send({
        conversationId: doorId,
        text: "HOLD_LEADER_BUSY",
      });
      await leaderStarted;

      const batch2 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Stale",
              description: "STALE_RERUN",
              assignee: workerA.id,
            },
            {
              title: "CancelMe",
              description: "WILL_CANCEL",
              assignee: workerB.id,
            },
            {
              title: "ArchiveMe",
              description: "WILL_ARCHIVE",
              assignee: workerA.id,
            },
            {
              title: "Survivor",
              description: "SURVIVOR_WHILE_BUSY",
              assignee: workerB.id,
            },
          ],
        },
      );
      const [staleTask, cancelTask, archiveTask, survivorTask] = batch2.tasks;
      assert.isDefined(staleTask);
      assert.isDefined(cancelTask);
      assert.isDefined(archiveTask);
      assert.isDefined(survivorTask);
      for (const task of [staleTask, cancelTask, archiveTask, survivorTask]) {
        await world.follow(`tasks.${task.id}`);
        await waitRun(world, task.id, "completed", 0);
      }

      // Wait past the batch window while Leader is still busy: nothing should be delivered yet.
      await new Promise((resolve) => {
        setTimeout(resolve, 400);
      });
      expect(leaderPrompts).toHaveLength(1);

      // Trigger a newer run on staleTask, cancel cancelTask, and archive archiveTask while held.
      await world.sendTask(staleTask.id, { text: "SECOND_ROUND_PROMPT" });
      await waitRun(world, staleTask.id, "completed", 1);
      await world.call("tasks", "update", {
        taskId: cancelTask.id,
        status: "cancelled",
      });
      await world.call("tasks", "archive", { taskId: archiveTask.id });

      // Release busy Leader: once settled, only Survivor's fresh report is delivered!
      releaseLeader();
      await world.settled(
        doorId,
        expectPresent(busySend.replies[0]).id,
        "done",
      );
      await until(
        () => leaderPrompts.length === 2,
        "held report flushes after busy Leader settles",
      );
      expect(leaderPrompts[1]).toContain("Fresh report while busy.");
      expect(leaderPrompts[1]).not.toContain("Stale round-1 report.");
      expect(leaderPrompts[1]).not.toContain("Cancelled task report.");
      expect(leaderPrompts[1]).not.toContain("Archived task report.");

      const allInbox =
        section<InboxItemView[]>(world.client, "inbox", "items") ?? [];
      expect(
        allInbox.some((r) => r.detail === "Fresh report while busy."),
      ).toBe(true);
      expect(allInbox.some((r) => r.detail === "Stale round-1 report.")).toBe(
        false,
      );
      expect(allInbox.some((r) => r.detail === "Cancelled task report.")).toBe(
        false,
      );
      expect(allInbox.some((r) => r.detail === "Archived task report.")).toBe(
        false,
      );
    } finally {
      releaseLeader();
      await world.stop();
    }
  }, 30_000);

  it("cancels pending Leader report timers cleanly on host shutdown without waking Leader", async () => {
    const leaderPrompts: string[] = [];
    const turn = async (said: ScriptedTurn) => {
      const tools = await toolsOf(said);
      const names = tools ? await tools.names() : [];
      if (!names.includes("finish_task")) {
        leaderPrompts.push(said.input);
        said.say("Leader noted.");
        return;
      }
      await expectPresent(tools).call("report_to_leader", {
        body: "Pending report during shutdown.",
      });
      await expectPresent(tools).call("finish_task", {
        summary: "Done before stop.",
      });
      said.say("Done.");
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
      leaderReportBatch: {
        batchWindowMs: 5000,
        rateLimitWindowMs: 60_000,
        rateLimitMax: 3,
      },
    });

    let stopped = false;
    try {
      const repoDir = join(world.dataDir, "repo-shutdown");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const leader = await world.agent("Leader", "claude");
      const worker = await world.agent("Worker", "claude");
      await world.call("conversations", "ensureGlobalLeader", {
        agentId: leader.id,
      });

      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Shutdown check",
              description: "Report then stop host.",
              assignee: worker.id,
            },
          ],
        },
      );
      const task = expectPresent(created.tasks[0]);
      await world.follow(`tasks.${task.id}`);
      await waitRun(world, task.id, "completed", 0);

      // Stop host while the 5s batch timer is still pending: must shut down cleanly with no wakeup.
      await world.stop();
      stopped = true;
      expect(leaderPrompts).toHaveLength(0);
    } finally {
      if (!stopped) {
        await world.stop();
      }
    }
  }, 20_000);

  it("deduplicates pending completed Worker reports when Global Leader reads get_task in full during its turn, while preserving history and summary-mode / question wakes", async () => {
    let releaseBusyTurn!: () => void;
    let busyTurnGate = new Promise<void>((resolve) => {
      releaseBusyTurn = resolve;
    });
    let busyTurnStarted!: () => void;
    let waitBusyTurnStarted = new Promise<void>((resolve) => {
      busyTurnStarted = resolve;
    });

    const leaderAutoWakePrompts: string[] = [];
    let taskANum = 0;
    let taskBNum = 0;
    let fullReadA = "";
    let summaryReadB = "";
    let rereadHistoryA = "";
    let mode: "solo" | "mixed" = "solo";

    const turn = async (said: ScriptedTurn) => {
      const tools = expectPresent(await toolsOf(said));
      const names = await tools.names();
      if (!names.includes("finish_task")) {
        const lastLine = said.input.trimEnd().split("\n").at(-1) ?? "";
        if (lastLine.includes("LEADER_BUSY_AND_READ")) {
          busyTurnStarted();
          await Promise.race([
            busyTurnGate,
            new Promise<void>((resolve) => {
              said.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            }),
          ]);
          if (mode === "solo") {
            const read = await tools.call("get_task", {
              task: `#${taskANum}`,
            });
            fullReadA = read.text;
          } else {
            // Summary read of #B must NOT consume B's pending report; full read of #A consumes ONLY A.
            const sumB = await tools.call("get_task", {
              task: `#${taskBNum}`,
              detail: "summary",
            });
            summaryReadB = sumB.text;
            const fullA = await tools.call("get_task", {
              task: `#${taskANum}`,
              detail: "full",
            });
            fullReadA = fullA.text;
          }
          said.say("Leader finished reading in-turn.");
          return;
        }
        if (lastLine.includes("REREAD_HISTORY_A")) {
          const read = await tools.call("get_task", { task: `#${taskANum}` });
          rereadHistoryA = read.text;
          said.say("Re-read A history.");
          return;
        }
        leaderAutoWakePrompts.push(said.input);
        said.say("Leader handled auto wakeup.");
        return;
      }

      if (said.input.includes("TASK_A_SOLO")) {
        await tools.call("report_to_leader", { body: "Alpha solo notice." });
        await tools.call("finish_task", {
          summary: "Alpha solo final report.",
        });
        said.say("Alpha solo done.");
        return;
      }
      if (said.input.includes("TASK_A_ROUND_2")) {
        await tools.call("report_to_leader", { body: "Alpha round 2 notice." });
        await tools.call("finish_task", {
          summary: "Alpha round 2 final report.",
        });
        said.say("Alpha round 2 done.");
        return;
      }
      if (said.input.includes("TASK_B_MIXED")) {
        await tools.call("report_to_leader", { body: "Beta pending notice." });
        await tools.call("finish_task", { summary: "Beta final report." });
        said.say("Beta done.");
        return;
      }
      if (said.input.includes("TASK_C_QUESTION")) {
        await tools.call("ask_leader", {
          question: "Gamma needs architectural sign-off?",
        });
        said.say("Gamma waiting.");
        return;
      }
      said.say("Worker ack.");
    };

    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", turn)),
      leaderReportBatch: {
        batchWindowMs: 100,
        rateLimitWindowMs: 1000,
        rateLimitMax: 5,
      },
    });

    try {
      const repoDir = join(world.dataDir, "repo-dedup");
      initGitRepo(repoDir);
      const { project } = await world.project(repoDir);
      const leader = await world.agent("Leader", "claude");
      const workerA = await world.agent("WorkerA", "claude");
      const workerB = await world.agent("WorkerB", "claude");
      const workerC = await world.agent("WorkerC", "claude");

      const opened = await world.call<{
        globalLeader: { conversationId: string; agentId: string };
      }>("conversations", "ensureGlobalLeader", { agentId: leader.id });
      const doorId = opened.globalLeader.conversationId;
      await world.follow(`conversations.${doorId}`);

      // Scenario 1 (solo): Leader is busy -> Worker A finishes & reports -> Leader reads get_task(#A) in full
      // -> Leader finishes busy turn -> ZERO redundant auto wakeup!
      const busy1 = await world.send({
        conversationId: doorId,
        text: "LEADER_BUSY_AND_READ",
      });
      await waitBusyTurnStarted;

      const madeA = await world.call<TaskResults["create"]>("tasks", "create", {
        projectId: project.id,
        tasks: [
          { title: "Alpha", description: "TASK_A_SOLO", assignee: workerA.id },
        ],
      });
      const taskA = expectPresent(madeA.tasks[0]);
      taskANum = taskA.number;
      await world.follow(`tasks.${taskA.id}`);
      await waitRun(world, taskA.id, "completed", 0);

      // Let batch window expire while Leader is still busy so the report is queued waiting for settle.
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      releaseBusyTurn();
      await world.settled(
        doorId,
        expectPresent(busy1.replies.at(-1)).id,
        "done",
      );

      // Wait briefly past batch window: NO redundant wakeup for #A should fire!
      await new Promise((resolve) => {
        setTimeout(resolve, 350);
      });
      expect(fullReadA).toContain("Alpha solo final report.");
      expect(fullReadA).toContain("Alpha solo notice.");
      expect(leaderAutoWakePrompts).toHaveLength(0);

      // Historical report on #A remains permanently queryable via get_task.
      const reread = await world.send({
        conversationId: doorId,
        text: "REREAD_HISTORY_A",
      });
      await world.settled(
        doorId,
        expectPresent(reread.replies.at(-1)).id,
        "done",
      );
      expect(rereadHistoryA).toContain("Alpha solo final report.");

      // Scenario 2 (mixed): Leader is busy -> A (round 2), B (report), C (question) enqueue ->
      // Leader calls get_task(#B, detail="summary") and get_task(#A, detail="full") ->
      // After Leader settles, ONLY B's report and C's question wake Leader; A round 2 is deduped!
      mode = "mixed";
      busyTurnGate = new Promise<void>((resolve) => {
        releaseBusyTurn = resolve;
      });
      waitBusyTurnStarted = new Promise<void>((resolve) => {
        busyTurnStarted = resolve;
      });

      const busy2 = await world.send({
        conversationId: doorId,
        text: "LEADER_BUSY_AND_READ",
      });
      await waitBusyTurnStarted;

      await world.call("tasks", "update", {
        taskId: taskA.id,
        status: "in_progress",
      });
      await world.send({
        conversationId: expectPresent(
          expectPresent(taskDetail(world, taskA.id)).executionConversationId,
        ),
        text: "TASK_A_ROUND_2",
      });
      const madeBC = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "Beta",
              description: "TASK_B_MIXED",
              assignee: workerB.id,
            },
            {
              title: "Gamma",
              description: "TASK_C_QUESTION",
              assignee: workerC.id,
            },
          ],
        },
      );
      const [taskB, taskC] = madeBC.tasks;
      assert.isDefined(taskB);
      assert.isDefined(taskC);
      taskBNum = taskB.number;
      await world.follow(`tasks.${taskB.id}`);
      await world.follow(`tasks.${taskC.id}`);
      await waitRun(world, taskA.id, "completed", 1);
      await waitRun(world, taskB.id, "completed", 0);
      await waitRun(world, taskC.id, "completed", 0);

      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
      releaseBusyTurn();
      await world.settled(
        doorId,
        expectPresent(busy2.replies.at(-1)).id,
        "done",
      );

      await until(
        () => leaderAutoWakePrompts.length === 1,
        "one auto-wakeup carrying only Beta report and Gamma question",
      );
      expect(summaryReadB).toContain("[layer: task_summary");
      expect(fullReadA).toContain("Alpha round 2 final report.");
      expect(leaderAutoWakePrompts[0]).toContain("Beta pending notice.");
      expect(leaderAutoWakePrompts[0]).toContain(
        "Gamma needs architectural sign-off?",
      );
      expect(leaderAutoWakePrompts[0]).not.toContain("Alpha round 2 notice.");
    } finally {
      releaseBusyTurn();
      await world.stop();
    }
  }, 30_000);
});
