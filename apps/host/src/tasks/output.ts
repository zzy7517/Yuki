import {
  TASK_OUTPUT_REFRESH_MS,
  type TaskOutputEvent,
} from "@yuki/client-contracts";

/**
 * Signal forwarded from a live session turn whenever the task executor is actively working
 * (turn start, thinking, tool calls, streaming text, subagents, SSH rejoin) or explicitly pauses
 * / ends (user question, abort, detach, turn end, exit).
 */
export type SessionTaskOutputSignal =
  | {
      taskId: string;
      runId: string;
      state: "active";
    }
  | {
      taskId: string;
      runId: string;
      state: "idle";
    };

export interface TaskOutputTrackerDeps {
  /** Emit a lightweight wire event on the `tasks` target (`retain = false`). */
  emit: (event: TaskOutputEvent) => void;
  /** True only while `runId` is the current executing executor run of an `in_progress` task. */
  isExecutorRun: (taskId: string, runId: string) => boolean;
  now?: () => number;
  refreshMs?: number;
}

interface RunActivity {
  runId: string;
  state: "active" | "idle";
  lastSentAt: number;
}

/**
 * Tracks live work activity per executing task without subscribing clients to transcripts.
 * Keeps a run `"active"` across thinking, tool calls, inference pauses, and streaming output
 * until an explicit `"idle"` signal arrives or the run/task leaves active execution.
 */
export class TaskOutputTracker {
  readonly #deps: TaskOutputTrackerDeps;
  readonly #now: () => number;
  readonly #refreshMs: number;
  readonly #runs = new Map<string, RunActivity>();

  constructor(deps: TaskOutputTrackerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? ((): number => Date.now());
    this.#refreshMs = deps.refreshMs ?? TASK_OUTPUT_REFRESH_MS;
  }

  /** Process one live activity signal from a session turn. */
  note(signal: SessionTaskOutputSignal): void {
    const existing = this.#runs.get(signal.taskId);
    if (signal.state === "idle") {
      if (existing !== undefined && existing.runId !== signal.runId) {
        return;
      }
      if (
        existing !== undefined &&
        existing.runId === signal.runId &&
        existing.state === "idle"
      ) {
        return;
      }
      const executing = this.#deps.isExecutorRun(signal.taskId, signal.runId);
      if (existing === undefined && !executing) {
        return;
      }
      if (executing) {
        this.#runs.set(signal.taskId, {
          runId: signal.runId,
          state: "idle",
          lastSentAt: this.#now(),
        });
      } else {
        this.#runs.delete(signal.taskId);
      }
      this.#deps.emit({
        taskId: signal.taskId,
        runId: signal.runId,
        state: "idle",
      });
      return;
    }

    if (!this.#deps.isExecutorRun(signal.taskId, signal.runId)) {
      if (
        existing !== undefined &&
        existing.runId === signal.runId &&
        existing.state === "active"
      ) {
        this.#runs.delete(signal.taskId);
        this.#deps.emit({
          taskId: signal.taskId,
          runId: signal.runId,
          state: "idle",
        });
      }
      return;
    }

    if (
      existing !== undefined &&
      existing.runId !== signal.runId &&
      existing.state === "active"
    ) {
      this.#deps.emit({
        taskId: signal.taskId,
        runId: existing.runId,
        state: "idle",
      });
    }

    const sameActive =
      existing !== undefined &&
      existing.runId === signal.runId &&
      existing.state === "active";
    const now = this.#now();
    const shouldEmit =
      !sameActive || now - existing.lastSentAt >= this.#refreshMs;
    const lastSentAt = shouldEmit ? now : existing.lastSentAt;

    this.#runs.set(signal.taskId, {
      runId: signal.runId,
      state: "active",
      lastSentAt,
    });
    if (shouldEmit) {
      this.#deps.emit({
        taskId: signal.taskId,
        runId: signal.runId,
        state: "active",
      });
    }
  }

  /** Clear tracked state for a task when it leaves `in_progress`, stops executing, or is removed. */
  clearTask(taskId: string): void {
    const existing = this.#runs.get(taskId);
    if (existing === undefined) {
      return;
    }
    this.#runs.delete(taskId);
    if (existing.state === "active") {
      this.#deps.emit({ taskId, runId: existing.runId, state: "idle" });
    }
  }

  /** Clear all tracked state (host shutdown or test cleanup). */
  dispose(): void {
    this.#runs.clear();
  }
}
