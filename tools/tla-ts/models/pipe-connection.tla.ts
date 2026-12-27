// The host's pipe, connection half — REAL code: apps/host/src/pipe/connection.ts, wire-service.ts,
// registry.ts, state-sender.ts, pacer.ts, ring.ts and packages/client-wire-proto/src/index.ts.
//
// What is modeled here rather than checked:
//   - the socket (a list the frames go into) and serve.ts's sink (ten lines, copied);
//   - the op handlers: each returns a promise the model settles by an explicit action, which is what
//     makes the interleavings of "a call is still running" with "the next frame arrives" explorable.
//
// The rules under test are the five in connection.ts's header comment.
import { clientHello } from "../../../packages/client-wire-proto/src/index.ts";
import { createConnection } from "../../../apps/host/src/pipe/connection.ts";
import { createWire } from "../../../packages/host-core/src/pipe/wire-service.ts";

type Kind = "a" | "b" | "u" | "p" | "x" | "f";

/** What the client has received, newest last: `<type>:<requestId or ->:<ok or ->`. */
let outbox: string[] = [];
let helloCount = 0;
let closed = false;
let sentAtClose = 0;

/** Ordered handlers running right now, and the order ordered handlers started in. */
let active = 0;
let started: string[] = [];
/** Ordered request ids in the order the client sent them. */
let arrivals: string[] = [];
let framesSent = 0;

let resolveOrdered: ((value: { result: string }) => void) | null = null;
let rejectOrdered: ((reason: Error) => void) | null = null;
let resolveUnordered: ((value: { result: string }) => void) | null = null;
let rejectUnordered: ((reason: Error) => void) | null = null;
/** Calls whose handler settled while the connection was still open. */
let settled: string[] = [];

const wire = createWire({ warn: () => undefined, warnOnMissingState: false });

const sockets = new Map<number, { send: (frame: { type: string }) => void }>();

// serve.ts's sink, copied: a frame with a socketId goes to that client.
wire.attachSink((addressed) => {
  if (addressed.socketId !== undefined) {
    sockets.get(addressed.socketId)?.send(addressed.frame as { type: string });
    return;
  }
  for (const connection of sockets.values()) {
    connection.send(addressed.frame as { type: string });
  }
});

const orderedHandler = (call: {
  requestId?: string;
}): Promise<{ result: string }> => {
  if (call.requestId === undefined) {
    return Promise.resolve({ result: "fire-and-forget" });
  }
  active += 1;
  started.push(call.requestId);
  return new Promise<{ result: string }>((resolve, reject) => {
    resolveOrdered = resolve;
    rejectOrdered = reject;
  }).finally(() => {
    active -= 1;
  });
};

const unorderedHandler = (): Promise<{ result: string }> =>
  new Promise<{ result: string }>((resolve, reject) => {
    resolveUnordered = resolve;
    rejectUnordered = reject;
  });

wire.handle("t", "slow", orderedHandler);
wire.handle("t", "quick", unorderedHandler, { unordered: true });
wire.handle("t", "quiet", orderedHandler);

const socket = {
  id: 1,
  send: (frame: { type: string; requestId?: string; ok?: boolean }): void => {
    if (frame.type === "hello") {
      helloCount += 1;
    }
    outbox.push(
      `${frame.type}:${frame.requestId ?? "-"}:${frame.ok === undefined ? "-" : frame.ok ? "y" : "n"}`,
    );
  },
};
sockets.set(socket.id, socket);
// `registry.descriptors()` sorts with `localeCompare`, and the checker cannot run the host's Intl
// table on this machine ("can't model a value the host's Intl table leaves out", on Node 22, 24 and
// 26 alike). The listing is not part of any rule below, so hello gets an empty one; every other
// call on the wire is the real one.
const connection = createConnection(socket as never, {
  wire: { ...wire, descriptors: () => [] },
  mounted: () => [],
});
void connection.handle(clientHello());

const frames: Record<Kind, string> = {
  a: '{"op":"call","target":"t","action":"slow","requestId":"r1"}',
  b: '{"op":"call","target":"t","action":"quiet","requestId":"r2"}',
  u: '{"op":"call","target":"t","action":"quick","requestId":"r3"}',
  p: '{"op":"ping"}',
  x: '{"op":"nonsense"',
  f: '{"op":"call","target":"t","action":"slow"}',
};

/** Frame kinds the client already sent, one bit each; a real client never reuses a requestId. */
let sent: Record<Kind, boolean> = {
  a: false,
  b: false,
  u: false,
  p: false,
  x: false,
  f: false,
};

export const clientSends = (kind: Kind) => {
  if (framesSent >= 3 || closed || sent[kind]) {
    return;
  }
  sent[kind] = true;
  framesSent += 1;
  if (kind === "a") {
    arrivals.push("r1");
  }
  if (kind === "b") {
    arrivals.push("r2");
  }
  void connection.handle(frames[kind]);
};

export const orderedCallAnswers = (ok: boolean) => {
  if (resolveOrdered === null || rejectOrdered === null) {
    return;
  }
  if (!closed) {
    settled.push(started[started.length - 1] ?? "");
  }
  const resolve = resolveOrdered;
  const reject = rejectOrdered;
  resolveOrdered = null;
  rejectOrdered = null;
  if (ok) {
    resolve({ result: "done" });
  } else {
    reject(new Error("boom"));
  }
};

export const unorderedCallAnswers = (ok: boolean) => {
  if (resolveUnordered === null || rejectUnordered === null) {
    return;
  }
  if (!closed) {
    settled.push("r3");
  }
  const resolve = resolveUnordered;
  const reject = rejectUnordered;
  resolveUnordered = null;
  rejectUnordered = null;
  if (ok) {
    resolve({ result: "done" });
  } else {
    reject(new Error("boom"));
  }
};

export const socketCloses = () => {
  if (closed) {
    return;
  }
  closed = true;
  sentAtClose = outbox.length;
  connection.close();
};

const replies = (id: string): number =>
  outbox.filter((frame) => frame.startsWith(`reply:${id}:`)).length;

/** Rule 1: frames of one connection apply strictly in arrival order, so at most one runs. */
export const oneOrderedCallAtATime = () => active <= 1;

/** Rule 1: an ordered call starts only after every ordered call before it has started. */
export const orderedCallsStartInArrivalOrder = () =>
  started.length <= arrivals.length &&
  started.every((id, at) => arrivals[at] === id);

/** Rule 4: hello is the first frame, and it is sent once. */
export const helloIsFirst = () =>
  helloCount === 1 && outbox[0]?.startsWith("hello:") === true;

/** After the socket closed nothing more is written to it. */
export const nothingAfterClose = () => !closed || outbox.length === sentAtClose;

/** Rule 2: a call with a requestId is answered at most once (request ids are unique, as a client makes them). */
export const atMostOneReply = () =>
  replies("r1") <= 1 && replies("r2") <= 1 && replies("r3") <= 1;

/** Rule 2: every call that settled while the connection was open is answered exactly once. */
export const settledCallsAreAnswered = () =>
  settled.every((id) => replies(id) === 1);

/** Rule 2: a fire-and-forget call gets no reply. */
export const fireAndForgetGetsNoReply = () =>
  !outbox.some((frame) => frame.startsWith("reply:-:"));

/** Nothing but replies, pong, error and hello ever reaches this client (no state, no events). */
export const onlyExpectedFrames = () =>
  outbox.every((frame) => /^(hello|reply|pong|error):/u.test(frame));

// The view drops nothing: every variable above is bounded by what the model does.
