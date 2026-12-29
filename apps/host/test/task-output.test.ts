import { sqlText } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import {
  type BoardTaskView,
  type TaskListSections,
  type TaskOutputEvent,
  type TaskResults,
  TASK_OUTPUT_EVENT,
  TASK_OUTPUT_IDLE_MS,
  TASK_OUTPUT_REFRESH_MS,
} from "@yuki/client-contracts";

import type { ScriptedTurn } from "./fixtures/oar-free-testing";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { bundleOf } from "../src/ssh/deploy";
import { TaskOutputTracker } from "../src/tasks/output";
import { connect, section, until } from "./client";
import { farAgent, longTurns, runIs } from "./ssh-agents-helpers";
import { usual, yard } from "./sshyard";
import { registryOf, runtimeOf, World } from "./world";

const repoRoot = join(import.meta.dirname, "..", "..", "..");

function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function waitOrAbort(turn: ScriptedTurn, gate: { wait: Promise<void> }) {
  return Promise.race([
    gate.wait,
    new Promise<void>((resolve) => {
      turn.signal.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    }),
  ]);
}

function fakeClock() {
  let now = 1000;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("TaskOutputTracker", () => {
  it("starts immediately on active work, throttles refreshes, stays active across long pauses, and stops on explicit idle", () => {
    const clock = fakeClock();
    const emitted: TaskOutputEvent[] = [];
    const tracker = new TaskOutputTracker({
      emit: (event) => {
        emitted.push(event);
      },
      isExecutorRun: () => true,
      now: clock.now,
    });

    // Any active signal (turn start, thinking, tool call, text) starts immediately.
    tracker.note({ taskId: "t1", runId: "r1", state: "active" });
    expect(emitted).toEqual([{ taskId: "t1", runId: "r1", state: "active" }]);

    // Rapid signals within the refresh window do not spam wire frames.
    clock.advance(100);
    tracker.note({ taskId: "t1", runId: "r1", state: "active" });
    expect(emitted).toHaveLength(1);

    clock.advance(TASK_OUTPUT_REFRESH_MS);
    tracker.note({ taskId: "t1", runId: "r1", state: "active" });
    expect(emitted).toEqual([
      { taskId: "t1", runId: "r1", state: "active" },
      { taskId: "t1", runId: "r1", state: "active" },
    ]);

    // Long silence (e.g. tool execution or model inference >10s) must NOT auto-settle to idle.
    clock.advance(TASK_OUTPUT_IDLE_MS * 30);
    expect(emitted).toHaveLength(2);

    // Explicit idle stops immediately, and duplicate idle is deduplicated.
    tracker.note({ taskId: "t1", runId: "r1", state: "idle" });
    tracker.note({ taskId: "t1", runId: "r1", state: "idle" });
    expect(emitted).toEqual([
      { taskId: "t1", runId: "r1", state: "active" },
      { taskId: "t1", runId: "r1", state: "active" },
      { taskId: "t1", runId: "r1", state: "idle" },
    ]);

    // Resumed work emits active immediately again.
    tracker.note({ taskId: "t1", runId: "r1", state: "active" });
    expect(emitted[3]).toEqual({ taskId: "t1", runId: "r1", state: "active" });

    // clearTask settles active tasks to idle once.
    tracker.clearTask("t1");
    tracker.clearTask("t1");
    expect(emitted[4]).toEqual({ taskId: "t1", runId: "r1", state: "idle" });
    expect(emitted).toHaveLength(5);

    tracker.dispose();
  });

  it("isolates tasks and runs, forwards immediate idle for executing runs, and ignores non-executor or stale runs", () => {
    const clock = fakeClock();
    const emitted: TaskOutputEvent[] = [];
    const allowed = new Set<string>(["t1:r1", "t2:r2", "t3:r3"]);
    const tracker = new TaskOutputTracker({
      emit: (event) => {
        emitted.push(event);
      },
      isExecutorRun: (taskId, runId) => allowed.has(`${taskId}:${runId}`),
      now: clock.now,
    });

    // Reviewer or ended run is ignored for both active and idle.
    tracker.note({ taskId: "t1", runId: "review-1", state: "active" });
    tracker.note({ taskId: "t1", runId: "review-1", state: "idle" });
    expect(emitted).toEqual([]);

    // An executing run pausing before any active signal still forwards its idle frame once.
    tracker.note({ taskId: "t3", runId: "r3", state: "idle" });
    tracker.note({ taskId: "t3", runId: "r3", state: "idle" });
    expect(emitted).toEqual([{ taskId: "t3", runId: "r3", state: "idle" }]);

    tracker.note({ taskId: "t1", runId: "r1", state: "active" });
    tracker.note({ taskId: "t2", runId: "r2", state: "active" });
    // Stopping t1 leaves t2 active.
    tracker.note({ taskId: "t1", runId: "r1", state: "idle" });
    expect(emitted.slice(1)).toEqual([
      { taskId: "t1", runId: "r1", state: "active" },
      { taskId: "t2", runId: "r2", state: "active" },
      { taskId: "t1", runId: "r1", state: "idle" },
    ]);

    // A new run on t2 supersedes r2; a late idle from r2 must not clear r4.
    allowed.add("t2:r4");
    tracker.note({ taskId: "t2", runId: "r4", state: "active" });
    tracker.note({ taskId: "t2", runId: "r2", state: "idle" });
    expect(emitted.slice(4)).toEqual([
      { taskId: "t2", runId: "r2", state: "idle" },
      { taskId: "t2", runId: "r4", state: "active" },
    ]);

    tracker.dispose();
  });
});

describe("task output wire events", { timeout: 15_000 }, () => {
  it("stays active across thinking, long tool execution, streaming text, and steering for unopened background tasks, then settles on end", async () => {
    const startToolA = latch();
    const endToolA = latch();
    const startSpeakA = latch();
    const finishA = latch();

    const finishB = latch();

    const runtimes = registryOf(
      runtimeOf("antigravity", async (turn) => {
        // Pure thinking phase without any text output must emit active immediately.
        turn.think("Planning changes across host and client.");
        await waitOrAbort(turn, startToolA);
        // Tool execution phase must stay active (never emit idle on tool_call_started or silence).
        await turn.tool("run_cmd", '{"cmd":"pnpm test"}', async () => {
          await waitOrAbort(turn, endToolA);
          return "ok";
        });
        await waitOrAbort(turn, startSpeakA);
        turn.say("Applying the sidebar animation fix.");
        await waitOrAbort(turn, finishA);
        turn.say("Checked dark mode as requested.");
      }),
      runtimeOf("claude", async (turn) => {
        // Unopened background task that only thinks until finished.
        turn.think("Auditing UI surfaces quietly.");
        await waitOrAbort(turn, finishB);
      }),
    );

    const world = await World.start({
      runtimes,
      isRepository: async () => false,
    });
    try {
      const folder = join(world.dataDir, "plain");
      mkdirSync(folder, { recursive: true });
      const neon = await world.agent("Neon", "antigravity");
      const mira = await world.agent("Mira", "claude");
      const { project } = await world.project(folder);
      const chat = await world.conversation(project.id, [neon.id]);

      // Subscribe ONLY to `tasks` — never open or subscribe to the tasks' execution conversations.
      world.client.wire.subscribe("tasks");
      const events: TaskOutputEvent[] = [];
      const off = world.client.wire.onEvent("tasks", (event) => {
        if (event.name === TASK_OUTPUT_EVENT) {
          events.push(event.data as TaskOutputEvent);
        }
      });
      try {
        const created = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            conversationId: chat.id,
            tasks: [
              { title: "Task Alpha", assignee: neon.id },
              { title: "Task Beta", assignee: mira.id },
            ],
          },
        );
        const alpha = expectPresent(created.tasks[0]);
        const beta = expectPresent(created.tasks[1]);

        const board = () =>
          section<TaskListSections["list"]>(world.client, "tasks", "list") ??
          [];
        const taskRow = (id: string): BoardTaskView | undefined =>
          board().find((row) => row.id === id);

        await until(
          () =>
            taskRow(alpha.id)?.runStatus === "running" &&
            taskRow(beta.id)?.runStatus === "running" &&
            typeof taskRow(alpha.id)?.runId === "string" &&
            typeof taskRow(beta.id)?.runId === "string",
          "both tasks to be running with runIds on the board",
        );

        const alphaRunId = expectPresent(
          expectPresent(taskRow(alpha.id)).runId,
        );
        const betaRunId = expectPresent(expectPresent(taskRow(beta.id)).runId);

        // Both tasks emit active during pure thinking without any text_delta.
        await until(
          () =>
            events.some(
              (e) =>
                e.taskId === alpha.id &&
                e.runId === alphaRunId &&
                e.state === "active",
            ) &&
            events.some(
              (e) =>
                e.taskId === beta.id &&
                e.runId === betaRunId &&
                e.state === "active",
            ),
          "both thinking tasks to emit active",
        );
        expect(events.some((e) => e.state === "idle")).toBe(false);

        // Entering a long-running tool call must NOT emit idle even past the old 1s silence window.
        startToolA.open();
        await new Promise((resolve) => {
          setTimeout(resolve, TASK_OUTPUT_IDLE_MS + 150);
        });
        expect(
          events.some((e) => e.taskId === alpha.id && e.state === "idle"),
        ).toBe(false);
        expect(
          events.some((e) => e.taskId === beta.id && e.state === "idle"),
        ).toBe(false);
        expect(taskRow(alpha.id)?.runStatus).toBe("running");

        // A newly connected client subscribing to `tasks` sees the running task snapshot immediately
        // without relying on replayed transient events.
        const late = connect(
          `${world.host.url.replace("http://", "ws://")}/ws`,
        );
        try {
          await until(() => late.state().status === "open", "late client open");
          const lateEvents: TaskOutputEvent[] = [];
          late.wire.onEvent("tasks", (event) => {
            if (event.name === TASK_OUTPUT_EVENT) {
              lateEvents.push(event.data as TaskOutputEvent);
            }
          });
          late.wire.subscribe("tasks");
          await until(
            () =>
              (
                section<TaskListSections["list"]>(late, "tasks", "list") ?? []
              ).some(
                (row) => row.id === alpha.id && row.runStatus === "running",
              ),
            "late client to receive running task snapshot",
          );
          expect(lateEvents).toEqual([]);

          // Finish tool call, stream text, and steer: Alpha stays active throughout (no false idle).
          endToolA.open();
          startSpeakA.open();
          const executionConversationId = world.host.store.readValue(
            sqlText,
            "SELECT id FROM conversation WHERE task_id = ?",
            alpha.id,
          );
          expect(typeof executionConversationId).toBe("string");
          await world.call("conversations", "send", {
            conversationId: expectPresent(executionConversationId),
            text: "Please also check dark mode",
            mode: "steer",
          });
          await new Promise((resolve) => {
            setTimeout(resolve, 80);
          });
          expect(
            events.some((e) => e.taskId === alpha.id && e.state === "idle"),
          ).toBe(false);

          // Ending Beta (thinking-only run without report/text ends as failed) emits idle for Beta only while Alpha remains active.
          finishB.open();
          await until(
            () =>
              events.some(
                (e) =>
                  e.taskId === beta.id &&
                  e.runId === betaRunId &&
                  e.state === "idle",
              ) && taskRow(beta.id)?.runStatus === "failed",
            "Beta idle and failed",
          );
          expect(
            events.some((e) => e.taskId === alpha.id && e.state === "idle"),
          ).toBe(false);

          // Ending Alpha emits idle and completes its run.
          finishA.open();
          await until(
            () =>
              events.some(
                (e) =>
                  e.taskId === alpha.id &&
                  e.runId === alphaRunId &&
                  e.state === "idle",
              ) && taskRow(alpha.id)?.runStatus === "completed",
            "Alpha idle and completed",
          );
        } finally {
          late.close();
        }
      } finally {
        off();
      }
    } finally {
      await world.halt();
    }
  });
});

describe("SSH remote task output wire events", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    await bundleOf(repoRoot)();
  }, 120_000);

  it("emits active while an unopened SSH remote task executes and idle when it completes", async () => {
    const lab = await yard({ runs: true }, usual);
    const { world, addProject } = lab;
    try {
      longTurns(join(lab.home, "repo"), 6);
      const { host } = await lab.lab();
      await lab.connect(host.id);
      await lab.standing(host.id, "connected");
      const { project } = await addProject(host.machineId, "~/repo");
      const far = await farAgent(world, host.machineId);

      // Subscribe ONLY to `tasks` — never open the remote task page or session stream.
      world.client.wire.subscribe("tasks");
      const events: TaskOutputEvent[] = [];
      const off = world.client.wire.onEvent("tasks", (event) => {
        if (event.name === TASK_OUTPUT_EVENT) {
          events.push(event.data as TaskOutputEvent);
        }
      });
      try {
        const created = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [
              {
                title: "Remote SSH task",
                description: "Run work on remote host.",
                assignee: far.id,
              },
            ],
          },
        );
        const task = expectPresent(created.tasks[0]);

        await until(
          () =>
            events.some((e) => e.taskId === task.id && e.state === "active"),
          "SSH remote task active event",
          30_000,
        );

        await runIs(world, task.id, "completed");
        await until(
          () => events.some((e) => e.taskId === task.id && e.state === "idle"),
          "SSH remote task idle event after completion",
          20_000,
        );
      } finally {
        off();
      }
      await lab.disconnect(host.id);
    } finally {
      await lab.close();
    }
  });
});
