import type { Event, RawEvent, Session } from "@botiverse/oar";

/** A parent turn ending does not end the runtime's own tasks. Keep only
 * outstanding task metadata, independent of the transcript window or UI preview cap. */
export class SessionWork {
  readonly #active = new Map<
    string,
    Extract<Event, { kind: "task_started" | "task_updated" }>
  >();
  readonly #ambient = new Set<string>();

  seeRecord(record: RawEvent): void {
    if (record.kind !== "frame") return;
    const { sessionId, agentPath, seq, receivedAt } = record;
    for (const event of record.body.events) {
      if (
        event.kind === "task_started" ||
        event.kind === "task_updated" ||
        event.kind === "task_ended"
      )
        this.see({ ...event, sessionId, agentPath, seq, receivedAt });
    }
  }

  /** Only seed work whose original record has fallen out of the replay. */
  before(firstSeq: number) {
    return [...this.#active.values()].filter((event) => event.seq < firstSeq);
  }

  see(event: Event): void {
    if (
      event.kind !== "task_started" &&
      event.kind !== "task_updated" &&
      event.kind !== "task_ended"
    )
      return;
    const key = JSON.stringify([
      event.sessionId,
      ...event.agentPath,
      event.taskId,
    ]);
    if (event.kind === "task_started") {
      if (event.ambient) {
        this.#active.delete(key);
        this.#ambient.add(key);
      } else {
        this.#ambient.delete(key);
        this.#active.set(
          key,
          event.description
            ? { ...event, description: event.description.slice(0, 4096) }
            : event,
        );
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
      if (!this.#active.has(key)) this.#active.set(key, event);
    }
  }

  get hasTasks(): boolean {
    return this.#active.size > 0;
  }

  busy(session: Pick<Session, "status">): boolean {
    if (this.#active.size) return true;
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
