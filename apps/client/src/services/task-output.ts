import type { BoardTaskView, TaskOutputEvent } from "@yuki/client-contracts";
import type { WireEvent } from "@yuki/client-contracts/wire";
import {
  isExecutingRunStatus,
  TASK_OUTPUT_CLIENT_IDLE_MS,
  TASK_OUTPUT_EVENT,
} from "@yuki/client-contracts";
import type { Signal } from "nsh";
import { signal, untracked } from "nsh";

function parseTaskOutputEvent(event: WireEvent): TaskOutputEvent | undefined {
  if (event.name !== TASK_OUTPUT_EVENT) return undefined;
  const data = event.data;
  if (typeof data !== "object" || data === null) return undefined;
  const { taskId, runId, state } = data as Record<string, unknown>;
  if (
    typeof taskId !== "string" ||
    typeof runId !== "string" ||
    (state !== "active" && state !== "idle")
  )
    return undefined;
  return { taskId, runId, state };
}

/**
 * Per-task live output state for the sidebar: tracks which tasks currently have their active
 * executor streaming message text, isolated per task and per run, with zero polling timers and
 * automatic silence fallback.
 */
export function createTaskOutput(idleMs = TASK_OUTPUT_CLIENT_IDLE_MS) {
  const active = new Map<string, Signal<string | undefined>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  function slot(taskId: string): Signal<string | undefined> {
    let entry = active.get(taskId);
    if (!entry) {
      entry = signal<string | undefined>(undefined);
      active.set(taskId, entry);
    }
    return entry;
  }

  function clearTimer(taskId: string) {
    const timer = timers.get(taskId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(taskId);
    }
  }

  function receive(event: TaskOutputEvent) {
    if (event.state === "idle") {
      const entry = active.get(event.taskId);
      if (!entry || untracked(entry) !== event.runId) return;
      clearTimer(event.taskId);
      entry.set(undefined);
      return;
    }
    clearTimer(event.taskId);
    const target = slot(event.taskId);
    if (untracked(target) !== event.runId) target.set(event.runId);
    timers.set(
      event.taskId,
      setTimeout(() => {
        timers.delete(event.taskId);
        const entry = active.get(event.taskId);
        if (entry && untracked(entry) === event.runId) entry.set(undefined);
      }, idleMs),
    );
  }

  function receiveWireEvent(event: WireEvent) {
    const parsed = parseTaskOutputEvent(event);
    if (parsed) receive(parsed);
  }

  function reset() {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const entry of active.values()) {
      if (untracked(entry) !== undefined) entry.set(undefined);
    }
  }

  function dispose() {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    active.clear();
  }

  function streaming(
    task: Pick<BoardTaskView, "id" | "status" | "runStatus" | "runId">,
  ): boolean {
    if (task.status !== "in_progress" || !isExecutingRunStatus(task.runStatus))
      return false;
    const runId = slot(task.id)();
    if (runId === undefined) return false;
    // Older hosts omit `runId` on BoardTaskView; when present, require an exact run match.
    return task.runId == null || task.runId === runId;
  }

  return { receive, receiveWireEvent, reset, dispose, streaming };
}
