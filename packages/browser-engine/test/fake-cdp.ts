/**
 * Deterministic in-memory fake CDP transport and server for unit tests.
 */

import type { CdpSocket } from "../src/types";

export interface RecordedCdpCall {
  readonly id: number;
  readonly method: string;
  readonly sessionId?: string;
  readonly params?: Record<string, unknown>;
}

export type FakeCdpHandler = (
  call: RecordedCdpCall,
  server: FakeCdpServer,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export class FakeCdpServer {
  public readonly calls: RecordedCdpCall[] = [];
  readonly #messageListeners = new Set<(data: string) => void>();
  readonly #closeListeners = new Set<(code: number, reason: string) => void>();
  readonly #errorListeners = new Set<(error: Error) => void>();
  readonly #handlers = new Map<string, FakeCdpHandler>();
  #defaultHandler: FakeCdpHandler | null = null;
  #closed = false;

  public onCommand(method: string, handler: FakeCdpHandler): void {
    this.#handlers.set(method, handler);
  }

  public setDefaultHandler(handler: FakeCdpHandler): void {
    this.#defaultHandler = handler;
  }

  public emitEvent(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): void {
    if (this.#closed) {
      return;
    }
    const payload = JSON.stringify({
      method,
      params,
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
    for (const listener of this.#messageListeners) {
      listener(payload);
    }
  }

  public emitRaw(raw: string): void {
    if (this.#closed) {
      return;
    }
    for (const listener of this.#messageListeners) {
      listener(raw);
    }
  }

  public disconnect(code = 1006, reason = "server_closed"): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const listener of this.#closeListeners) {
      listener(code, reason);
    }
  }

  public createSocket(): CdpSocket {
    return {
      send: (data: string): void => {
        if (this.#closed) {
          throw new Error("Socket is closed");
        }
        const parsed: unknown = JSON.parse(data);
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          return;
        }
        const record: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(parsed)) {
          record[k] = v;
        }
        const id = typeof record.id === "number" ? record.id : 0;
        const method = typeof record.method === "string" ? record.method : "";
        const sessionId =
          typeof record.sessionId === "string" ? record.sessionId : undefined;
        const rawParams = record.params;
        let params: Record<string, unknown> | undefined = undefined;
        if (
          typeof rawParams === "object" &&
          rawParams !== null &&
          !Array.isArray(rawParams)
        ) {
          params = {};
          for (const [k, v] of Object.entries(rawParams)) {
            params[k] = v;
          }
        }
        const call: RecordedCdpCall = {
          id,
          method,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(params !== undefined ? { params } : {}),
        };
        this.calls.push(call);
        void this.#dispatchCall(call);
      },
      close: (code = 1000, reason = ""): void => {
        this.disconnect(code, reason);
      },
      onMessage: (handler): (() => void) => {
        this.#messageListeners.add(handler);
        return (): void => {
          this.#messageListeners.delete(handler);
        };
      },
      onClose: (handler): (() => void) => {
        this.#closeListeners.add(handler);
        return (): void => {
          this.#closeListeners.delete(handler);
        };
      },
      onError: (handler): (() => void) => {
        this.#errorListeners.add(handler);
        return (): void => {
          this.#errorListeners.delete(handler);
        };
      },
    };
  }

  async #dispatchCall(call: RecordedCdpCall): Promise<void> {
    const handler = this.#handlers.get(call.method) ?? this.#defaultHandler;
    try {
      const result = handler !== null ? await handler(call, this) : {};
      if (!this.#closed) {
        this.emitRaw(JSON.stringify({ id: call.id, result }));
      }
    } catch (error: unknown) {
      if (!this.#closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitRaw(
          JSON.stringify({
            id: call.id,
            error: { code: -32_000, message },
          }),
        );
      }
    }
  }
}
