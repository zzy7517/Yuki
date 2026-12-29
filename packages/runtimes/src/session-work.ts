import type { Event, RawEvent, Session, TaskStatus } from "@botiverse/oar";

export const SESSION_WORK_ACTIVITY_WINDOW_MS = 60_000;
export const SESSION_WORK_MAX_DESCRIPTION_CHARS = 4096;

export type SessionWorkTaskEvent = Extract<
  Event,
  { kind: "task_started" | "task_updated" }
>;

export type SessionWorkTransitionAction =
  | "ignore"
  | "mark_ambient"
  | "start_active"
  | "clear"
  | "reopen_active";

export interface SessionWorkTransitionInput {
  readonly tracksWork: boolean;
  readonly kind: "task_started" | "task_updated" | "task_ended" | "other";
  readonly ambient: boolean;
  readonly status: TaskStatus | undefined;
  readonly background: boolean;
  readonly isActive: boolean;
  readonly isAmbient: boolean;
}

export interface SessionWorkStatusSnapshot {
  readonly kind: string;
  readonly pendingPrompt?: unknown;
  readonly activity?: { readonly lastEventAt: number } | undefined;
}

/** Antigravity and Mistral Vibe ACP never forward child completion events (`noTerminalEvent`). */
export function tracksSessionWorkRuntime(runtime: string): boolean {
  return runtime !== "antigravity" && runtime !== "vibe";
}

/** Pure transition decision for runtime task tracking (independent of transcript folding). */
export function decideSessionWorkTransition(
  input: SessionWorkTransitionInput,
): SessionWorkTransitionAction {
  if (!input.tracksWork || input.kind === "other") {
    return "ignore";
  }
  if (input.kind === "task_started") {
    return input.ambient ? "mark_ambient" : "start_active";
  }
  if (
    input.kind === "task_ended" ||
    input.status === "stopped" ||
    input.status === "completed" ||
    input.status === "failed"
  ) {
    return "clear";
  }
  if (
    !input.isAmbient &&
    (input.status !== undefined || input.background) &&
    !input.isActive
  ) {
    return "reopen_active";
  }
  return "ignore";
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
    Extract<Event, { kind: "task_started" }>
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

  see(event: Event): Event {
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
    const parent =
      (event.kind === "task_updated" || event.kind === "task_ended") &&
      event.agentPath.length === 0
        ? this.#threads.get(event.sessionId)
        : undefined;
    const start = parent?.taskId === event.taskId ? parent : undefined;
    if (start !== undefined) {
      event = {
        ...event,
        sessionId: start.sessionId,
        agentPath: start.agentPath,
      };
    }
    // A Codex task id is the child thread id even if its original start
    // predates a native resume. Other runtimes can reuse ids on different paths.
    const key =
      this.runtime === "codex"
        ? event.taskId
        : JSON.stringify([event.sessionId, ...event.agentPath, event.taskId]);
    const action = decideSessionWorkTransition({
      tracksWork: true,
      kind: event.kind,
      ambient: event.kind === "task_started" && event.ambient === true,
      status: event.kind === "task_started" ? undefined : event.status,
      background: event.kind === "task_updated" && event.background === true,
      isActive: this.#active.has(key),
      isAmbient: this.#ambient.has(key),
    });
    switch (action) {
      case "mark_ambient": {
        this.#active.delete(key);
        this.#ambient.add(key);
        break;
      }
      case "start_active": {
        if (event.kind === "task_started") {
          this.#ambient.delete(key);
          const kept =
            event.description !== undefined && event.description !== ""
              ? {
                  ...event,
                  description: event.description.slice(
                    0,
                    SESSION_WORK_MAX_DESCRIPTION_CHARS,
                  ),
                }
              : event;
          this.#active.set(key, kept);
          if (kept.childSessionId !== undefined && kept.childSessionId !== "") {
            this.#threads.set(kept.childSessionId, kept);
          }
        }
        break;
      }
      case "clear": {
        this.#active.delete(key);
        this.#ambient.delete(key);
        break;
      }
      case "reopen_active": {
        if (event.kind === "task_updated") {
          this.#active.set(key, start ?? event);
        }
        break;
      }
      case "ignore": {
        break;
      }
    }
    return event;
  }

  get hasTasks(): boolean {
    return this.#active.size > 0;
  }

  busy(session: Pick<Session, "status">, now = Date.now()): boolean {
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
