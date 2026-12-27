// The host's pipe, wire half — REAL code: packages/host-core/src/pipe/wire-service.ts, registry.ts,
// state-sender.ts, pacer.ts, ring.ts, connection.ts and packages/client-wire-proto/src/index.ts.
//
// What is modeled here rather than checked:
//   - the socket (a list the frames go into), serve.ts's sink (copied), and the op listing in hello
//     (the real one sorts with localeCompare, which the checker cannot run on this machine);
//   - the clock and the timers the frame budget runs on: `createWire` takes both, so the model
//     supplies a clock it advances by hand and a timer queue it fires by hand;
//   - the module that owns the target: it moves the target's state (a version number), emits its
//     events, takes the state away and puts it back. An owner that puts state back pushes it.
//
// One client socket (id 1) and one target ("t") are enough for every rule below.
import { clientHello } from "../../../packages/client-wire-proto/src/index.ts";
import { createConnection } from "../../../apps/host/src/pipe/connection.ts";
import { createWire } from "../../../packages/host-core/src/pipe/wire-service.ts";

type EventName = "tool:start" | "turn:end";
type Focus = "pacing" | "state" | "drop" | "direct" | "taken";

/**
 * Which part of the model this file explores. The whole wire at once does not finish on this
 * machine, so the actions split five ways: `pacing` (a pushed state lands once the floor and the
 * budget allow, pushNow lands at once), `state` (subscribe again, unsubscribe, close), `direct`
 * (events, filters and the new direct send), `taken` (a target's state taken away and put back).
 */
const focus: Focus = "direct";
const inFocus = (part: Focus): boolean => focus === part;

/** `<type>:<what>` for each frame the client received, newest last. */
let outbox: string[] = [];
/** The target's state: a version number and nothing else. */
let version = 1;
let clock = 0;
let timers: { id: number; run: () => void }[] = [];
let nextTimerId = 1;
let steps = 0;
let closed = false;
let framesAtClose = 0;
/** Where the client's unsubscribe (or its "tool" subscription) sits in the outbox; -1: none. */
let framesAtUnsubscribe = -1;
let framesAtFiltered = -1;
/**
 * Whether the client holds a usable baseline of the target: false from its first state frame until
 * it unsubscribes or the state is taken away (the sender resets every baseline then).
 */
let holdsBaseline = false;
let snapshots = 0;
/** Snapshots sent while the client already held a baseline: asking again must not cost one. */
let snapshotsWhileHolding = 0;
/** The revision of the last state frame the client received; 0 before any. */
let lastRevision = 0;
let stateIsRegistered = true;
let watchingWhenTakenAway = false;
let toldItWasTakenAway = false;
/** Events this client was owed while subscribed (its filter admits them), and how many it got. */
let owedEvents = 0;
let gotEvents = 0;
let lastEventTo: boolean | null = null;
let lastEventToAdmitted = false;

// `wire.event` and `wire.eventTo` stamp each event with `Date.now()`, which is not something
// `createWire` takes. The checker refuses to keep a reading of the host's clock in a state ("can't
// read the host's clock"), so the model pins the clock to its own counter first, as a test fakes it.
Date.now = (): number => clock;

const wire = createWire({
  warn: () => undefined,
  warnOnMissingState: false,
  backgroundIntervalMs: 10,
  targetBytesPerSecond: 1000,
  now: () => clock,
  schedule: (run: () => void): number => {
    const id = nextTimerId;
    nextTimerId += 1;
    timers.push({ id, run });
    return id;
  },
  unschedule: (timer: number): void => {
    timers = timers.filter((entry) => entry.id !== timer);
  },
});

// serve.ts's sink, copied: a frame with a socketId goes to that client, one with only a target
// goes to whoever subscribed to it.
const sockets = new Map<
  number,
  { send: (frame: Record<string, unknown>) => void }
>();
wire.attachSink((addressed) => {
  if (addressed.socketId !== undefined) {
    sockets.get(addressed.socketId)?.send(addressed.frame as never);
    return;
  }
  for (const [id, connection] of sockets) {
    if (addressed.target === undefined) {
      connection.send(addressed.frame as never);
    } else if (wire.watches(id, addressed.target)) {
      connection.send(addressed.frame as never);
    }
  }
});

let unregisterState: () => void = () => undefined;
const registerState = (): void => {
  unregisterState = wire.stateOf("t", {
    project: () => ({
      sections: { v: version },
      revisions: { v: String(version) },
    }),
  });
};
registerState();

const socket = {
  id: 1,
  send: (frame: Record<string, unknown>): void => {
    let tag = `${String(frame.type)}:`;
    if (frame.type === "state") {
      tag = frame.snapshot !== undefined ? "state:snapshot" : "state:patch";
      const revisions = (frame.patch ?? frame.snapshot) as {
        revisions: { v: string };
      };
      lastRevision = Number(revisions.revisions.v);
      if (frame.snapshot !== undefined) {
        if (holdsBaseline) {
          snapshotsWhileHolding += 1;
        }
        snapshots += 1;
      }
      holdsBaseline = true;
    }
    if (frame.type === "event" && frame.name !== "target:missing") {
      tag = `event:${String(frame.name)}`;
      gotEvents += 1;
    } else if (frame.name === "target:missing") {
      toldItWasTakenAway = true;
    }
    outbox.push(tag);
  },
};
sockets.set(socket.id, socket);
const connection = createConnection(socket as never, {
  wire: { ...wire, descriptors: () => [] },
  mounted: () => [],
});
void connection.handle(clientHello());

const subscribed = (): boolean => wire.watches(1, "t");
const filterOf = (): string => wire.filterOf(1, "t") ?? "";
const admits = (name: EventName): boolean => {
  const filter = filterOf();
  return filter.length === 0 || name.includes(filter);
};

const clientFrame = (raw: string): void => {
  if (steps >= 4 || closed) {
    return;
  }
  steps += 1;
  if (raw.includes('"subscribe"')) {
    const asksTools = raw.includes('"tool"');
    framesAtUnsubscribe = -1;
    framesAtFiltered = asksTools ? outbox.length : -1;
  }
  if (raw.includes('"unsubscribe"')) {
    framesAtUnsubscribe = outbox.length;
    holdsBaseline = false;
  }
  void connection.handle(raw);
};

export const clientSubscribes = (): void => {
  clientFrame('{"op":"subscribe","target":"t"}');
};

export const clientSubscribesToTools = () => {
  if (!inFocus("direct")) {
    return;
  }
  clientFrame('{"op":"subscribe","target":"t","filter":"tool"}');
};

export const clientUnsubscribes = () => {
  if (!inFocus("drop")) {
    return;
  }
  clientFrame('{"op":"unsubscribe","target":"t"}');
};

export const hostMovesState = () => {
  if (!inFocus("state") || steps >= 4 || version >= 3) {
    return;
  }
  steps += 1;
  version += 1;
  wire.push("t");
};

export const hostMovesStateNow = () => {
  if (!inFocus("pacing") || steps >= 4 || version >= 3) {
    return;
  }
  steps += 1;
  version += 1;
  wire.pushNow("t");
};

export const hostEmits = (name: EventName) => {
  if (!inFocus("direct") || steps >= 4) {
    return;
  }
  steps += 1;
  if (subscribed() && admits(name)) {
    owedEvents += 1;
  }
  wire.event("t", name, null);
};

/** The new direct send: one event to one subscriber, if it watches the target and its filter admits it. */
export const hostSendsTo = (name: EventName) => {
  if (!inFocus("direct") || steps >= 4) {
    return;
  }
  steps += 1;
  lastEventToAdmitted = subscribed() && admits(name);
  lastEventTo = wire.eventTo(1, "t", name, null);
};

export const hostTakesStateAway = () => {
  if (!inFocus("taken") || steps >= 4 || !stateIsRegistered) {
    return;
  }
  steps += 1;
  stateIsRegistered = false;
  holdsBaseline = false;
  watchingWhenTakenAway = subscribed();
  toldItWasTakenAway = false;
  unregisterState();
};

export const hostPutsStateBack = () => {
  if (!inFocus("taken") || steps >= 4 || stateIsRegistered) {
    return;
  }
  steps += 1;
  stateIsRegistered = true;
  registerState();
  wire.push("t");
};

/** @fair */
export const clockAdvances = () => {
  if (clock >= 400) {
    return;
  }
  clock += 100;
};

/** @fair */
export const timerFires = () => {
  if (timers.length === 0) {
    return;
  }
  const [head, ...rest] = timers;
  timers = rest;
  head?.run();
};

export const socketCloses = () => {
  if (!inFocus("drop") || closed) {
    return;
  }
  closed = true;
  framesAtClose = outbox.length;
  connection.close();
};

/** Nothing reaches a closed socket, and no timer is left holding its id. */
export const quietAfterClose = () =>
  !closed || (outbox.length === framesAtClose && timers.length === 0);

/** From its unsubscribe on, the client is sent nothing at all for this wire and keeps no timer. */
export const quietAfterUnsubscribe = () =>
  framesAtUnsubscribe < 0 ||
  (outbox.length === framesAtUnsubscribe && timers.length === 0);

/** Asking again while holding a baseline costs no second snapshot. */
export const noSnapshotTwice = () => snapshotsWhileHolding === 0;

/** A client never hears of a state newer than the one the target has. */
export const neverAheadOfTheTarget = () => lastRevision <= version;

/** With nothing pending, a client that watches a target with state holds its newest state. */
export const holdsTheNewestState = () =>
  !subscribed() ||
  !stateIsRegistered ||
  timers.length > 0 ||
  lastRevision === version;

/** From some point on, a client that keeps watching holds the newest state. */
/** @eventuallyAlways */
export const settlesOnTheNewestState = () =>
  !subscribed() || !stateIsRegistered || lastRevision === version;

/** A watcher is told when the state it watches is taken away. */
export const toldWhenTakenAway = () =>
  stateIsRegistered || !watchingWhenTakenAway || toldItWasTakenAway;

/** Every event a watching client's filter admits reaches it. */
export const noEventLost = () => gotEvents >= owedEvents;

/** A filter admits no event outside it: once the client asked for "tool", no "turn" event arrives. */
export const filterHolds = () =>
  framesAtFiltered < 0 ||
  outbox.slice(framesAtFiltered).every((tag) => tag !== "event:turn:end");

/** eventTo answers true exactly when the frame was delivered. */
export const eventToAnswersWhatItDid = () =>
  lastEventTo === null || lastEventTo === lastEventToAdmitted;

/** Nothing but hello, pong, state and event frames reaches this client. */
export const onlyExpectedFrames = () =>
  outbox.every((tag) => /^(hello|pong|state|event):/u.test(tag));

// The first two variables of the socket's first frame: hello, then whatever came.
export const helloIsFirst = () => outbox[0] === "hello:";

// `timers` holds functions, which the search cannot compare: the view keeps how many are pending.
/** @view */
export const view = () => ({
  outbox,
  version,
  clock,
  pending: timers.length,
  steps,
  closed,
  framesAtClose,
  framesAtUnsubscribe,
  framesAtFiltered,
  holdsBaseline,
  snapshots,
  snapshotsWhileHolding,
  lastRevision,
  stateIsRegistered,
  watchingWhenTakenAway,
  toldItWasTakenAway,
  owedEvents,
  gotEvents,
  lastEventTo,
  lastEventToAdmitted,
});
