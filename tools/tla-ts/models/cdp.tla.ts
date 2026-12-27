// The embedded browser's CDP transport — REAL code: packages/browser-engine/src/cdp.ts
// (`CdpConnection`) and cdp-session.ts (`CdpSession`).
//
// What is modeled here rather than checked:
//   - the socket: a list of what the connection wrote, and three handler slots the peer fires;
//   - timers. The connection arms one for every command (`setTimeout(…, timeoutMs)`), and the
//     checker cannot run a timer with a delay, so the model replaces the global timer with a queue
//     and fires it by hand, as the engine's own tests fake it.
//
// The rules under test are the ones cdp.ts and cdp-session.ts state:
//   - a session's commands run one at a time, first in first out; bypass commands cut in;
//   - a command is settled by its reply, its timeout, its session being disposed or the connection
//     closing, and nothing leaves a timer or a pending entry behind;
//   - nothing is written to a closed connection, and a closed socket's handlers are let go.
import { CdpConnection } from "../../../packages/browser-engine/src/cdp.ts";
import { CdpSession } from "../../../packages/browser-engine/src/cdp-session.ts";
import { BrowserEngineError } from "../../../packages/browser-engine/src/errors.ts";

type Timer = { id: number; run: () => void };

/** Every timer the connection armed and nobody cleared yet, and the command each was armed for. */
let armed: Timer[] = [];
let armedFor: string[] = [];
let nextTimer = 1;

const arm = (run: () => void): { id: number; unref: () => void } => {
  const timer = { id: nextTimer, run };
  nextTimer += 1;
  armed.push(timer);
  armedFor.push("");
  return { id: timer.id, unref: () => undefined };
};
const disarm = (handle: unknown): void => {
  const id = (handle as { id: number }).id;
  const at = armed.findIndex((timer) => timer.id === id);
  if (at !== -1) {
    armed.splice(at, 1);
    armedFor.splice(at, 1);
  }
};
(globalThis as unknown as { setTimeout: unknown }).setTimeout = arm;
(globalThis as unknown as { clearTimeout: unknown }).clearTimeout = disarm;

/** `<id>:<method>` for each command the connection wrote, in order. */
let onWire: string[] = [];
/** The model's own copy of what is still pending: written, and not yet answered, timed out or rejected. */
let pending: string[] = [];
let writes = 0;
let messagePeer: ((raw: string) => void) | null = null;
let closePeer: ((code: number, reason: string) => void) | null = null;
let errorPeer: ((error: Error) => void) | null = null;

const socket = {
  send: (data: string): void => {
    writes += 1;
    const frame = JSON.parse(data) as { id?: number; method?: string };
    const entry =
      frame.id === undefined
        ? `-:${frame.method ?? "?"}`
        : `${frame.id}:${frame.method ?? "?"}`;
    onWire.push(entry);
    pending.push(entry);
    // The connection arms the timer just before it writes, so the newest timer belongs to this command.
    const owner = armedFor.lastIndexOf("");
    if (owner !== -1) {
      armedFor[owner] = entry;
    }
  },
  close: (): void => undefined,
  onMessage: (handler: (raw: string) => void): (() => void) => {
    messagePeer = handler;
    return (): void => {
      messagePeer = null;
    };
  },
  onClose: (handler: (code: number, reason: string) => void): (() => void) => {
    closePeer = handler;
    return (): void => {
      closePeer = null;
    };
  },
  onError: (handler: (error: Error) => void): (() => void) => {
    errorPeer = handler;
    return (): void => {
      errorPeer = null;
    };
  },
};

const connection = new CdpConnection(socket as never, 30_000);
const session = new CdpSession(connection as never, "s1");

/** What each call answered: `null` while pending, else `ok` or the error's code. */
let answers: (string | null)[] = [];
/** Which lane each call took: `q` through the session's queue, `c` cutting past it. */
let lanes: string[] = [];
/** The methods queued through the session, in call order. */
let queued: string[] = [];
let closed = false;
let disposed = false;
let writesWhenClosed = 0;

const record = (call: Promise<unknown>, lane: "q" | "c"): void => {
  const at = answers.length;
  answers.push(null);
  lanes.push(lane);
  void call.then(
    () => {
      answers[at] = "ok";
    },
    (error: unknown) => {
      answers[at] = error instanceof BrowserEngineError ? error.code : "other";
    },
  );
};

/** A command through the session's queue. */
export const queue = (method: "a" | "b") => {
  if (answers.length >= 3) {
    return;
  }
  queued.push(method);
  record(session.send(method), "q");
};

/** A command that cuts past the queue, as the dialog handler and screencast acks do. */
export const cutIn = () => {
  if (answers.length >= 3) {
    return;
  }
  record(session.sendBypass("p"), "c");
};

/** The browser answers the oldest command still pending. */
export const browserAnswers = (ok: boolean) => {
  const first = pending[0];
  if (first === undefined || closed) {
    return;
  }
  pending.shift();
  const id = Number(first.slice(0, first.indexOf(":")));
  messagePeer?.(
    ok
      ? JSON.stringify({ id, result: { done: true } })
      : JSON.stringify({ id, error: { message: "nope", code: -32_000 } }),
  );
};

const staleId = 100;

/** The browser sends an answer for a command that is not pending, or a frame that means nothing. */
export const browserSays = (
  frame: "stale" | "stale-error" | "not-json" | "array" | "empty" | "event",
) => {
  if (closed) {
    return;
  }
  const id = staleId;
  const text =
    frame === "stale"
      ? JSON.stringify({ id, result: {} })
      : frame === "stale-error"
        ? JSON.stringify({ id, error: { message: "late", code: 1 } })
        : frame === "not-json"
          ? "{not json"
          : frame === "array"
            ? "[1,2]"
            : frame === "empty"
              ? "{}"
              : JSON.stringify({
                  method: "Page.loadEventFired",
                  params: {},
                  sessionId: "s1",
                });
  messagePeer?.(text);
};

/** The oldest armed timer runs: its command has timed out. */
export const timeoutRuns = () => {
  if (armed.length === 0) {
    return;
  }
  const [head, ...rest] = armed;
  armed = rest;
  const [owner, ...owners] = armedFor;
  armedFor = owners;
  pending = pending.filter((entry) => entry !== owner);
  head?.run();
};

/** The tab's session is disposed: its queued and pending commands are rejected at once. */
export const tabCloses = () => {
  if (closed || disposed) {
    return;
  }
  disposed = true;
  session.dispose();
  // Every command of this connection belongs to the session, so all of them are rejected now.
  pending = [];
};

/** The socket drops. */
export const socketDrops = () => {
  close();
};
const close = (): void => {
  if (closed) {
    return;
  }
  closed = true;
  writesWhenClosed = writes;
  pending = [];
  closePeer?.(1006, "");
};

/** The engine closes the connection. */
export const engineCloses = () => {
  if (closed) {
    return;
  }
  connection.close();
  closed = true;
  writesWhenClosed = writes;
  pending = [];
};

const unsettledQueued = (): number =>
  answers.filter((answer, at) => lanes[at] === "q" && answer === null).length;
const unsettled = (): number =>
  answers.filter((answer) => answer === null).length;

/** A session's commands never overlap: at most one of them is pending on the wire. */
export const oneQueuedCommandAtATime = () =>
  pending.filter((entry) => !entry.endsWith(":p")).length <= 1;

/** A session's commands reach the wire in the order they were queued. */
export const queuedCommandsKeepTheirOrder = () => {
  const sent = onWire.filter((entry) => !entry.endsWith(":p"));
  return (
    sent.length <= queued.length &&
    sent.every((entry, at) => entry.endsWith(`:${queued[at] ?? ""}`))
  );
};

/** The queue depth the session reports is the number of its queued commands not settled yet. */
export const queueDepthIsHonest = () =>
  session.queueDepth() === unsettledQueued();

/** Nothing is written to the socket once the connection is closed. */
export const nothingWrittenAfterClose = () =>
  !closed || writes === writesWhenClosed;

/** One timer per pending command: every timer that is still armed belongs to a command still pending. */
export const timersMirrorThePending = () =>
  armed.length === pending.length &&
  armedFor.every((owner) => owner !== "" && pending.includes(owner));

/** Every call is settled once nothing is pending and nothing is left in the queue. */
export const nothingLeftHanging = () =>
  !(pending.length === 0 && session.queueDepth() === 0) || unsettled() === 0;

/** A closed connection keeps none of the socket's handlers. */
export const handlersLetGoAfterClose = () =>
  !closed || (messagePeer === null && closePeer === null && errorPeer === null);

/** Only `ok`, a refusal and the closed/timeout codes ever answer a command. */
export const answersAreKnown = () =>
  answers.every(
    (answer) =>
      answer === null ||
      ["ok", "CDP_PROTOCOL_ERROR", "CDP_TIMEOUT", "CDP_DISCONNECTED"].includes(
        answer,
      ),
  );

/** A call made after the connection closed is refused before anything is written. */
export const refusedAfterClose = () => !closed || writes === writesWhenClosed;

/** The session reports itself closed once its connection is. */
export const sessionKnowsItsConnectionClosed = () =>
  !closed || session.isClosed();

// The timer counter grows with every command and never repeats, and the handler slots hold
// functions the search cannot compare: the view keeps what the rules read.
/** @view */
export const view = () => ({
  onWire,
  pending,
  writes,
  hasMessagePeer: messagePeer !== null,
  hasClosePeer: closePeer !== null,
  hasErrorPeer: errorPeer !== null,
  answers,
  lanes,
  queued,
  closed,
  disposed,
  writesWhenClosed,
  armedCount: armed.length,
  armedFor,
});
