/**
 * A platform that pushes (Discord's Gateway, DingTalk's stream, Slack's socket) keeps a
 * WebSocket and a queue. `poll` waits on the queue the way a long poll waits, so the service's
 * one reader loop serves a pushing platform and a polling one the same way.
 */
import { ChannelError, type Inbound } from "./parse";
import type { ChannelSession } from "./telegram";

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
              cursor: cursor || from || "",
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
              resolve({ messages, cursor: cursor || from || "" });
            };
            failWaiter = (error): void => {
              stop();
              reject(error);
            };
            signal.addEventListener(
              "abort",
              () => die(new DOMException("aborted", "AbortError")),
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
