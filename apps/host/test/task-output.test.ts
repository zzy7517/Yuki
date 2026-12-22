import type {
  BoardTaskView,
  TaskListSections,
  TaskOutputEvent,
  TaskResults,
} from "@yuki/client-contracts";
import {
  TASK_OUTPUT_EVENT,
  TASK_OUTPUT_IDLE_MS,
  TASK_OUTPUT_REFRESH_MS,
} from "@yuki/client-contracts";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TaskOutputTracker } from "../src/tasks/output";
import { connect, section, until } from "./client";
import { registryOf, runtimeOf, World } from "./world";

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
    new Promise<void>((resolve) =>
      turn.signal.addEventListener("abort", () => resolve(), { once: true }),
    ),
  ]);
}

function fakeClock() {
  let now = 1_000;
  let nextId = 1;
  const scheduled = new Map<number, { due: number; fn: () => void }>();
  return {
    now: () => now,
    schedule: (fn: () => void, ms: number) => {
      const id = nextId++;
      scheduled.set(id, { due: now + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    unschedule: (timer: ReturnType<typeof setTimeout>) => {
      scheduled.delete(timer as unknown as number);
    },
    advance: (ms: number) => {
      const target = now + ms;
      for (;;) {
        let next: [number, { due: number; fn: () => void }] | undefined;
        for (const entry of scheduled.entries()) {
          if (entry[1].due > target) continue;
          if (!next || entry[1].due < next[1].due) next = entry;
        }
        if (!next) break;
        scheduled.delete(next[0]);
        now = next[1].due;
        next[1].fn();
      }
      now = target;
    },
    pendingCount: () => scheduled.size,
  };
}

describe("TaskOutputTracker", () => {
  it("starts immediately on visible text, throttles refreshes, settles on silence, and resumes smoothly", () => {
    const clock = fakeClock();
    const emitted: TaskOutputEvent[] = [];
    const tracker = new TaskOutputTracker({
      emit: (event) => emitted.push(event),
      isExecutorRun: () => true,
      now: clock.now,
      schedule: clock.schedule,
      unschedule: clock.unschedule,
    });

    // Leading whitespace-only deltas do not falsely start an active stream.
    tracker.note({
      taskId: "t1",
      runId: "r1",
      state: "active",
      hasVisibleText: false,
    });
    expect(emitted).toEqual([]);

    // First visible delta starts immediately.
    tracker.note({
      taskId: "t1",
      runId: "r1",
      state: "active",
      hasVisibleText: true,
    });
    expect(emitted).toEqual([{ taskId: "t1", runId: "r1", state: "active" }]);

    // Rapid deltas within the refresh window reset the silence timer without spamming frames.
    clock.advance(100);
    tracker.note({
      taskId: "t1",
      runId: "r1",
      state: "active",
      hasVisibleText: false,
    });
    expect(emitted).toHaveLength(1);

    clock.advance(TASK_OUTPUT_REFRESH_MS);
    tracker.note({
      taskId: "t1",
      runId: "r1",
      state: "active",
      hasVisibleText: true,
    });
    expect(emitted).toEqual([
      { taskId: "t1", runId: "r1", state: "active" },
      { taskId: "t1", runId: "r1", state: "active" },
    ]);

    // Still active just before the silence window elapses.
    clock.advance(TASK_OUTPUT_IDLE_MS - 1);
    expect(emitted).toHaveLength(2);

    // Silence reaches TASK_OUTPUT_IDLE_MS -> settles to idle.
    clock.advance(1);
    expect(emitted).toEqual([
      { taskId: "t1", runId: "r1", state: "active" },
      { taskId: "t1", runId: "r1", state: "active" },
      { taskId: "t1", runId: "r1", state: "idle" },
    ]);
    expect(clock.pendingCount()).toBe(0);

    // Resumed output starts immediately again, and explicit idle stops immediately without duplicate timeout idle.
    tracker.note({
      taskId: "t1",
      runId: "r1",
      state: "active",
      hasVisibleText: true,
    });
    tracker.note({ taskId: "t1", runId: "r1", state: "idle" });
    clock.advance(TASK_OUTPUT_IDLE_MS * 2);
    expect(emitted.slice(3)).toEqual([
      { taskId: "t1", runId: "r1", state: "active" },
      { taskId: "t1", runId: "r1", state: "idle" },
    ]);
    expect(clock.pendingCount()).toBe(0);
    tracker.dispose();
  });

  it("isolates tasks and runs, ignores non-executor runs, and ignores stale run idle", () => {
    const clock = fakeClock();
    const emitted: TaskOutputEvent[] = [];
    const allowed = new Set<string>(["t1:r1", "t2:r2"]);
    const tracker = new TaskOutputTracker({
      emit: (event) => emitted.push(event),
      isExecutorRun: (taskId, runId) => allowed.has(`${taskId}:${runId}`),
      now: clock.now,
      schedule: clock.schedule,
      unschedule: clock.unschedule,
    });

    // Reviewer or ended run is ignored.
    tracker.note({
      taskId: "t1",
      runId: "review-1",
      state: "active",
      hasVisibleText: true,
    });
    expect(emitted).toEqual([]);

    tracker.note({
      taskId: "t1",
      runId: "r1",
      state: "active",
      hasVisibleText: true,
    });
    tracker.note({
      taskId: "t2",
      runId: "r2",
      state: "active",
      hasVisibleText: true,
    });
    // Stopping t1 leaves t2 active.
    tracker.note({ taskId: "t1", runId: "r1", state: "idle" });
    expect(emitted).toEqual([
      { taskId: "t1", runId: "r1", state: "active" },
      { taskId: "t2", runId: "r2", state: "active" },
      { taskId: "t1", runId: "r1", state: "idle" },
    ]);

    // A new run on t2 supersedes r2; a late idle from r2 must not clear r3.
    allowed.add("t2:r3");
    tracker.note({
      taskId: "t2",
      runId: "r3",
      state: "active",
      hasVisibleText: true,
    });
    tracker.note({ taskId: "t2", runId: "r2", state: "idle" });
    expect(emitted.slice(3)).toEqual([
      { taskId: "t2", runId: "r2", state: "idle" },
      { taskId: "t2", runId: "r3", state: "active" },
    ]);

    tracker.dispose();
    expect(clock.pendingCount()).toBe(0);
  });
});

describe("task output wire events", () => {
  it("streams active/idle for an unopened task, ignores silent/tool/thinking work, isolates tasks, and does not replay on reconnect", async () => {
    const startSpeakA = latch();
    const startToolA = latch();
    const endToolA = latch();
    const resumeSpeakA = latch();
    const finishA = latch();

    const startSpeakB = latch();
    const finishB = latch();

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        if (turn.input.includes("Task Alpha")) {
          // Silent + reasoning + tool call before any visible message must NOT trigger output activity.
          turn.think("Planning internally before speaking.");
          await turn.tool("read_file", '{"path":"README.md"}', () => "ok");
          await waitOrAbort(turn, startSpeakA);
          // Public progress commentary / streaming message arrives -> active.
          turn.say("Inspecting ");
          turn.say("the workspace.");
          await waitOrAbort(turn, startToolA);
          // Tool call starts -> immediately idle even while running.
          await turn.tool(
            "run_cmd",
            '{"cmd":"pnpm test"}',
            async () => await waitOrAbort(turn, endToolA),
          );
          await waitOrAbort(turn, resumeSpeakA);
          // Resumed visible output -> active again.
          turn.say("All checks pass.");
          await waitOrAbort(turn, finishA);
          return;
        }
        // Task Beta stays quiet until released.
        turn.think("Beta thinking quietly.");
        await waitOrAbort(turn, startSpeakB);
        turn.say("Beta streaming response.");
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
      const ada = await world.agent("Ada", "claude");
      const mira = await world.agent("Mira", "claude");
      const { project } = await world.project(folder);
      const chat = await world.conversation(project.id, [ada.id]);

      // Subscribe ONLY to `tasks` — never open or subscribe to the tasks' execution conversations!
      world.client.wire.subscribe("tasks");
      const events: TaskOutputEvent[] = [];
      const off = world.client.wire.onEvent("tasks", (event) => {
        if (event.name === TASK_OUTPUT_EVENT)
          events.push(event.data as TaskOutputEvent);
      });

      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: chat.id,
          tasks: [
            { title: "Task Alpha", assignee: ada.id },
            { title: "Task Beta", assignee: mira.id },
          ],
        },
      );
      const alpha = created.tasks[0]!;
      const beta = created.tasks[1]!;

      const board = () =>
        section<TaskListSections["list"]>(world.client, "tasks", "list") ?? [];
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

      const alphaRunId = taskRow(alpha.id)!.runId!;
      const betaRunId = taskRow(beta.id)!.runId!;

      // Wait briefly while both tasks only think / run tools -> zero output events!
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(events).toEqual([]);

      // Alpha begins streaming message text -> active arrives for Alpha only.
      startSpeakA.open();
      await until(
        () =>
          events.some(
            (e) =>
              e.taskId === alpha.id &&
              e.runId === alphaRunId &&
              e.state === "active",
          ),
        "Alpha active output event",
      );
      expect(events.some((e) => e.taskId === beta.id)).toBe(false);

      // A newly connected client subscribing to `tasks` must NOT receive replayed historical output events.
      const late = connect(`${world.host.url.replace("http://", "ws://")}/ws`);
      await until(() => late.state().status === "open", "late client open");
      const lateEvents: TaskOutputEvent[] = [];
      late.wire.onEvent("tasks", (event) => {
        if (event.name === TASK_OUTPUT_EVENT)
          lateEvents.push(event.data as TaskOutputEvent);
      });
      late.wire.subscribe("tasks");
      await until(
        () =>
          (section<TaskListSections["list"]>(late, "tasks", "list") ?? []).some(
            (row) => row.id === alpha.id,
          ),
        "late client to receive tasks snapshot",
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(lateEvents).toEqual([]);

      // Alpha enters a tool call -> immediately idle while still running.
      startToolA.open();
      await until(
        () =>
          events.some(
            (e) =>
              e.taskId === alpha.id &&
              e.runId === alphaRunId &&
              e.state === "idle",
          ),
        "Alpha immediate idle on tool_call_started",
      );
      expect(taskRow(alpha.id)?.runStatus).toBe("running");

      // Beta starts streaming independently while Alpha is quiet in its tool call.
      startSpeakB.open();
      await until(
        () =>
          events.some(
            (e) =>
              e.taskId === beta.id &&
              e.runId === betaRunId &&
              e.state === "active",
          ),
        "Beta active output event",
      );

      // Alpha finishes tool call and resumes speaking -> active again.
      const beforeResume = events.length;
      endToolA.open();
      resumeSpeakA.open();
      await until(
        () =>
          events
            .slice(beforeResume)
            .some(
              (e) =>
                e.taskId === alpha.id &&
                e.runId === alphaRunId &&
                e.state === "active",
            ),
        "Alpha resumed active event",
      );

      // Both turns end -> idle emitted immediately for each.
      const beforeEnd = events.length;
      finishA.open();
      finishB.open();
      await until(
        () =>
          events
            .slice(beforeEnd)
            .some(
              (e) =>
                e.taskId === alpha.id &&
                e.runId === alphaRunId &&
                e.state === "idle",
            ) &&
          events
            .slice(beforeEnd)
            .some(
              (e) =>
                e.taskId === beta.id &&
                e.runId === betaRunId &&
                e.state === "idle",
            ),
        "both tasks to emit idle on turn end",
      );

      off();
      late.close();
    } finally {
      await world.halt();
    }
  });

  it("settles to idle after silence without explicit end, resumes on next delta, and clears on user steer", async () => {
    const resumeAfterSilence = latch();
    const finishTurn = latch();

    const runtimes = registryOf(
      runtimeOf("claude", async (turn) => {
        turn.say("First streaming update.");
        // Stay silent while still running until the test confirms silence-triggered idle.
        await waitOrAbort(turn, resumeAfterSilence);
        turn.say("Resumed streaming update.");
        await waitOrAbort(turn, finishTurn);
        turn.say("Checked dark mode as requested.");
      }),
    );

    const world = await World.start({
      runtimes,
      isRepository: async () => false,
    });
    try {
      const folder = join(world.dataDir, "plain");
      mkdirSync(folder, { recursive: true });
      const ada = await world.agent("Ada", "claude");
      const { project } = await world.project(folder);
      const chat = await world.conversation(project.id, [ada.id]);

      world.client.wire.subscribe("tasks");
      const events: TaskOutputEvent[] = [];
      const off = world.client.wire.onEvent("tasks", (event) => {
        if (event.name === TASK_OUTPUT_EVENT)
          events.push(event.data as TaskOutputEvent);
      });

      const created = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: chat.id,
          tasks: [{ title: "Silent pause task", assignee: ada.id }],
        },
      );
      const task = created.tasks[0]!;
      const board = () =>
        section<TaskListSections["list"]>(world.client, "tasks", "list") ?? [];
      const row = () => board().find((item) => item.id === task.id);

      await until(
        () =>
          events.some((e) => e.taskId === task.id && e.state === "active") &&
          typeof row()?.runId === "string",
        "initial active event",
      );
      const runId = row()!.runId!;

      // Without an explicit end event, host settles to idle after ~1s of silence while still running.
      await until(
        () =>
          events.some(
            (e) =>
              e.taskId === task.id && e.runId === runId && e.state === "idle",
          ),
        "silence timeout idle event",
      );
      expect(row()?.runStatus).toBe("running");

      // Next text delta resumes active immediately.
      const beforeResume = events.length;
      resumeAfterSilence.open();
      await until(
        () =>
          events
            .slice(beforeResume)
            .some(
              (e) =>
                e.taskId === task.id &&
                e.runId === runId &&
                e.state === "active",
            ),
        "resumed active event after silence",
      );

      // Steering a user message cuts the stream (immediate idle) and does not emit active.
      const executionConversationId = world.host.store.value<string>(
        "SELECT id FROM conversation WHERE task_id = ?",
        task.id,
      );
      expect(typeof executionConversationId).toBe("string");
      const beforeSteer = events.length;
      await world.call("conversations", "send", {
        conversationId: executionConversationId!,
        text: "Please also check dark mode",
        mode: "steer",
      });
      await until(
        () =>
          events
            .slice(beforeSteer)
            .some(
              (e) =>
                e.taskId === task.id && e.runId === runId && e.state === "idle",
            ),
        "immediate idle on user steer",
      );
      expect(
        events
          .slice(beforeSteer)
          .some((e) => e.taskId === task.id && e.state === "active"),
      ).toBe(false);

      finishTurn.open();
      await until(
        () => row()?.runStatus === "completed",
        "task run to complete",
      );
      off();
    } finally {
      await world.halt();
    }
  });
});
