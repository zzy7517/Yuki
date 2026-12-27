/**
 * A platform that pushes (Discord's Gateway, DingTalk's stream, Slack's socket) keeps a
 * WebSocket and a queue. `poll` waits on the queue the way a long poll waits, so the service's
 * one reader loop serves a pushing platform and a polling one the same way.
 */
import { ChannelError, type Inbound } from "./parse";
import type { ChannelSession } from "./telegram";

export interface SocketContext {
  send(payload: unknown): void;
  sendIfOpen(payload: unknown): void;
  ready(account: string): void;
  fail(error: Error): void;
  /** Start or replace the periodic heartbeat on this socket; cleared when the socket stops. */
  heartbeat(intervalMs: number, tick: () => void): void;
  close(): void;
}

/**
 * Shared WebSocket lifecycle for pushing channels (Discord, Slack, DingTalk): opens the socket,
 * binds abort cleanup, manages an optional heartbeat timer, parses JSON frames, and routes errors
 * to either the initial connect promise or `die` once ready.
 */
export function connectSocket(options: {
  url: string;
  signal: AbortSignal;
  die: (error: Error) => void;
  closedMessage: string;
  onOpen?: (ctx: SocketContext) => void;
  onMessage: (frame: unknown, ctx: SocketContext) => void;
  /** Return true when a close event was handled with a custom failure (e.g. auth error). */
  onClose?: (event: CloseEvent, ctx: SocketContext) => boolean | void;
}): Promise<{ account: string; close(): void }> {
  const { url, signal, die, closedMessage } = options;
  const ws = new WebSocket(url);
  let timer: ReturnType<typeof setInterval> | undefined;
  let isReady = false;
  let settled = false;

  // The channel's signal lives as long as the channel, and the loop retries on it: once this
  // socket is done its listener is taken off, whichever way it ended.
  const stop = (): void => {
    signal.removeEventListener("abort", stop);
    if (timer !== undefined) {
      clearInterval(timer);
    }
    timer = undefined;
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      ws.close();
    }
  };
  signal.addEventListener("abort", stop, { once: true });

  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      stop();
      if (isReady) {
        die(error);
      } else {
        reject(error);
      }
    };
    const ctx: SocketContext = {
      send(payload) {
        ws.send(JSON.stringify(payload));
      },
      sendIfOpen(payload) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(payload));
        }
      },
      ready(account) {
        if (settled || isReady) {
          return;
        }
        isReady = true;
        resolve({ account, close: stop });
      },
      fail,
      heartbeat(intervalMs, tick) {
        if (timer !== undefined) {
          clearInterval(timer);
        }
        timer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            tick();
          }
        }, intervalMs);
      },
      close: stop,
    };

    if (signal.aborted) {
      fail(new DOMException("aborted", "AbortError"));
      return;
    }

    ws.addEventListener("error", () => {
      fail(new ChannelError(closedMessage));
    });
    ws.addEventListener("open", () => options.onOpen?.(ctx));
    ws.addEventListener("close", (event) => {
      if (options.onClose?.(event, ctx) === true) {
        return;
      }
      fail(new ChannelError(closedMessage));
    });
    ws.addEventListener("message", (event) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      options.onMessage(frame, ctx);
    });
  });
}

export function pushSession(
  connect: (
    onFrame: (frame: unknown) => void,
    signal: AbortSignal,
    die: (error: Error) => void,
  ) => Promise<{ account?: string; close(): void }>,
  read: (frame: unknown) => Inbound | undefined,
  signal: AbortSignal,
): Promise<ChannelSession> {
  const queue: Inbound[] = [];
  let waiter: ((messages: Inbound[]) => void) | undefined;
  let failWaiter: ((error: Error) => void) | undefined;
  let failed: Error | undefined;
  let cursor = "";
  const die = (error: Error): void => {
    failed = error;
    const reject = failWaiter;
    failWaiter = undefined;
    waiter = undefined;
    reject?.(error);
  };
  return connect(
    (frame) => {
      const message = read(frame);
      if (message === undefined) {
        return;
      }
      cursor = message.cursor;
      if (waiter !== undefined) {
        const take = waiter;
        waiter = undefined;
        failWaiter = undefined;
        take([message]);
        return;
      }
      queue.push(message);
    },
    signal,
    die,
  )
    .then((socket) => {
      const session: ChannelSession = {
        account: socket.account,
        poll(from) {
          if (failed !== undefined) {
            return Promise.reject(failed);
          }
          if (signal.aborted) {
            return Promise.reject(new DOMException("aborted", "AbortError"));
          }
          const pending = queue.splice(0);
          if (pending.length > 0) {
            return Promise.resolve({
              messages: pending,
              cursor: cursor || (from ?? "") || "",
            });
          }
          return new Promise((resolve, reject) => {
            // The session's signal lives as long as the channel. A listener left on it after
            // this wait ends piles up across polls (`MaxListenersExceededWarning`).
            const listen = new AbortController();
            const stop = (): void => {
              listen.abort();
            };
            waiter = (messages): void => {
              stop();
              resolve({ messages, cursor: cursor || (from ?? "") || "" });
            };
            failWaiter = (error): void => {
              stop();
              reject(error);
            };
            signal.addEventListener(
              "abort",
              () => {
                die(new DOMException("aborted", "AbortError"));
              },
              { signal: listen.signal },
            );
            if (signal.aborted) {
              die(new DOMException("aborted", "AbortError"));
            } else if (failed !== undefined) {
              die(failed);
            }
          });
        },
        close() {
          socket.close();
        },
      };
      return session;
    })
    .catch((error: unknown) => {
      failed =
        error instanceof Error
          ? error
          : new ChannelError("the platform closed");
      throw failed;
    });
}
