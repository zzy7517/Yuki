import {
  type BoardTaskView,
  type TaskOutputEvent,
  isExecutingRunStatus,
  TASK_OUTPUT_EVENT,
} from "@yuki/client-contracts";
import type { WireEvent } from "@yuki/client-transport";

import { type Signal, signal, untracked } from "nsh";

function parseTaskOutputEvent(event: WireEvent): TaskOutputEvent | undefined {
  if (event.name !== TASK_OUTPUT_EVENT) {
    return undefined;
  }
  const data = event.data;
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  const { taskId, runId, state } = data as Record<string, unknown>;
  if (
    typeof taskId !== "string" ||
    typeof runId !== "string" ||
    (state !== "active" && state !== "idle")
  ) {
    return undefined;
  }
  return { taskId, runId, state };
}

/**
 * Per-task live work activity state for the sidebar: executing tasks (`in_progress` with
 * `starting`/`running`) stay active across thinking, tool calls, streaming text, subagents,
 * background execution, and reconnects unless explicitly marked `"idle"` for that run (e.g.,
 * paused on a user question or stopping), with zero polling timers and per-task signal isolation.
 */
export function createTaskOutput() {
  const pausedRuns = new Map<string, Signal<ReadonlySet<string> | undefined>>();

  function slot(taskId: string): Signal<ReadonlySet<string> | undefined> {
    let entry = pausedRuns.get(taskId);
    if (!entry) {
      entry = signal<ReadonlySet<string> | undefined>();
      pausedRuns.set(taskId, entry);
    }
    return entry;
  }

  function receive(event: TaskOutputEvent): void {
    if (event.state === "idle") {
      const target = slot(event.taskId);
      const current = untracked(target);
      if (current?.has(event.runId) === true) {
        return;
      }
      const next = new Set(current);
      next.add(event.runId);
      target.set(next);
      return;
    }
    const entry = pausedRuns.get(event.taskId);
    const current = entry ? untracked(entry) : undefined;
    if (!entry || current?.has(event.runId) !== true) {
      return;
    }
    const next = new Set(current);
    next.delete(event.runId);
    entry.set(next.size === 0 ? undefined : next);
  }

  function receiveWireEvent(event: WireEvent): void {
    const parsed = parseTaskOutputEvent(event);
    if (parsed) {
      receive(parsed);
    }
  }

  function reset(): void {
    for (const entry of pausedRuns.values()) {
      if (untracked(entry) !== undefined) {
        entry.set(undefined);
      }
    }
  }

  function dispose(): void {
    pausedRuns.clear();
  }

  function streaming(
    task: Pick<BoardTaskView, "id" | "status" | "runStatus" | "runId">,
  ): boolean {
    if (
      task.status !== "in_progress" ||
      !isExecutingRunStatus(task.runStatus)
    ) {
      return false;
    }
    const paused = slot(task.id)();
    if (paused === undefined || paused.size === 0) {
      return true;
    }
    // Older hosts omit `runId` on BoardTaskView; when present, match only the paused run.
    return task.runId != null && !paused.has(task.runId);
  }

  return { receive, receiveWireEvent, reset, dispose, streaming };
}
