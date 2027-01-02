// The client half of the pipe protocol (@yuki/client-wire-proto), shared by the web page, the TUI
// and the phone app. Each of them only says how a socket is opened and where the state is kept
// (zustand for the page and the TUI, signals on the phone); the rules are here, once.
//
// - `hello` (the first frame, again after every reconnect): the ops, the mounted plugins and the
//   state of the eager targets, so a client draws before it asks for anything.
// - `state`: a target's sections, whole (a snapshot) or only those whose revision moved (a patch).
//   A client receives pushes for the targets it subscribed to, nothing else; eager targets are
//   merely included in `hello`.
// - `reply`: settles the call that asked. `event`: something happened on a target (ephemeral).
//
// Nothing polls: state arrives because it moved. A dropped connection is retried with a doubling
// pause by default. The new socket starts from nothing, so every target that still has users is
// subscribed again (the host answers with a full snapshot) and every call whose reply can no
// longer arrive is rejected, never sent again.
//
// A connection can also die without closing (the network went away quietly, the computer slept):
// to a host that says `heartbeat` in its hello the wire sends a `ping` now and then, and one that
// stays unanswered counts as a drop. An older host is never pinged, so its silence means nothing.
// An attempt that never gets its hello (the handshake went into a void) is given up on too.
// `wake` is for the moments a client knows the network may be back (the app returned to the
// foreground, the system reported it online): retry now, or check the connection that looks open.

import { incoming } from "./frames";
import { WireError } from "./wire-error";
import {
  type CallFrame,
  type ClientFrame,
  type StatePatch,
  type StateSnapshot,
  clientHello,
  PROTOCOL_VERSION,
  TARGET_MISSING,
} from "@yuki/client-wire-proto";
import type {
  HelloFrame,
  ServerFrame,
  MountedPlugin,
} from "@yuki/client-contracts";

export { WireError } from "./wire-error";

/** What the client holds for one target. */
interface TargetState {
  sections: Record<string, unknown>;
  revisions: Record<string, string>;
  /**
   * 0: the copy is not being kept up to date (it came with `hello`, or its last user has left).
   * Above 0: the copy last came from the state frames of a subscription that is still held. It
   * follows the host while the connection is open; between a drop and the next `hello` it may
   * lag behind the host.
   */
  version: number;
}

/**
 * `connecting`: the first attempt. `open`: the host said hello. `reconnecting`: the connection
 * dropped (or the first attempt failed) and another one is coming.
 */
type WireStatus = "connecting" | "open" | "reconnecting" | "incompatible";

export interface WireState {
  status: WireStatus;
  /** `hello.ops`: the name of everything callable, `target.action`. */
  ops: string[];
  /** `hello.mounted`: every plugin the host has, or the error that stopped it. */
  mounted: MountedPlugin[];
  /** Per target: what the client holds. Only targets with users, and the eager ones. */
  targets: Record<string, TargetState>;
  /**
   * The targets the host answered `target:missing` for: nothing is registered under the name (or
   * it was taken away while watched). Cleared when state arrives for it, and by a new connection.
   */
  missing: Record<string, true>;
  /** The last frame the host could not read at all. */
  error: string | undefined;
}

export function initialWireState(): WireState {
  return {
    status: "connecting",
    ops: [],
    mounted: [],
    targets: {},
    missing: {},
    error: undefined,
  };
}

/** Where a wire keeps its state. zustand's `StoreApi<WireState>` is one. */
interface WireStore {
  getState: () => WireState;
  setState: (
    update: Partial<WireState> | ((state: WireState) => Partial<WireState>),
  ) => void;
}

export interface WireEvent {
  name: string;
  data: unknown;
}

/** What a socket tells the wire. */
export interface WireSocketEvents {
  /** Transport authentication completed. The client can now negotiate its protocol. */
  open: () => void;
  message: (text: string) => void;
  /** The socket is gone, whether it ever opened or not. Once. */
  close: () => void;
}

/** One socket, as the wire drives it. */
export interface WireSocket {
  send: (text: string) => void;
  close: () => void;
}

/** What the owner of a wire is told about its connection, beyond the store. */
interface WireObserver {
  /** There is no compatible business connection until the user upgrades or retries. */
  incompatible?: () => void;
  /** The host said hello: a connection is up. */
  hello?: () => void;
  /** A socket closed without a hello: the attempt failed (refused, or not let in). */
  attemptFailed?: () => void;
  /** A connection that had said hello dropped. */
  dropped?: () => void;
}

export interface WireOptions<Store extends WireStore = WireStore> {
  /** Open a socket that reports to `events`. It may fail by calling `close`. */
  open: (events: WireSocketEvents) => WireSocket;
  store: Store;
  /** Fixed for all readers of the same target, including after reconnect. */
  compactState?: (target: string) => boolean;
  /** How long a call waits for its reply. */
  callTimeoutMs?: number;
  /** The pause before the first retry, doubling up to `maxRetryMs`. */
  initialRetryMs?: number;
  maxRetryMs?: number;
  /** Override the doubling pause. Retry zero follows a hello or an explicit retry. */
  retryDelayMs?: (retry: number) => number;
  /** How often a host that answers pings is pinged. */
  heartbeatMs?: number;
  /**
   * How long a ping may go unanswered (nothing at all arriving) before the connection counts as
   * dropped; also how long a new socket may take to say hello before the attempt counts as failed.
   */
  heartbeatTimeoutMs?: number;
  /** Initial dial and hello only. A long SSH startup must not delay ping failure detection. */
  handshakeTimeoutMs?: number;
  observer?: WireObserver;
}

/** How often a connection is checked, and how long an answer may take. */
const HEARTBEAT_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;

/** The part of a WebSocket (the browser's or Bun's) the wire uses; tests supply their own. */
export interface WebSocketLike {
  addEventListener: (
    type: "open" | "message" | "close" | "error",
    listener: (event: { data?: unknown }) => void,
  ) => void;
  send: (data: string) => void;
  close: () => void;
}

/** Drive a WebSocket: text frames are messages, and an error always ends in a close. */
export function fromWebSocket(
  socket: WebSocketLike,
  events: WireSocketEvents,
): WireSocket {
  socket.addEventListener("open", () => {
    events.open();
  });
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      events.message(event.data);
    }
  });
  socket.addEventListener("close", () => {
    events.close();
  });
  // A close always follows; closing again makes sure it does.
  socket.addEventListener("error", () => {
    socket.close();
  });
  return socket;
}

/** The part of a page (`window`, `document`) `wakeOnPageEvents` listens to. */
interface PageEventSource {
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

/**
 * Wake a wire when a browser page says the network may be back: it became visible again, or the
 * browser went online. Returns what stops listening.
 */
export function wakeOnPageEvents(
  wire: Pick<Wire, "wake">,
  page: {
    window: PageEventSource;
    document: PageEventSource & { visibilityState: string };
  },
): () => void {
  const visible = (): void => {
    if (page.document.visibilityState === "visible") {
      wire.wake();
    }
  };
  const online = (): void => {
    wire.wake();
  };
  page.document.addEventListener("visibilitychange", visible);
  page.window.addEventListener("online", online);
  return () => {
    page.document.removeEventListener("visibilitychange", visible);
    page.window.removeEventListener("online", online);
  };
}

/**
 * Fold a state frame into what the client holds for its target.
 *
 * A snapshot replaces everything. A patch carries the sections whose revision moved and every
 * current revision: a section absent from the revisions is gone (its plugin unloaded), one absent
 * from the sections is unchanged and keeps its identity, which is what lets a view skip it.
 * A patch for a target the client holds nothing for is dropped: it is a frame that was in flight
 * when the last user unsubscribed, and there is nothing to apply it to.
 */
function applyState(
  previous: TargetState | undefined,
  frame: { version: number; snapshot?: StateSnapshot; patch?: StatePatch },
): TargetState | undefined {
  if (frame.snapshot !== undefined) {
    return {
      sections: { ...frame.snapshot.sections },
      revisions: { ...frame.snapshot.revisions },
      version: frame.version,
    };
  }
  if (
    frame.patch === undefined ||
    previous === undefined ||
    previous.version <= 0
  ) {
    return undefined;
  }
  const sections: Record<string, unknown> = {};
  for (const name of Object.keys(frame.patch.revisions)) {
    if (Object.hasOwn(frame.patch.sections, name)) {
      sections[name] = frame.patch.sections[name];
    } else if (Object.hasOwn(previous.sections, name)) {
      sections[name] = previous.sections[name];
    } else {
      sections[name] = undefined;
    }
  }
  return {
    sections,
    revisions: { ...frame.patch.revisions },
    version: frame.version,
  };
}

export interface WireCallOptions {
  timeoutMs?: number;
  /** A synchronous host operation can hold the same event loop that answers pings. */
  blocksHeartbeat?: boolean;
}

interface Pending {
  blockingUntil?: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One host's `/ws`, kept open across drops until `close`. Call `connect` once to begin. */
export class Wire<Store extends WireStore = WireStore> {
  readonly store: Store;
  private readonly openSocket: (events: WireSocketEvents) => WireSocket;
  private readonly callTimeoutMs: number;
  private readonly retryDelayMs: (retry: number) => number;
  private readonly observer: WireObserver;
  private socket: WireSocket | undefined;
  /** Only one negotiation per authenticated socket. */
  private offered = false;
  /** Whether the current socket got its hello. */
  private greeted = false;
  private retries = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly heartbeatMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  /** Whether the current socket's host answers pings (its hello said so). */
  private heartbeat = false;
  /** The next ping. */
  private beatTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set while a ping waits for something, anything, to arrive. */
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private deadlineAt = 0;
  private closed = false;
  private requests = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly compactState: WireOptions["compactState"];
  /** Per target: how many users want it. The socket is subscribed while this is above zero. */
  private readonly users = new Map<string, number>();
  /** The targets `hello` carried state for: kept when their last user leaves. */
  private eager = new Set<string>();
  private readonly listeners = new Map<
    string,
    Set<(event: WireEvent) => void>
  >();

  constructor(options: WireOptions<Store>) {
    this.store = options.store;
    this.compactState = options.compactState;
    this.openSocket = options.open;
    this.callTimeoutMs = options.callTimeoutMs ?? 30_000;
    const initial = options.initialRetryMs ?? 500;
    const max = options.maxRetryMs ?? 10_000;
    this.retryDelayMs =
      options.retryDelayMs ??
      ((retry): number =>
        retry === 0 || initial === 0
          ? initial
          : Math.min(initial * 2 ** retry, max));
    this.heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    this.heartbeatTimeoutMs =
      options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS;
    this.handshakeTimeoutMs =
      options.handshakeTimeoutMs ?? this.heartbeatTimeoutMs;
    this.observer = options.observer ?? {};
  }

  /** Open the connection; it keeps itself open from here on, until `close`. */
  connect(): void {
    if (this.closed || this.socket !== undefined) {
      return;
    }
    this.greeted = false;
    // Native transports can report open, messages and close inside the factory.
    // Preserve their exact order without referencing a socket that has not been returned.
    const events: (() => void)[] = [];
    const binding: { socket?: WireSocket } = {};
    const dispatch = (event: () => void): void => {
      if (binding.socket === undefined) {
        events.push(event);
      } else if (this.socket === binding.socket) {
        event();
      }
    };
    const socket = this.openSocket({
      open: () => {
        dispatch(() => {
          this.opened();
        });
      },
      message: (text) => {
        dispatch(() => {
          this.receive(text);
        });
      },
      close: () => {
        dispatch(() => {
          this.lost();
        });
      },
    });
    binding.socket = socket;
    this.socket = socket;
    this.expect(socket, this.handshakeTimeoutMs);
    for (const event of events) {
      dispatch(event);
    }
    events.length = 0;
  }

  /** Cancel a queued retry without losing subscriptions or closing a live socket. */
  pauseRetries(): boolean {
    if (this.retryTimer === undefined) {
      return false;
    }
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    return true;
  }

  /** Try again now instead of waiting out the pause. */
  retryNow(): void {
    if (this.closed || this.socket !== undefined) {
      return;
    }
    this.pauseRetries();
    this.retries = 0;
    this.connect();
  }

  /**
   * The network may be back: the app came to the foreground, or the system said it is online.
   * Without a connection, retry now instead of waiting out the pause; with one that looks open,
   * ping it at once. A shorter timeout only applies to this socket, including a handshake
   * already in progress. Repeated notifications never buy an unresponsive socket more time.
   */
  wake(timeoutMs?: number): void {
    if (this.closed) {
      return;
    }
    if (this.socket === undefined) {
      this.retryNow();
      return;
    }
    if (this.greeted) {
      this.beat();
    }
    if (
      timeoutMs !== undefined &&
      this.deadline !== undefined &&
      Date.now() + timeoutMs < this.deadlineAt
    ) {
      this.expect(this.socket, timeoutMs);
    }
  }

  /** Stop for good: no more retries, and every waiting call is rejected. */
  close(): void {
    this.closed = true;
    this.pauseRetries();
    this.stopHeartbeat();
    const socket = this.socket;
    this.socket = undefined;
    this.offered = false;
    this.greeted = false;
    this.rejectPending("connection closed");
    socket?.close();
  }

  /** Whether the host registered `target.action` (as of the last hello or ops refresh). */
  can(op: string): boolean {
    return this.store.getState().ops.includes(op);
  }

  /**
   * Call `target.action` and wait for the reply. Rejects with the host's own message; a call made
   * without a connection rejects at once instead of waiting for one that may never come, and one
   * the connection dropped under rejects too: a retry would be a second try at something that
   * may have happened.
   */
  async call(
    target: string,
    action: string,
    args?: unknown,
    options: WireCallOptions = {},
  ): Promise<unknown> {
    const socket = this.socket;
    if (socket === undefined || !this.greeted) {
      throw new WireError("disconnected", "not connected");
    }
    this.requests += 1;
    const requestId = `c${this.requests}`;
    const frame: CallFrame = {
      op: "call",
      target,
      action,
      requestId,
      ...(args === undefined ? {} : { args }),
    };
    const timeoutMs = options.timeoutMs ?? this.callTimeoutMs;
    const result = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new WireError("timeout", `${target}.${action} timed out`));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve,
        reject,
        timer,
        ...(options.blocksHeartbeat === true
          ? { blockingUntil: Date.now() + timeoutMs }
          : {}),
      });
      try {
        socket.send(JSON.stringify(frame));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(
          new WireError(
            "disconnected",
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    });
    return result;
  }

  /**
   * Want a target's state. The first user subscribes on the socket; the last one to leave
   * unsubscribes, and the target's state goes with it (unless `hello` carried it: eager targets
   * stay, no longer followed, and the next subscription replaces them with a snapshot). The
   * returned function releases this user, once.
   */
  subscribe(target: string): () => void {
    if (this.closed) {
      return () => {};
    }
    const count = this.users.get(target) ?? 0;
    this.users.set(target, count + 1);
    if (count === 0) {
      this.requestState(target);
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const left = (this.users.get(target) ?? 1) - 1;
      if (left > 0) {
        this.users.set(target, left);
        return;
      }
      this.users.delete(target);
      this.send({ op: "unsubscribe", target });
      if (this.eager.has(target)) {
        this.store.setState((state) => {
          const held = state.targets[target];
          if (held === undefined) {
            return {};
          }
          return {
            targets: { ...state.targets, [target]: { ...held, version: 0 } },
          };
        });
        return;
      }
      this.store.setState((state) => {
        const { [target]: _released, ...targets } = state.targets;
        const { [target]: _answered, ...missing } = state.missing;
        return { targets, missing };
      });
    };
  }

  /** Listen to what a target says happened. Only the targets subscribed to send events. */
  onEvent(target: string, listener: (event: WireEvent) => void): () => void {
    const listening = this.listeners.get(target) ?? new Set();
    listening.add(listener);
    this.listeners.set(target, listening);
    return () => {
      listening.delete(listener);
      if (listening.size === 0) {
        this.listeners.delete(target);
      }
    };
  }

  private requestState(target: string): void {
    this.send({
      op: "subscribe",
      target,
      ...(this.compactState?.(target) === true ? { compact: true } : {}),
    });
  }

  private send(frame: ClientFrame): void {
    if (this.greeted) {
      this.socket?.send(JSON.stringify(frame));
    }
  }

  private opened(): void {
    const socket = this.socket;
    if (this.offered || !socket) {
      return;
    }
    this.offered = true;
    try {
      socket.send(clientHello());
    } catch {
      if (this.socket === socket) {
        this.lost();
      }
      socket.close();
    }
  }

  private incompatible(): void {
    this.close();
    this.store.setState({
      ...initialWireState(),
      status: "incompatible",
      error: "protocol_mismatch",
    });
    this.observer.incompatible?.();
  }

  private receive(text: string): void {
    // Once greeted, anything at all is an answer: the connection is alive.
    // Before hello, keep the handshake deadline armed until a valid hello arrives.
    if (this.greeted) {
      clearTimeout(this.deadline);
      this.deadline = undefined;
    }
    const frame = incoming(text);
    if (frame === null) {
      return;
    }
    if (
      frame === "invalid-hello" ||
      (frame.type === "error" && frame.code === "protocol_mismatch")
    ) {
      this.incompatible();
      return;
    }
    if (frame.type === "hello") {
      if (
        !this.offered ||
        frame.protocolVersion !== PROTOCOL_VERSION ||
        this.greeted
      ) {
        this.incompatible();
        return;
      }
      clearTimeout(this.deadline);
      this.deadline = undefined;
      this.hello(frame);
      return;
    }
    if (!this.greeted) {
      return;
    }
    switch (frame.type) {
      case "ops":
        this.store.setState({ ops: frame.ops.map((op) => op.name) });
        return;
      case "state":
        this.state(frame);
        return;
      case "event": {
        if (frame.name === TARGET_MISSING) {
          this.store.setState((state) => ({
            missing: { ...state.missing, [frame.target]: true },
          }));
          return;
        }
        const listeners = this.listeners.get(frame.target);
        if (!listeners) {
          return;
        }
        // Take a snapshot. A callback may subscribe or dispose another listener.
        const snapshot = [...listeners];
        for (const listener of snapshot) {
          listener({ name: frame.name, data: frame.data });
        }
        return;
      }
      case "reply":
        this.reply(frame);
        return;
      case "error":
        this.store.setState({ error: frame.message });
        break;
      case "pong":
        break;
    }
  }

  private hello(frame: HelloFrame): void {
    this.greeted = true;
    this.retries = 0;
    this.eager = new Set(Object.keys(frame.state));
    const held = this.store.getState().targets;
    const targets: Record<string, TargetState> = {};
    // What somebody still reads stays on screen until its new snapshot lands.
    for (const target of this.users.keys()) {
      const previous = Object.hasOwn(held, target) ? held[target] : undefined;
      if (previous !== undefined) {
        targets[target] = previous;
      }
    }
    for (const [target, snapshot] of Object.entries(frame.state)) {
      targets[target] = {
        sections: { ...snapshot.sections },
        revisions: { ...snapshot.revisions },
        version: 0,
      };
    }
    const previousUsers = [...this.users.keys()];
    this.store.setState({
      status: "open",
      ops: frame.ops.map((op) => op.name),
      mounted: frame.mounted,
      targets,
      missing: {},
      error: undefined,
    });
    // Listeners may add or release subscriptions synchronously as the store opens.
    if (this.closed || !this.socket) {
      return;
    }
    for (const target of previousUsers) {
      if (this.users.has(target)) {
        this.requestState(target);
      }
    }
    this.heartbeat = frame.heartbeat === true;
    this.scheduleBeat();
    this.observer.hello?.();
  }

  private state(frame: Extract<ServerFrame, { type: "state" }>): void {
    // A frame that was in flight when the last user left has nowhere to go.
    if (!this.users.has(frame.target)) {
      return;
    }
    const currentTargets = this.store.getState().targets;
    const previous = Object.hasOwn(currentTargets, frame.target)
      ? currentTargets[frame.target]
      : undefined;
    const next = applyState(previous, frame);
    if (next === undefined) {
      return;
    }
    this.store.setState((state) => {
      const targets = { ...state.targets, [frame.target]: next };
      // Keep `missing` as it was unless this target was in it, so what reads it is not redrawn.
      if (!Object.hasOwn(state.missing, frame.target)) {
        return { targets };
      }
      const { [frame.target]: _found, ...missing } = state.missing;
      return { targets, missing };
    });
  }

  private reply(frame: Extract<ServerFrame, { type: "reply" }>): void {
    const waiter = this.pending.get(frame.requestId);
    if (waiter === undefined) {
      return;
    }
    this.pending.delete(frame.requestId);
    clearTimeout(waiter.timer);
    if (frame.ok) {
      waiter.resolve(frame.result);
    } else {
      waiter.reject(new WireError("server", frame.error, frame.problem));
    }
  }

  private rejectPending(message: string): void {
    for (const [requestId, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new WireError("disconnected", message));
      this.pending.delete(requestId);
    }
  }

  private scheduleBeat(): void {
    clearTimeout(this.beatTimer);
    this.beatTimer = undefined;
    if (!this.heartbeat) {
      return;
    }
    this.beatTimer = setTimeout(() => {
      this.beatTimer = undefined;
      this.beat();
    }, this.heartbeatMs);
  }

  /** Ping, and count the connection as dropped if nothing arrives in time. */
  private beat(): void {
    const socket = this.socket;
    if (socket === undefined || !this.heartbeat) {
      return;
    }
    this.scheduleBeat();
    if (this.deadline !== undefined) {
      return;
    }
    // A ping queued behind a blocking call cannot run first. Use the
    // earliest such deadline once. Later calls cannot keep a dead socket open.
    let until = Infinity;
    for (const call of this.pending.values()) {
      if (call.blockingUntil !== undefined) {
        until = Math.min(until, call.blockingUntil);
      }
    }
    this.expect(
      socket,
      until === Infinity
        ? this.heartbeatTimeoutMs
        : Math.max(this.heartbeatTimeoutMs, until - Date.now()),
    );
    try {
      const frame: ClientFrame = { op: "ping" };
      socket.send(JSON.stringify(frame));
    } catch {
      // A socket that cannot send is no better than one nobody answers: the deadline decides.
    }
  }

  /** Unless something arrives on `socket` in time, count it as gone. */
  private expect(
    socket: WireSocket,
    timeoutMs = this.heartbeatTimeoutMs,
  ): void {
    clearTimeout(this.deadline);
    this.deadlineAt = Date.now() + timeoutMs;
    this.deadline = setTimeout(() => {
      this.deadline = undefined;
      if (this.socket !== socket) {
        return;
      }
      // Stop listening to it first: a socket whose peer is gone may take long to report its close.
      this.lost();
      socket.close();
    }, timeoutMs);
  }

  private stopHeartbeat(): void {
    this.heartbeat = false;
    clearTimeout(this.beatTimer);
    this.beatTimer = undefined;
    clearTimeout(this.deadline);
    this.deadline = undefined;
  }

  private lost(): void {
    const greeted = this.greeted;
    this.stopHeartbeat();
    this.socket = undefined;
    this.offered = false;
    this.greeted = false;
    this.rejectPending("connection closed");
    this.store.setState({ status: "reconnecting" });
    if (this.closed) {
      return;
    }
    const delay = this.retryDelayMs(this.retries++);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect();
    }, delay);
    if (greeted) {
      this.observer.dropped?.();
    } else {
      this.observer.attemptFailed?.();
    }
  }
}
