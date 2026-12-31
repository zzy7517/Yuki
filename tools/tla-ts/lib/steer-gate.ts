/**
 * Standalone reference implementation of the turn steer readiness gate (`Running`) for
 * `tools/tla-ts/models/steer-gate.tla.ts` (decoupled from legacy `apps/host/src/conversations/`).
 */
export type TurnStop = "interrupt" | "closing" | "failed";

export interface SteerSessionTransport {
  steer(sessionId: string, text: string): Promise<boolean> | boolean;
  stop(sessionId: string): Promise<void> | void;
}

export const withdrawsSteers = (stop: TurnStop | undefined): boolean =>
  stop !== undefined && stop !== "closing";

export class Running {
  #closed = false;
  #stopped = false;
  #started: PromiseWithResolvers<boolean> | undefined;
  #steering = Promise.resolve();
  readonly sessions: SteerSessionTransport;
  readonly replyId: string;
  sessionId: string;
  readonly options?:
    | {
        readonly started?: boolean | undefined;
        readonly withdraw?: (replyId: string) => void;
      }
    | undefined;

  constructor(
    sessions: SteerSessionTransport,
    replyId: string,
    sessionId: string,
    options?: {
      readonly started?: boolean | undefined;
      readonly withdraw?: (replyId: string) => void;
    },
  ) {
    this.sessions = sessions;
    this.replyId = replyId;
    this.sessionId = sessionId;
    this.options = options;
    if (options?.started === false) {
      this.#started = Promise.withResolvers<boolean>();
    }
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  markStopping(): void {
    if (this.#closed || this.#stopped) {
      return;
    }
    this.options?.withdraw?.(this.replyId);
    this.#stopped = true;
  }

  #accepting(): boolean {
    return !this.#closed && !this.#stopped;
  }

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

  async steer(text: string): Promise<boolean> {
    const accepted = await this.#enqueue(() =>
      this.sessions.steer(this.sessionId, text),
    );
    return accepted;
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

  async finish(): Promise<void> {
    this.#close();
    await this.#steering;
  }

  #close(): void {
    this.#closed = true;
    const gate = this.#started;
    if (gate === undefined) {
      return;
    }
    this.#started = undefined;
    gate.resolve(false);
  }
}
