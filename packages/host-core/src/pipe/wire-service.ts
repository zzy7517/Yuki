/*
 * object instead of a service, the same rules.
 *
 * A module registers what its target can be asked to do and what it shows, pushes its state
 * when it moved, and emits events; the pipe delivers. So a module never sees a socket, and the
 * pipe never learns a feature name.
 *
 * Before `attachSink` is called (the port is not open yet), pushes go nowhere: the honest
 * behaviour for a host that has not started serving.
 */
import {
  type EventFrame,
  type OpDescriptor,
  type ServerFrame,
  type StateSnapshot,
  TARGET_MISSING,
} from "@yuki/client-wire-proto";
import {
  type DispatchOutcome,
  type OpContext,
  type OpHandler,
  type OpMeta,
  type StateProjector,
  type TargetRegistry,
  createTargetRegistry,
} from "./registry";
import { type EventRing, createEventRing, matchesFilter } from "./ring";
import { type StateSender, createStateSender } from "./state-sender";

import { BACKGROUND_INTERVAL_MS, FramePacer } from "./pacer";

/**
 * Where a decided frame goes. `socketId` means "this one client"; `target` alone means "whoever
 * is subscribed to that target" — and the pipe is what turns those into sockets.
 */
type FrameSink = (addressed: {
  frame: ServerFrame;
  socketId?: number;
  target?: string;
}) => void;

export interface WireOptions {
  /** Diagnostics. */
  warn?: ((message: string) => void) | undefined;
  /** Whether subscribing to a target with no registered state warns (default true). */
  warnOnMissingState?: boolean | undefined;
  /** The wire budget, in bytes per second. A frame of N bytes buys `N / this` ms of quiet. */
  targetBytesPerSecond?: number | undefined;
  /** The floor between frames for a target. */
  backgroundIntervalMs?: number | undefined;
  /** The clock and the timers the frame budget runs on; a test passes its own. */
  now?: (() => number) | undefined;
  schedule?:
    | ((run: () => void, ms: number) => ReturnType<typeof setTimeout>)
    | undefined;
  unschedule?: ((timer: ReturnType<typeof setTimeout>) => void) | undefined;
}

export interface Wire {
  /** Which published streams still have consumers. */
  watcherCount: StateSender["watcherCount"];
  /** Replace the advertised operation catalog after a dynamic registration settles. */
  publishOperations: () => void;
  /** Register one action a target can be asked to perform. */
  handle: (
    target: string,
    action: string,
    handler: OpHandler,
    meta?: OpMeta,
  ) => () => void;
  /** Register a target's state; what it returns takes the state away. */
  stateOf: (target: string, projector: StateProjector) => () => void;
  /** Say that a target's state moved; the frame goes out when the budget allows one. */
  push: (target: string) => void;
  /** Say that a target's state moved because someone just did something: the frame goes now. */
  pushNow: (target: string) => void;
  /** An event on a target. `retain` false keeps it out of the target's ring: a high-volume
      event whose catch-up another path already answers (a terminal's output, which attach
      replays) must not pin megabytes per target and re-send them to every subscriber. */
  event: (
    target: string,
    name: string,
    data: unknown,
    retain?: boolean,
  ) => void;
  /** Deliver a non-retained event directly to one subscribed socket (returns true if sent). */
  eventTo: (
    socketId: number,
    target: string,
    name: string,
    data: unknown,
  ) => boolean;
  /** Subscribe to socket disconnect notifications (e.g. cleanup of reverse nodes / viewers). */
  onSocketDrop: (handler: (socketId: number) => void) => () => void;
  subscribe: (
    socketId: number,
    target: string,
    filter?: string,
    compact?: boolean,
  ) => void;
}

/** Only the transport and its lifecycle owner can inspect subscriptions or dispatch raw frames. */
export interface WireTransport extends Wire {
  eagerTargets: TargetRegistry["eagerTargets"];
  watches: StateSender["watches"];
  filterOf: StateSender["filterOf"];
  descriptors: () => OpDescriptor[];
  snapshot: (target: string) => StateSnapshot | undefined;
  unsubscribe: (socketId: number, target: string) => void;
  dispatch: (
    call: Parameters<TargetRegistry["dispatch"]>[0],
    context: OpContext,
  ) => Promise<DispatchOutcome>;
  /** Whether the op asked not to be kept in line with the other calls of its connection. */
  isUnordered: (target: string, action: string) => boolean;
  /** Send a frame to every connected client. */
  broadcast: (frame: ServerFrame) => void;
  attachSink: (sink: FrameSink | undefined) => void;
  /** Forget a socket: its subscriptions and its pacers. */
  dropSocket: (socketId: number) => void;
  /** The events a target has sent lately: what a client that just attached is owed. */
  ringOf: (target: string, filter?: string) => EventFrame[];
  /** Forget every timer (a test that is done, a host that is closing). */
  dispose: () => void;
}

export function createWire(options: WireOptions = {}): WireTransport {
  const warn = options.warn ?? (() => undefined);
  const registry = createTargetRegistry();
  const state = createStateSender({
    snapshot: (target, compact) => registry.snapshot(target, compact),
    warn,
    ...(options.warnOnMissingState === undefined
      ? {}
      : { warnOnMissingState: options.warnOnMissingState }),
  });
  let sink: FrameSink | undefined;
  /** One ring per target: the events it sent, so a late subscriber can catch up. */
  const rings = new Map<string, EventRing>();
  const ringFor = (target: string): EventRing => {
    const existing = rings.get(target);
    if (existing !== undefined) {
      return existing;
    }
    const created = createEventRing();
    rings.set(target, created);
    return created;
  };
  /** One pacer per socket per target: pacing is per subscriber, because floors are. */
  const pacers = new Map<string, FramePacer>();
  const pacerKey = (socketId: number, target: string): string =>
    `${socketId}\u0000${target}`;
  const floorFor = (): number =>
    options.backgroundIntervalMs ?? BACKGROUND_INTERVAL_MS;
  const pacerFor = (socketId: number, target: string): FramePacer => {
    const key = pacerKey(socketId, target);
    const existing = pacers.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const pacer = new FramePacer({
      minIntervalMs: () => floorFor(),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
      ...(options.unschedule === undefined
        ? {}
        : { unschedule: options.unschedule }),
      ...(options.targetBytesPerSecond === undefined
        ? {}
        : { targetBytesPerSecond: options.targetBytesPerSecond }),
      next: () => {
        const owed = state.pending(socketId, target);
        if (owed === undefined) {
          return undefined;
        }
        return {
          frame: owed.frame,
          bytes: JSON.stringify(owed.frame).length,
          commit: owed.commit,
        };
      },
      deliver: (frame) => sink?.({ frame, socketId, target }),
    });
    pacers.set(key, pacer);
    return pacer;
  };
  const forgetPacers = (socketId: number): void => {
    for (const [key, pacer] of pacers) {
      if (!key.startsWith(`${socketId}\u0000`)) {
        continue;
      }
      pacer.dispose();
      pacers.delete(key);
    }
  };

  /** The answer to a subscriber of a target that is not there (see `TARGET_MISSING`). */
  const missing = (socketId: number, target: string): void => {
    const frame: EventFrame = {
      type: "event",
      target,
      name: TARGET_MISSING,
      data: null,
    };
    sink?.({ frame, socketId, target });
  };

  /** Strictly increasing per target: the time, or one past the last when two come in a millisecond. */
  const lastAt = new Map<string, number>();
  /** Registered disconnect observers fired whenever `dropSocket` cleans up a client socket. */
  const dropListeners = new Set<(socketId: number) => void>();
  const wire: WireTransport = {
    watcherCount: state.watcherCount,
    watches: state.watches,
    filterOf: state.filterOf,
    eagerTargets: registry.eagerTargets,
    publishOperations: () => {
      sink?.({ frame: { type: "ops", ops: registry.descriptors() } });
    },
    attachSink: (next) => {
      sink = next;
    },
    handle: (target, action, handler, meta) =>
      registry.handle(target, action, handler, meta),
    stateOf: (target, projector) => {
      const off = registry.state(target, projector);
      return () => {
        off();
        // Taken away while someone was watching: they are told, not left with the last state.
        if (registry.hasState(target)) {
          return;
        }
        rings.delete(target);
        lastAt.delete(target);
        state.resetTarget(target);
        for (const watcher of state.watchersOf(target)) {
          missing(watcher.socketId, target);
        }
      };
    },
    // A push does not send: it marks. The frame that goes out is the newest state at the
    // moment each subscriber's floor allows one, which is what bounds the wire instead of the
    // session's length (see pacer.ts).
    push: (target) => {
      state.forEachSubscriber(target, (socketId) => {
        pacerFor(socketId, target).mark();
      });
    },
    pushNow: (target) => {
      state.forEachSubscriber(target, (socketId) => {
        pacerFor(socketId, target).flush();
      });
    },
    event: (target, name, data, retain = true) => {
      // Strictly increasing per target: the time, or one past the last when two come in a
      // millisecond.
      const at = Math.max(Date.now(), (lastAt.get(target) ?? 0) + 1);
      lastAt.set(target, at);
      const frame: EventFrame = { type: "event", target, name, data, at };
      // The ring keeps the event whether or not anyone is listening — an event is a fact that
      // happened — unless the sender opted out: a high-volume event whose catch-up another
      // path already answers must not pin megabytes per target.
      if (retain) {
        ringFor(target).push(frame);
      }
      for (const watcher of state.watchersOf(target)) {
        if (!matchesFilter(name, watcher.filter)) {
          continue;
        }
        sink?.({ frame, target, socketId: watcher.socketId });
      }
    },
    eventTo: (socketId, target, name, data) => {
      if (!state.watches(socketId, target)) {
        return false;
      }
      if (!matchesFilter(name, state.filterOf(socketId, target))) {
        return false;
      }
      const at = Math.max(Date.now(), (lastAt.get(target) ?? 0) + 1);
      lastAt.set(target, at);
      const frame: EventFrame = { type: "event", target, name, data, at };
      sink?.({ frame, target, socketId });
      return true;
    },
    onSocketDrop: (handler) => {
      dropListeners.add(handler);
      return () => {
        dropListeners.delete(handler);
      };
    },
    ringOf: (target, filter) => ringFor(target).tail(filter),
    descriptors: () => registry.descriptors(),
    snapshot: (target) => registry.snapshot(target),
    // Subscribing is one path for everybody — a real socket, a test with a made-up id: the
    // sender decides what is owed, and the pipe is told where to put it.
    subscribe: (socketId, target, filter, compact) => {
      // Asking again, the same way, is idempotent: no second snapshot, and no second replay of
      // the ring. A *changed* filter is a different question and does re-replay.
      const replay =
        !state.watches(socketId, target) ||
        state.filterOf(socketId, target) !== filter;
      // A client that holds nothing gets the snapshot *now*: there is no floor to respect when
      // the alternative is an empty panel. It still counts against the budget, so a client that
      // just arrived does not immediately collect a burst behind it.
      for (const owed of state.subscribe(socketId, target, filter, compact)) {
        sink?.({ frame: owed, socketId, target });
        pacerFor(socketId, target).spent(JSON.stringify(owed).length);
      }
      if (!registry.hasState(target)) {
        missing(socketId, target);
        return;
      }
      // Then the ring: what this target did before the client arrived.
      if (!replay) {
        return;
      }
      for (const frame of ringFor(target).tail(filter)) {
        sink?.({ frame, socketId, target });
      }
    },
    unsubscribe: (socketId, target) => {
      state.unsubscribe(socketId, target);
      pacers.get(pacerKey(socketId, target))?.dispose();
      pacers.delete(pacerKey(socketId, target));
    },
    dispatch: (call, opContext) => registry.dispatch(call, opContext),
    isUnordered: (target, action) => registry.isUnordered(target, action),
    broadcast: (frame) => {
      sink?.({ frame });
    },
    // A dropped socket takes its pacers with it: a timer holding a socket id nobody has any
    // more is a frame delivered to nowhere, on a schedule.
    dropSocket: (socketId) => {
      state.drop(socketId);
      forgetPacers(socketId);
      for (const listener of [...dropListeners]) {
        try {
          listener(socketId);
        } catch (error) {
          warn(
            `[pipe] socket drop listener failed for ${String(socketId)}: ${String(error)}`,
          );
        }
      }
    },
    dispose: () => {
      for (const pacer of pacers.values()) {
        pacer.dispose();
      }
      pacers.clear();
      dropListeners.clear();
    },
  };
  return wire;
}
