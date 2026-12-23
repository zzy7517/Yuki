/**
 * Single-Owner per-tab CDP session (`CdpSession`).
 * - Normal commands execute strictly one-at-a-time in a FIFO serialized queue (`send`).
 * - Out-of-band commands (`sendBypass`) skip the queue so JavaScript dialog
 *   handling (`Page.handleJavaScriptDialog`) and screencast acks never deadlock.
 */

import type {
  CdpConnection,
  CdpEventHandler,
  CdpParams,
  CdpResult,
} from "./cdp";
import { BrowserEngineError } from "./errors";

export class CdpSession {
  public readonly sessionId: string;
  readonly #connection: CdpConnection;
  readonly #unsubscribers: (() => void)[] = [];
  #tail: Promise<void> = Promise.resolve();
  #queueDepth = 0;
  #closed = false;

  public constructor(connection: CdpConnection, sessionId: string) {
    this.#connection = connection;
    this.sessionId = sessionId;
  }

  public queueDepth(): number {
    return this.#queueDepth;
  }

  public isClosed(): boolean {
    return this.#closed || this.#connection.isClosed();
  }

  public onEvent(method: string, handler: CdpEventHandler): () => void {
    const unsub = this.#connection.onEvent(method, handler, this.sessionId);
    this.#unsubscribers.push(unsub);
    return (): void => {
      unsub();
      const idx = this.#unsubscribers.indexOf(unsub);
      if (idx !== -1) {
        this.#unsubscribers.splice(idx, 1);
      }
    };
  }

  public async send(
    method: string,
    params?: CdpParams,
    options?: { readonly timeoutMs?: number },
  ): Promise<CdpResult> {
    if (this.isClosed()) {
      throw new BrowserEngineError(
        "CDP_DISCONNECTED",
        `Session ${this.sessionId} is closed; cannot execute "${method}".`,
      );
    }
    this.#queueDepth += 1;
    const prev = this.#tail;
    const { promise: nextTail, resolve: release } =
      Promise.withResolvers<void>();
    this.#tail = nextTail;

    await prev;
    try {
      if (this.isClosed()) {
        throw new BrowserEngineError(
          "CDP_DISCONNECTED",
          `Session ${this.sessionId} closed while queued for "${method}".`,
        );
      }
      return await this.#connection.send(method, params, {
        sessionId: this.sessionId,
        ...(options?.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
      });
    } finally {
      this.#queueDepth -= 1;
      release();
    }
  }

  public async sendBypass(
    method: string,
    params?: CdpParams,
    options?: { readonly timeoutMs?: number },
  ): Promise<CdpResult> {
    if (this.isClosed()) {
      throw new BrowserEngineError(
        "CDP_DISCONNECTED",
        `Session ${this.sessionId} is closed; cannot execute bypass "${method}".`,
      );
    }
    const result = await this.#connection.send(method, params, {
      sessionId: this.sessionId,
      ...(options?.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
    });
    return result;
  }

  public dispose(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const unsub of this.#unsubscribers) {
      unsub();
    }
    this.#unsubscribers.length = 0;
    this.#connection.rejectPendingForSession(
      this.sessionId,
      `CDP session ${this.sessionId} was disposed.`,
    );
  }
}
