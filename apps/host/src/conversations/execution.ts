import type { AttachmentOwner } from "../attachments";
import type { MessageRecord } from "./store";
import type { InputImage } from "@botiverse/oar";
import type { AgentSnapshot } from "../agents";
import type { Live, RunOutcome, SessionRecord, Sessions } from "../sessions";

/** Optional scheduling for a conversation whose replies must wait for
 * admission. Ordinary chats reserve their own replies immediately. */
export interface ConversationSchedule {
  readonly owner: AttachmentOwner;
  mentions(requested: readonly string[]): string[];
  record(write: () => MessageRecord): MessageRecord;
  pump(): void;
  stop(reply: MessageRecord): void;
  /** Stop open queued/starting runs that have not opened a reply row yet, returning any terminal rows written. */
  stopPending?(): MessageRecord[] | Promise<MessageRecord[]>;
  /** Whether an executor run is currently open for this scheduled conversation. */
  busy?(): boolean;
  /** Whether a newer run already exists after this failed reply. */
  retried?(failed: MessageRecord): boolean;
  retry(failed: MessageRecord, source: MessageRecord): void;
  reported(reply: MessageRecord): boolean;
  recovers(reply: MessageRecord): boolean;
}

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
    if (!this.#accepting) return Promise.resolve(false);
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
  /** Preopened sessions can be reattached to an existing remote turn. */
  live?: Live;
  resumed?: Promise<RunOutcome> | null | undefined;
  onStart?: (session: SessionRecord) => void;
}
