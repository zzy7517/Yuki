/**
 * Single-Owner CDP WebSocket transport (`CdpConnection`) using Node 24's
 * built-in `WebSocket` (zero third-party WS dependencies).
 */

import { BrowserEngineError } from "./errors";
import { isRecord, readNumber, readRecord, readString } from "./json-guards";
import type { CdpSocket, CdpSocketFactory } from "./types";

export type CdpParams = Readonly<Record<string, unknown>>;
export type CdpResult = Record<string, unknown>;
export type CdpEventHandler = (params: Record<string, unknown>) => void;

interface PendingCommand {
  readonly method: string;
  readonly resolve: (result: CdpResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Default Node 24 native `WebSocket` adapter.
 */
export async function createNativeWebSocket(wsUrl: string): Promise<CdpSocket> {
  const socket = await new Promise<CdpSocket>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let opened = false;

    const messageListeners = new Set<(data: string) => void>();
    const closeListeners = new Set<(code: number, reason: string) => void>();
    const errorListeners = new Set<(error: Error) => void>();

    const onOpen = (): void => {
      opened = true;
      resolve({
        send(data: string): void {
          ws.send(data);
        },
        close(code?: number, reason?: string): void {
          if (
            ws.readyState === WebSocket.OPEN ||
            ws.readyState === WebSocket.CONNECTING
          ) {
            ws.close(code, reason);
          }
        },
        onMessage(handler): () => void {
          messageListeners.add(handler);
          return (): void => {
            messageListeners.delete(handler);
          };
        },
        onClose(handler): () => void {
          closeListeners.add(handler);
          return (): void => {
            closeListeners.delete(handler);
          };
        },
        onError(handler): () => void {
          errorListeners.add(handler);
          return (): void => {
            errorListeners.delete(handler);
          };
        },
      });
    };

    const onMessageEvent = (event: MessageEvent): void => {
      const payload: unknown = event.data;
      let text: string | null = null;
      if (typeof payload === "string") {
        text = payload;
      } else if (payload instanceof ArrayBuffer) {
        text = Buffer.from(payload).toString("utf8");
      } else if (ArrayBuffer.isView(payload)) {
        text = Buffer.from(
          payload.buffer,
          payload.byteOffset,
          payload.byteLength,
        ).toString("utf8");
      }
      if (text !== null) {
        for (const listener of messageListeners) {
          listener(text);
        }
      }
    };

    const onCloseEvent = (event: CloseEvent): void => {
      if (!opened) {
        reject(
          new BrowserEngineError(
            "CDP_DISCONNECTED",
            `CDP WebSocket closed before opening (code=${String(event.code)}).`,
          ),
        );
        return;
      }
      for (const listener of closeListeners) {
        listener(event.code, event.reason);
      }
    };

    const onErrorEvent = (): void => {
      const err = new BrowserEngineError(
        "CDP_DISCONNECTED",
        `CDP WebSocket error on ${wsUrl}.`,
      );
      if (!opened) {
        reject(err);
        return;
      }
      for (const listener of errorListeners) {
        listener(err);
      }
    };

    ws.addEventListener("open", onOpen, { once: true });
    ws.addEventListener("message", onMessageEvent);
    ws.addEventListener("close", onCloseEvent);
    ws.addEventListener("error", onErrorEvent);
  });
  return socket;
}

export class CdpConnection {
  readonly #socket: CdpSocket;
  readonly #defaultTimeoutMs: number;
  readonly #pending = new Map<number, PendingCommand>();
  readonly #eventListeners = new Map<string, Set<CdpEventHandler>>();
  readonly #closeListeners = new Set<() => void>();
  readonly #unsubMessage: () => void;
  readonly #unsubClose: () => void;
  readonly #unsubError: () => void;
  #nextId = 1;
  #closed = false;

  public constructor(socket: CdpSocket, defaultTimeoutMs = 30_000) {
    this.#socket = socket;
    this.#defaultTimeoutMs = defaultTimeoutMs;
    this.#unsubMessage = socket.onMessage((raw) => {
      this.#handleMessage(raw);
    });
    this.#unsubClose = socket.onClose((code, reason) => {
      this.#handleDisconnect(
        `CDP connection closed (code=${String(code)}${reason.length > 0 ? `, reason=${reason}` : ""}).`,
      );
    });
    this.#unsubError = socket.onError((error) => {
      this.#handleDisconnect(`CDP socket error: ${error.message}`);
    });
  }

  public static async connect(
    wsUrl: string,
    options?: {
      readonly socketFactory?: CdpSocketFactory;
      readonly defaultTimeoutMs?: number;
    },
  ): Promise<CdpConnection> {
    const factory = options?.socketFactory ?? createNativeWebSocket;
    const socket = await factory(wsUrl);
    return new CdpConnection(socket, options?.defaultTimeoutMs);
  }

  public isClosed(): boolean {
    return this.#closed;
  }

  public onClose(handler: () => void): () => void {
    this.#closeListeners.add(handler);
    return (): void => {
      this.#closeListeners.delete(handler);
    };
  }

  public onEvent(
    method: string,
    handler: CdpEventHandler,
    sessionId?: string,
  ): () => void {
    const key = `${sessionId ?? ""}::${method}`;
    let set = this.#eventListeners.get(key);
    if (set === undefined) {
      set = new Set();
      this.#eventListeners.set(key, set);
    }
    set.add(handler);
    return (): void => {
      set.delete(handler);
      if (set.size === 0) {
        this.#eventListeners.delete(key);
      }
    };
  }

  public async send(
    method: string,
    params?: CdpParams,
    options?: { readonly sessionId?: string; readonly timeoutMs?: number },
  ): Promise<CdpResult> {
    if (this.#closed) {
      throw new BrowserEngineError(
        "CDP_DISCONNECTED",
        `Cannot send CDP command "${method}": connection is closed.`,
      );
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const timeoutMs = options?.timeoutMs ?? this.#defaultTimeoutMs;

    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) {
      payload.params = params;
    }
    if (options?.sessionId !== undefined) {
      payload.sessionId = options.sessionId;
    }

    const result = await new Promise<CdpResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new BrowserEngineError(
            "CDP_TIMEOUT",
            `CDP command "${method}" timed out after ${String(timeoutMs)}ms.`,
            { details: { method, timeoutMs } },
          ),
        );
      }, timeoutMs);
      timer.unref();

      this.#pending.set(id, {
        method,
        resolve,
        reject,
        timer,
      });

      try {
        this.#socket.send(JSON.stringify(payload));
      } catch (error: unknown) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(
          new BrowserEngineError(
            "CDP_DISCONNECTED",
            `Failed to send CDP command "${method}".`,
            { cause: error },
          ),
        );
      }
    });
    return result;
  }

  public close(): void {
    if (this.#closed) {
      return;
    }
    this.#handleDisconnect("CDP connection closed by engine.");
    try {
      this.#socket.close(1000, "engine_closed");
    } catch {
      // Ignore already-closed socket
    }
  }

  #handleMessage(raw: string): void {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(parsed)) {
      return;
    }

    const id = readNumber(parsed, "id");
    if (id !== undefined) {
      const entry = this.#pending.get(id);
      if (entry === undefined) {
        return;
      }
      clearTimeout(entry.timer);
      this.#pending.delete(id);

      const errObj = readRecord(parsed, "error");
      if (errObj !== undefined) {
        const message = readString(errObj, "message") ?? "Unknown CDP error";
        const code = readNumber(errObj, "code");
        entry.reject(
          new BrowserEngineError(
            "CDP_PROTOCOL_ERROR",
            `CDP "${entry.method}" failed: ${message}`,
            {
              details: {
                method: entry.method,
                ...(code !== undefined ? { cdpCode: code } : {}),
              },
            },
          ),
        );
        return;
      }
      const result = readRecord(parsed, "result") ?? {};
      entry.resolve(result);
      return;
    }

    const method = readString(parsed, "method");
    if (method === undefined) {
      return;
    }
    const sessionId = readString(parsed, "sessionId") ?? "";
    const params = readRecord(parsed, "params") ?? {};
    const listeners = this.#eventListeners.get(`${sessionId}::${method}`);
    if (listeners !== undefined) {
      const snapshot: CdpEventHandler[] = [];
      for (const listener of listeners) {
        snapshot.push(listener);
      }
      for (const listener of snapshot) {
        listener(params);
      }
    }
  }

  #handleDisconnect(reason: string): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#unsubMessage();
    this.#unsubClose();
    this.#unsubError();

    const disconnectError = new BrowserEngineError("CDP_DISCONNECTED", reason);
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(disconnectError);
    }
    this.#pending.clear();
    this.#eventListeners.clear();

    const closeSnapshot: (() => void)[] = [];
    for (const listener of this.#closeListeners) {
      closeSnapshot.push(listener);
    }
    this.#closeListeners.clear();
    for (const listener of closeSnapshot) {
      listener();
    }
  }
}
