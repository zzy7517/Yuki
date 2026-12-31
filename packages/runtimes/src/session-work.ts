import type { RawEvent, SessionEvent } from "./contracts";

export const SESSION_WORK_ACTIVITY_WINDOW_MS = 60_000;
export const SESSION_WORK_MAX_DESCRIPTION_CHARS = 4096;

export type SessionWorkTaskEvent = Extract<
  SessionEvent,
  { kind: "task_started" | "task_updated" }
>;

export interface SessionWorkStatusSnapshot {
  readonly kind: string;
  readonly pendingPrompt?: unknown;
  readonly activity?: { readonly lastEventAt: number } | undefined;
}

/** Antigravity and Mistral Vibe ACP never forward child completion events (`noTerminalEvent`). */
export function tracksSessionWorkRuntime(runtime: string): boolean {
  return runtime !== "antigravity" && runtime !== "vibe";
}

/** Pure busy predicate given active task state, a session status snapshot, and caller clock. */
export function isSessionStatusBusy(
  hasTasks: boolean,
  status: SessionWorkStatusSnapshot,
  now: number,
): boolean {
  if (hasTasks) {
    return true;
  }
  return (
    status.kind === "running" ||
    status.pendingPrompt !== undefined ||
    (status.activity !== undefined &&
      now - status.activity.lastEventAt < SESSION_WORK_ACTIVITY_WINDOW_MS)
  );
}

/** A parent turn ending does not end the runtime's own tasks. Keep
 * task metadata, independent of the transcript window or UI preview cap. */
export class SessionWork {
  readonly #active = new Map<string, SessionWorkTaskEvent>();
  // Codex reopens a completed task from the child thread, then reports
  // completion on the parent. Keep the explicit link across those cycles.
  readonly #threads = new Map<
    string,
    Extract<SessionEvent, { kind: "task_started" }>
  >();
  readonly #ambient = new Set<string>();

  constructor(private readonly runtime: string) {}

  seeRecord(record: RawEvent): void {
    if (record.kind !== "frame") {
      return;
    }
    const { sessionId, agentPath, seq, receivedAt } = record;
    for (const event of record.body.events) {
      if (
        event.kind === "task_started" ||
        event.kind === "task_updated" ||
        event.kind === "task_ended"
      ) {
        this.see({ ...event, sessionId, agentPath, seq, receivedAt });
      }
    }
  }

  /** Only seed work whose original record has fallen out of the replay. */
  before(firstSeq: number): SessionWorkTaskEvent[] {
    return [...this.#active.values()].filter((event) => event.seq < firstSeq);
  }

  see<T extends SessionEvent>(event: T): T {
    // Holding Antigravity/Vibe spawns in `#active` would pin `hasTasks` / `busy()` forever,
    // leaking idle CLI processes and blocking draining SessionBroker generations.
    if (!tracksSessionWorkRuntime(this.runtime)) {
      return event;
    }
    if (
      event.kind !== "task_started" &&
      event.kind !== "task_updated" &&
      event.kind !== "task_ended"
    ) {
      return event;
    }
    let current: Extract<
      SessionEvent,
      { kind: "task_started" | "task_updated" | "task_ended" }
    > = event;
    let output: T = event;
    const parent =
      (current.kind === "task_updated" || current.kind === "task_ended") &&
      current.agentPath.length === 0
        ? this.#threads.get(current.sessionId)
        : undefined;
    const start = parent?.taskId === current.taskId ? parent : undefined;
    if (start !== undefined) {
      current = {
        ...current,
        sessionId: start.sessionId,
        agentPath: start.agentPath,
      };
      output = {
        ...event,
        sessionId: start.sessionId,
        agentPath: start.agentPath,
      };
    }
    // A Codex task id is the child thread id even if its original start
    // predates a native resume. Other runtimes can reuse ids on different paths.
    const key =
      this.runtime === "codex"
        ? current.taskId
        : JSON.stringify([
            current.sessionId,
            ...current.agentPath,
            current.taskId,
          ]);
    if (current.kind === "task_started") {
      if (current.ambient === true) {
        this.#active.delete(key);
        this.#ambient.add(key);
      } else {
        this.#ambient.delete(key);
        const kept =
          current.description !== undefined && current.description !== ""
            ? {
                ...current,
                description: current.description.slice(
                  0,
                  SESSION_WORK_MAX_DESCRIPTION_CHARS,
                ),
              }
            : current;
        this.#active.set(key, kept);
        if (kept.childSessionId !== undefined && kept.childSessionId !== "") {
          this.#threads.set(kept.childSessionId, kept);
        }
      }
    } else if (
      current.kind === "task_ended" ||
      current.status === "stopped" ||
      current.status === "completed" ||
      current.status === "failed"
    ) {
      this.#active.delete(key);
      this.#ambient.delete(key);
    } else if (
      !this.#ambient.has(key) &&
      (current.status !== undefined || current.background === true) &&
      !this.#active.has(key)
    ) {
      this.#active.set(key, start ?? current);
    }
    return output;
  }

  get hasTasks(): boolean {
    return this.#active.size > 0;
  }

  busy(
    session: {
      readonly status: () => { readonly value: SessionWorkStatusSnapshot };
    },
    now = Date.now(),
  ): boolean {
    if (this.hasTasks) {
      return true;
    }
    try {
      const { value } = session.status();
      return isSessionStatusBusy(false, value, now);
    } catch {
      // A failed read is not permission to terminate a process.
      return true;
    }
  }
}
