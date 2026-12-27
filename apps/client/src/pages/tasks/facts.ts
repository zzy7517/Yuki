import {
  executorOf,
  isExecutingRunStatus,
  type BoardTaskView,
} from "@yuki/client-contracts";

import { uiText } from "../../i18n";
import type { createHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import { statusName } from "../../services/task-facts";
import { shortMonthDay } from "../../services/time-format";
import { runStateText } from "../../services/task-run-state";

export function executorName(
  id: string | null,
  agent: (id: string) => { name: string } | undefined,
): string {
  if (id === null || id === "") {
    return uiText("unassigned");
  }
  return (
    agent(id)?.name ??
    (id.startsWith("runtime:")
      ? runtimeName(id.slice("runtime:".length))
      : uiText("taskDeletedAgent"))
  );
}

/** When a task last moved, said in full: "6 minutes ago", or the day (11-17) once a day has passed or it is over. */
export function taskTime(task: BoardTaskView): string {
  const minutes = Math.floor(Math.abs(Date.now() - task.updatedAt) / 60_000);
  if (
    task.status === "done" ||
    task.status === "cancelled" ||
    minutes >= 1440
  ) {
    return taskDay(task.updatedAt);
  }
  if (minutes < 1) {
    return uiText("taskJustNow");
  }
  if (minutes < 60) {
    return uiText(minutes === 1 ? "taskMinuteAgo" : "taskMinutesAgo", {
      count: minutes,
    });
  }
  const hours = Math.floor(minutes / 60);
  return uiText(hours === 1 ? "taskHourAgo" : "taskHoursAgo", {
    count: hours,
  });
}

export function taskDay(at: number): string {
  return shortMonthDay(at);
}

/**
 * "Running 1 min": since its executor's run started. A mentioned agent answering is not the task
 * running, so its run does not restart the clock. A host older than `runStartedAt` only says when
 * the task last moved, which a run's start does (and a comment during the run, too).
 */
function runningFor(task: BoardTaskView): string {
  const since = task.runStartedAt ?? task.updatedAt;
  const minutes = Math.max(
    1,
    Math.floor(Math.abs(Date.now() - since) / 60_000),
  );
  return uiText("taskRunningFor", {
    time:
      minutes < 60
        ? uiText("taskMinutes", { count: minutes })
        : uiText("taskHours", { count: Math.floor(minutes / 60) }),
  });
}

/** What a card's line of a run asks of the host: the executor's machine, and how it is named. */
type RunLineHost = Pick<ReturnType<typeof createHost>, "agent" | "names">;

/** Older hosts omitted runStatus. Explicit null means the task has never run. */
export function runUnderWay(task: BoardTaskView): boolean {
  return task.runStatus === undefined || isExecutingRunStatus(task.runStatus);
}

/**
 * What a card says of a task in progress: "Running 1 min" while its run is under way, "Queued"
 * while it waits (for its machine, by name, when that is why), and the name of how its run ended
 * once it did. A task stays in progress when its run is stopped or fails; its card went on saying
 * it ran, for an hour and more.
 *
 * The line has no mark of its own: where nothing else on the row says a run is under way, the
 * caller draws a dot before it (`runUnderWay`). The line once began with a square written as a
 * character, whose size follows the font that has it, and that is not the same on every machine.
 */
export function runLine(task: BoardTaskView, host: RunLineHost): string {
  const status = task.runStatus;
  if (status === null) {
    return uiText("taskInProgress");
  }
  if (runUnderWay(task)) {
    return runningFor(task);
  }
  // Why it waits is the board row's to say (`queueReason`), which an older host does not send.
  if (status === "queued" && task.queueReason === "machine_offline") {
    const executor = executorOf(task);
    const machineId =
      executor !== null && executor !== ""
        ? host.agent(executor)?.machineId
        : undefined;
    const machine =
      machineId !== undefined && machineId !== null && machineId !== ""
        ? host.names.machine?.(machineId)
        : undefined;
    if (machine !== undefined && machine !== "") {
      return uiText("taskQueuedForMachine", { machine });
    }
  }
  return runStateText(status, "log");
}

/**
 * An index built once per task list and kept while that list is the one in use: the host sends a
 * new array whenever the board changes, so the same array always means the same tasks.
 */
function perList<T>(build: (tasks: BoardTaskView[]) => T) {
  const built = new WeakMap<BoardTaskView[], T>();
  return (tasks: BoardTaskView[]): T => {
    let index = built.get(tasks);
    if (index === undefined) {
      index = build(tasks);
      built.set(tasks, index);
    }
    return index;
  };
}

const waitingOn = perList((tasks) => {
  const dependents = new Map<string, BoardTaskView[]>();
  for (const other of tasks) {
    if (other.status === "done" || other.status === "cancelled") {
      continue;
    }
    for (const id of new Set(other.dependsOn?.map((edge) => edge.taskId))) {
      const list = dependents.get(id);
      if (list) {
        list.push(other);
      } else {
        dependents.set(id, [other]);
      }
    }
  }
  return dependents;
});

/** The tasks that wait for this one and are not over. */
export function dependentsOf(
  task: BoardTaskView,
  tasks: BoardTaskView[],
): BoardTaskView[] {
  return waitingOn(tasks).get(task.id) ?? [];
}

export function isWaiting(task: BoardTaskView): boolean {
  return (
    task.status === "todo" &&
    task.waitingOn?.length !== undefined &&
    Boolean(task.waitingOn?.length)
  );
}

/**
 * Each task's step among its siblings: one after the furthest task it waits for. The plan draws
 * one column per step; a cycle is cut where it closes.
 */
export function planLevels(
  tasks: { id: string; dependsOn?: { taskId: string }[] }[],
): { levels: Map<string, number>; parents: Map<string, string> } {
  const ids = new Set(tasks.map((task) => task.id));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const levels = new Map<string, number>();
  const parents = new Map<string, string>();
  const inStack = new Set<string>();
  function level(id: string): number {
    const known = levels.get(id);
    if (known !== undefined) {
      return known;
    }
    if (inStack.has(id)) {
      return 0;
    }
    inStack.add(id);
    let next = 0;
    for (const edge of byId.get(id)?.dependsOn ?? []) {
      if (!ids.has(edge.taskId)) {
        continue;
      }
      const depth = level(edge.taskId) + 1;
      if (depth > next) {
        next = depth;
        parents.set(id, edge.taskId);
      }
    }
    inStack.delete(id);
    levels.set(id, next);
    return next;
  }
  for (const task of tasks) {
    level(task.id);
  }
  return { levels, parents };
}

const stepsByParent = perList((tasks) => {
  const siblings = new Map<string, BoardTaskView[]>();
  for (const task of tasks) {
    if (
      task.parentId === undefined ||
      task.parentId === null ||
      task.parentId === ""
    ) {
      continue;
    }
    const group = siblings.get(task.parentId);
    if (group) {
      group.push(task);
    } else {
      siblings.set(task.parentId, [task]);
    }
  }
  const steps = new Map<string, number>();
  for (const group of siblings.values()) {
    for (const [id, level] of planLevels(group).levels)
      steps.set(id, level + 1);
  }
  return steps;
});

/** A subtask's step among its siblings, from 1; undefined for a task without a parent. */
export function stepOf(
  task: BoardTaskView,
  tasks: BoardTaskView[],
): number | undefined {
  if (
    task.parentId === undefined ||
    task.parentId === null ||
    task.parentId === ""
  ) {
    return undefined;
  }
  return stepsByParent(tasks).get(task.id) ?? 1;
}

/** The status alone is not evidence that a run is still active. */
export function runTone(task: BoardTaskView): "red" | "blue" | "muted" {
  if (task.runStatus === "failed") {
    return "red";
  }
  return runUnderWay(task) ? "blue" : "muted";
}

/** What a list row or a plan card says of a task after its number. */
export function taskHint(
  task: BoardTaskView,
  tasks: BoardTaskView[],
): string | undefined {
  const cancelled = task.waitingOn?.find((edge) => edge.state === "cancelled");
  if (task.status === "blocked" && cancelled) {
    return uiText("prerequisiteCancelled", { title: cancelled.title });
  }
  const wait = task.waitingOn?.[0];
  if (isWaiting(task) && wait) {
    return uiText("waitsForTask", { title: wait.title });
  }
  if (task.status === "in_review") {
    const released = dependentsOf(task, tasks).filter((other) =>
      (other.dependsOn ?? []).some(
        (edge) => edge.taskId === task.id && edge.state === "resolved",
      ),
    ).length;
    const label = statusName(task.status);
    return released > 0
      ? `${label} · ${uiText("taskLetGo", { count: released })}`
      : label;
  }
  if (task.status === "cancelled") {
    return uiText("taskDropped");
  }
  return undefined;
}
