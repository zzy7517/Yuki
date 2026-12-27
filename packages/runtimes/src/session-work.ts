import type { Event, RawEvent, Session } from "@botiverse/oar";

/** A parent turn ending does not end the runtime's own tasks. Keep
 * task metadata, independent of the transcript window or UI preview cap. */
export class SessionWork {
  readonly #active = new Map<
    string,
    Extract<Event, { kind: "task_started" | "task_updated" }>
  >();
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
  before(firstSeq: number) {
    return [...this.#active.values()].filter((event) => event.seq < firstSeq);
  }

  see(event: Event): Event {
    // Antigravity and Mistral Vibe ACP never forward child completion events (`noTerminalEvent`).
    // Holding their spawns in `#active` would pin `hasTasks` / `busy()` forever,
    // leaking idle CLI processes and blocking draining SessionBroker generations.
    if (this.runtime === "antigravity" || this.runtime === "vibe") {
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
      !event.agentPath.length
        ? this.#threads.get(event.sessionId)
        : undefined;
    const start = parent?.taskId === event.taskId ? parent : undefined;
    if (start) {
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
    if (event.kind === "task_started") {
      if (event.ambient === true) {
        this.#active.delete(key);
        this.#ambient.add(key);
      } else {
        this.#ambient.delete(key);
        const kept =
          event.description !== undefined && event.description !== ""
            ? { ...event, description: event.description.slice(0, 4096) }
            : event;
        this.#active.set(key, kept);
        if (kept.childSessionId !== undefined && kept.childSessionId !== "") {
          this.#threads.set(kept.childSessionId, kept);
        }
      }
    } else if (
      event.kind === "task_ended" ||
      event.status === "stopped" ||
      event.status === "completed" ||
      event.status === "failed"
    ) {
      this.#active.delete(key);
      this.#ambient.delete(key);
    } else if (
      !this.#ambient.has(key) &&
      (event.status !== undefined || event.background === true)
    ) {
      if (!this.#active.has(key)) {
        this.#active.set(key, start ?? event);
      }
    }
    return event;
  }

  get hasTasks(): boolean {
    return this.#active.size > 0;
  }

  busy(session: Pick<Session, "status">): boolean {
    if (this.#active.size) {
      return true;
    }
    try {
      const { value } = session.status();
      return (
        value.kind === "running" ||
        value.pendingPrompt !== undefined ||
        (value.activity !== undefined &&
          Date.now() - value.activity.lastEventAt < 60_000)
      );
    } catch {
      // A failed read is not permission to terminate a process.
      return true;
    }
  }
}
