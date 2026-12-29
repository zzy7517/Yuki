import type {
  SteerAttempt,
  Live,
  RunOutcome,
  SessionRecord,
  Sessions,
} from "../sessions";
import type { AttachmentOwner } from "../attachments";
import type { MessageRecord } from "./store";
import type { InputImage } from "@yuki/runtimes";
import type { AgentSnapshot } from "../agents";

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
  /** Whether this turn can accept a steer or replay its input after failure. */
  acceptsInput(reply: MessageRecord): boolean;
  recovers(reply: MessageRecord): boolean;
}

export type TurnStop = "interrupt" | "closing" | "failed";

/** Host shutdown preserves undelivered input for recovery. */
export const withdrawsSteers = (stop: TurnStop | undefined): boolean =>
  stop !== undefined && stop !== "closing";

export interface PreparedSteer {
  text: string;
  images?: readonly InputImage[] | undefined;
  current?: () => boolean;
  beforeSend?: (() => SteerAttempt | undefined) | undefined;
  accepted?: () => boolean;
}

/** A turn owns its controls. A late steer or stop must never reach a later turn
 * that happens to reuse the same session. */
export class Running {
  #closed = false;
  #stopped = false;
  #started: PromiseWithResolvers<boolean> | undefined;
  #steering = Promise.resolve();
  #preparing: PromiseWithResolvers<void> | undefined;

  constructor(
    private readonly sessions: Pick<Sessions, "steer" | "stop">,
    readonly replyId: string,
    public sessionId: string,
    private readonly options?: {
      readonly started?: boolean | undefined;
      readonly withdraw?: (replyId: string) => void;
    },
  ) {
    if (options?.started === false) {
      this.#started = Promise.withResolvers<boolean>();
    }
  }

  /** Only an explicit stop withdraws pending steers. A normal end still allows queue fallback. */
  get stopped(): boolean {
    return this.#stopped;
  }

  /** Stop taking input before the runtime can safely be interrupted. */
  markStopping(): void {
    if (this.#closed || this.#stopped) {
      return;
    }
    this.options?.withdraw?.(this.replyId);
    this.#stopped = true;
    this.#preparing?.resolve();
  }

  #accepting(): boolean {
    return !this.#closed && !this.#stopped;
  }

  /** Signal that the runtime has accepted this turn's prompt and steers may be delivered. */
  markStarted(sessionId?: string): void {
    if (sessionId !== undefined) {
      this.sessionId = sessionId;
    }
    const gate = this.#started;
    if (gate === undefined) {
      return;
    }
    this.#started = undefined;
    gate.resolve(this.#accepting());
  }

  /** Wait until this turn is live on the runtime, or return false if it closed before starting. */
  async waitStarted(): Promise<boolean> {
    if (!this.#accepting()) {
      return false;
    }
    if (this.#started === undefined) {
      return true;
    }
    const started = await this.#started.promise;
    return started && this.#accepting();
  }

  async steer(
    text: string,
    images?: readonly InputImage[],
    beforeSend?: () => SteerAttempt | undefined,
  ): Promise<boolean> {
    const accepted = await this.#enqueue(
      this.#send.bind(this, { text, images, beforeSend }),
    );
    return accepted;
  }

  /** Reserve the position before opening files. Cancelling preparation cannot
   * withdraw an RPC that already reached the runtime, whose receipt we drain. */
  async steerPrepared(
    prepare: () => Promise<PreparedSteer | undefined>,
  ): Promise<boolean> {
    const accepted = await this.#enqueue(async () => {
      const input = await this.#prepare(prepare);
      if (!input || !this.#accepting() || input.current?.() === false) {
        return false;
      }
      if (!(await this.#send(input))) {
        return false;
      }
      return input.accepted?.() ?? true;
    });
    return accepted;
  }

  async #prepare(
    prepare: () => Promise<PreparedSteer | undefined>,
  ): Promise<PreparedSteer | undefined | void> {
    const cancelled = Promise.withResolvers<void>();
    this.#preparing = cancelled;
    try {
      return await Promise.race([prepare(), cancelled.promise]);
    } finally {
      this.#preparing = undefined;
    }
  }

  #send({
    text,
    images,
    beforeSend,
  }: PreparedSteer): Promise<boolean> | boolean {
    if (!beforeSend) {
      return this.sessions.steer(this.sessionId, text, images);
    }
    const attempt = beforeSend();
    if (!attempt) {
      return false;
    }
    return this.sessions.steer(
      this.sessionId,
      text,
      images,
      undefined,
      attempt,
    );
  }

  async #enqueue(send: () => Promise<boolean> | boolean): Promise<boolean> {
    if (!this.#accepting()) {
      return false;
    }
    const prior = this.#steering;
    const drained = Promise.withResolvers<void>();
    this.#steering = drained.promise;
    try {
      await prior;
      if (!this.#accepting()) {
        return false;
      }
      if (this.#started !== undefined && !(await this.waitStarted())) {
        return false;
      }
      return this.#accepting() && (await send());
    } finally {
      // Failures belong to their own caller. Later steers and finish still drain.
      drained.resolve();
    }
  }

  stop(reason: TurnStop = "interrupt"): void {
    if (this.#closed) {
      return;
    }
    if (withdrawsSteers(reason)) {
      this.markStopping();
    }
    this.#close();
    void this.sessions.stop(this.sessionId);
  }

  /** Drain pending steers before the scheduler collects anything that did not land. */
  async finish(): Promise<void> {
    this.#close();
    await this.#steering;
  }

  #close(): void {
    this.#closed = true;
    this.#preparing?.resolve();
    const gate = this.#started;
    if (gate === undefined) {
      return;
    }
    this.#started = undefined;
    gate.resolve(false);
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
