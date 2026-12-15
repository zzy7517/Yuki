import type { InputImage } from "@botiverse/oar";
import type { AgentSnapshot } from "../agents";
import type { Live, RunOutcome, SessionRecord, Sessions } from "../sessions";

/** A turn owns its controls. A late steer or stop must never reach a later turn
 * that happens to reuse the same session. */
export class Running {
  #accepting = true;
  #steering = Promise.resolve();

  constructor(
    private readonly sessions: Pick<Sessions, "steer" | "stop">,
    readonly replyId: string,
    public sessionId: string,
  ) {}

  steer(text: string, images?: readonly InputImage[]): Promise<boolean> {
    const sent = this.#steering.then(() =>
      this.#accepting
        ? this.sessions.steer(this.sessionId, text, images)
        : false,
    );
    this.#steering = sent.then(
      () => {},
      () => {},
    );
    return sent;
  }

  stop(): void {
    if (!this.#accepting) return;
    this.#accepting = false;
    void this.sessions.stop(this.sessionId);
  }

  /** Drain pending steers before the scheduler collects anything that did not land. */
  finish(): Promise<void> {
    this.#accepting = false;
    return this.#steering;
  }
}

export interface Execution {
  session: SessionRecord;
  agent: AgentSnapshot;
  name: string;
  active?: Running | undefined;
}

/** The scheduler supplies the task policy. The engine owns the session, including
 * an SSH turn that was already in progress before this host started. */
export interface TaskExecution extends Execution {
  runId: string;
  conversationId: string;
  reviewing: boolean;
  live: Live;
  inputIds?: string[];
  onInputStarted?: (() => void) | undefined;
  onSession: (sessionId: string, cwd: string) => void;
  resumed?: Promise<RunOutcome> | null | undefined;
}
