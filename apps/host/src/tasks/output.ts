import {
  TASK_OUTPUT_IDLE_MS,
  TASK_OUTPUT_REFRESH_MS,
  type TaskOutputEvent,
} from "@yuki/client-contracts";

/**
 * Signal forwarded from a live session turn whenever the root agent emits a text delta or
 * explicitly stops streaming (tool call, reasoning, question, steer, turn end, detach).
 */
export type SessionTaskOutputSignal =
  | {
      taskId: string;
      runId: string;
      state: "active";
      /** False for whitespace-only deltas: they keep an active stream alive but never start one. */
      hasVisibleText: boolean;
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
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  unschedule?: (timer: ReturnType<typeof setTimeout>) => void;
  refreshMs?: number;
  idleMs?: number;
}

interface ActiveOutput {
  runId: string;
  lastSentAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Tracks which tasks currently have their executor actively streaming message content and emits
 * throttled `"active"` / immediate `"idle"` events without subscribing clients to transcripts.
 */
export class TaskOutputTracker {
  readonly #deps: TaskOutputTrackerDeps;
  readonly #now: () => number;
  readonly #schedule: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  readonly #unschedule: (timer: ReturnType<typeof setTimeout>) => void;
  readonly #refreshMs: number;
  readonly #idleMs: number;
  readonly #active = new Map<string, ActiveOutput>();

  constructor(deps: TaskOutputTrackerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#schedule =
      deps.schedule ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        timer.unref();
        return timer;
      });
    this.#unschedule = deps.unschedule ?? ((timer) => clearTimeout(timer));
    this.#refreshMs = deps.refreshMs ?? TASK_OUTPUT_REFRESH_MS;
    this.#idleMs = deps.idleMs ?? TASK_OUTPUT_IDLE_MS;
  }

  /** Process one live output signal from a session turn. */
  note(signal: SessionTaskOutputSignal): void {
    const existing = this.#active.get(signal.taskId);
    if (signal.state === "idle") {
      if (existing === undefined || existing.runId !== signal.runId) return;
      this.#unschedule(existing.timer);
      this.#active.delete(signal.taskId);
      this.#deps.emit({
        taskId: signal.taskId,
        runId: signal.runId,
        state: "idle",
      });
      return;
    }

    if (!this.#deps.isExecutorRun(signal.taskId, signal.runId)) {
      if (existing !== undefined && existing.runId === signal.runId) {
        this.#unschedule(existing.timer);
        this.#active.delete(signal.taskId);
        this.#deps.emit({
          taskId: signal.taskId,
          runId: signal.runId,
          state: "idle",
        });
      }
      return;
    }

    const sameRun = existing !== undefined && existing.runId === signal.runId;
    if (!sameRun && !signal.hasVisibleText) return;

    if (existing !== undefined) {
      this.#unschedule(existing.timer);
      if (existing.runId !== signal.runId) {
        this.#deps.emit({
          taskId: signal.taskId,
          runId: existing.runId,
          state: "idle",
        });
      }
    }

    const now = this.#now();
    const shouldEmit = !sameRun || now - existing.lastSentAt >= this.#refreshMs;
    const lastSentAt = shouldEmit ? now : existing.lastSentAt;
    const timer = this.#schedule(() => {
      const current = this.#active.get(signal.taskId);
      if (current === undefined || current.runId !== signal.runId) return;
      this.#active.delete(signal.taskId);
      this.#deps.emit({
        taskId: signal.taskId,
        runId: signal.runId,
        state: "idle",
      });
    }, this.#idleMs);

    this.#active.set(signal.taskId, {
      runId: signal.runId,
      lastSentAt,
      timer,
    });
    if (shouldEmit) {
      this.#deps.emit({
        taskId: signal.taskId,
        runId: signal.runId,
        state: "active",
      });
    }
  }

  /** Clear active state for a task when it leaves `in_progress`, stops executing, or is removed. */
  clearTask(taskId: string): void {
    const existing = this.#active.get(taskId);
    if (existing === undefined) return;
    this.#unschedule(existing.timer);
    this.#active.delete(taskId);
    this.#deps.emit({ taskId, runId: existing.runId, state: "idle" });
  }

  /** Cancel all pending silence timers (host shutdown or test cleanup). */
  dispose(): void {
    for (const entry of this.#active.values()) this.#unschedule(entry.timer);
    this.#active.clear();
  }
}
