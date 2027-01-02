/**
 * The pipe protocol (SERVER-REFACTOR.md §3).
 *
 * This package is the *client's* view of the wire, and the server is a pipe: it carries
 * calls in, and replies, state and events out. There is deliberately no op vocabulary
 * here — no `prompt`, no `session.pin`, no "built-in" anything. What can be called is
 * whatever the running server registered, and `hello` says exactly that.
 *
 * The whole protocol is six frames in and seven out:
 *
 * ```
 * in : hello { protocolVersion }
 *      call { target, action, args?, requestId? }   subscribe | unsubscribe { target }   native
 *      ping                                         (is anybody there?)
 * out: hello { protocolVersion, ops, mounted, state, heartbeat? }    reply { requestId, ok, result|error }
 *      state { target, version, snapshot|patch }    event { target, name, data }
 *      error { message }                            (a frame that cannot be read at all)
 *      pong                                         (the answer to a ping, at once)
 *      ops { ops }                                  (full replacement after a registry change)
 * ```
 *
 * Three things that used to be special are now the same thing as everything else:
 * the session list is the state of the `sessions` target, a session's view is the state
 * of `sessions.<id>`, and a plugin's panel is the state of whatever target it names —
 * `subscribe`, `state` frames and the diff below serve all of them. `queueRemove`'s
 * acknowledgement is a `reply`, not a message type.
 *
 * Type safety lives where the vocabulary lives: each registration declares a `schema`
 * and a `description`, `hello.ops` publishes them, and a client keeps its own types (or
 * generates them) against that. A client that calls something nobody registered gets
 * `reply { ok: false, error: "unknown op: sessions.promt" }` instead of a compile error —
 * the price of a server that knows no feature names, paid with a published contract.
 */
import { isRecord, parseJson } from "@yuki/json";

// ------------------------------------------------------------------- the client's side

/** Increment on incompatible changes to the client / host contract (ADR 0012). */
export const PROTOCOL_VERSION = 1;

export interface ClientHelloFrame {
  op: "hello";
  protocolVersion: number;
}

export function clientHello(): string {
  return JSON.stringify({
    op: "hello",
    protocolVersion: PROTOCOL_VERSION,
  } satisfies ClientHelloFrame);
}

/** One request. `requestId` is how the reply finds its way back; omitted means fire-and-forget. */
export interface CallFrame {
  op: "call";
  target: string;
  action: string;
  args?: unknown;
  requestId?: string;
}

/**
 * Subscribe to a target's state and events (idempotent).
 *
 * `filter` narrows the *events* a subscriber receives (a substring of the event name, so
 * `tool` catches the `tool:*` family). State is independent of this filter.
 */
interface SubscribeFrame {
  op: "subscribe";
  target: string;
  filter?: string;
  /** Request the target's compact state if supported. Older hosts send the full state. */
  compact?: boolean;
}

interface UnsubscribeFrame {
  op: "unsubscribe";
  target: string;
}

/**
 * The desktop shell closing the loop: a menu or tray item was clicked, or an update
 * changed state. The shell is a client like any other, so it has no separate channel —
 * it asks the pipe to fan one frame out.
 */
type NativeFrame =
  | { op: "native"; kind: "menu" | "tray"; action: string; data?: unknown }
  | { op: "native"; kind: "update"; action: string; data?: unknown };

/**
 * Is the connection still there? A socket whose peer vanished without a close (the network went
 * away quietly, the computer slept) looks open until TCP gives up, which can take minutes; a
 * `pong` coming back is the proof it is not. Only sent to a host whose `hello` says `heartbeat`:
 * an older one does not know the frame and would never answer.
 */
export interface PingFrame {
  op: "ping";
}

export type ClientFrame =
  | ClientHelloFrame
  | CallFrame
  | SubscribeFrame
  | UnsubscribeFrame
  | NativeFrame
  | PingFrame;

// ------------------------------------------------------------------- the server's side

/** What one registration publishes about itself. */
export interface OpDescriptor {
  /** `<target>.<action>`, the name a client calls. */
  name: string;
  target: string;
  action: string;
  description?: string | undefined;
  /** A JSON schema for `args`, when the owner declares one. */
  schema?: unknown;
}

/** One section of some target's state. */
export interface StateSnapshot {
  /** Every section, by name. Nothing here enumerates them. */
  sections: Record<string, unknown>;
  /** Per section: a cheap signature. Equal means that section did not change. */
  revisions: Record<string, string>;
}

/** The sections that changed, plus every revision the sender holds. */
export interface StatePatch {
  sections: Record<string, unknown>;
  revisions: Record<string, string>;
}

export interface HelloFrame<Mounted = unknown, Diagnostics = unknown> {
  type: "hello";
  protocolVersion: number;
  /** Everything callable right now, with the contract each owner declared. */
  ops: OpDescriptor[];
  /** Every plugin the server has, with its front-end descriptor or the error that stopped it. */
  mounted: Mounted[];
  /** The state of every eager target: a client that just connected can draw immediately. */
  state: Record<string, StateSnapshot>;
  /** What the prompt layer last reported, when the server has one (a panel reads it). */
  diagnostics?: Diagnostics | undefined;
  /** The server answers `ping` with `pong`. Absent from an older one, which a client must not ping. */
  heartbeat?: true | undefined;
}

interface ReplyFrame {
  type: "reply";
  requestId: string;
  ok: true;
  result?: unknown;
}

/** A failure the client translates: a stable code and the values its text needs. */
export interface ErrorProblem {
  code: string;
  params?: Record<string, string | number> | undefined;
}

export function isErrorProblem(value: unknown): value is ErrorProblem {
  if (!isRecord(value) || typeof value.code !== "string") {
    return false;
  }
  return (
    value.params === undefined ||
    (isRecord(value.params) &&
      Object.values(value.params).every(
        (param) => typeof param === "string" || typeof param === "number",
      ))
  );
}

interface ReplyErrorFrame {
  type: "reply";
  requestId: string;
  ok: false;
  /** The server's own words; for a failure with a `problem`, a diagnostic for logs. */
  error: string;
  problem?: ErrorProblem | undefined;
}

/** A target's state, whole or as a delta. */
interface StateFrame {
  type: "state";
  target: string;
  version: number;
  snapshot?: StateSnapshot;
  patch?: StatePatch;
}

/** Something happened on a target. Events are ephemeral: state is what a client keeps. */
export interface EventFrame {
  type: "event";
  target: string;
  name: string;
  data: unknown;
  /**
   * Event time in epoch milliseconds, strictly increasing for the lifetime of the target's
   * replay ring. Unregistering the target or restarting the host clears the ring and its
   * timestamp. A new registration can reuse a timestamp from the previous one.
   */
  at?: number;
}

/**
 * The event a target answers with when there is nothing behind its name: a subscription to a
 * target nobody registered (a task that was never made, a session that is gone), and a target
 * that was taken away while someone watched it. It carries no `at` and is not kept in the ring: it
 * is an answer to this subscriber, not something that happened. State for the target arriving
 * later (it was registered after all) supersedes it.
 */
export const TARGET_MISSING = "target:missing";

/** A frame the pipe could not read at all: no target, so nothing else can be said. */
interface ErrorFrame {
  type: "error";
  message: string;
  code?: "protocol_mismatch";
  protocolVersion?: number;
}

/** The answer to a `ping`, sent at once, ahead of anything the connection is still working on. */
interface PongFrame {
  type: "pong";
}

export type ServerFrame =
  | HelloFrame
  /** Replacement for hello.ops only. A subscription is not a new connection. */
  | { type: "ops"; ops: OpDescriptor[] }
  | ReplyFrame
  | ReplyErrorFrame
  | StateFrame
  | EventFrame
  | ErrorFrame
  | PongFrame;

/** The frame types this side of the pipe has. Pinned for the same reason as the op names. */
export const SERVER_FRAME_TYPES = [
  "error",
  "event",
  "hello",
  "ops",
  "pong",
  "reply",
  "state",
] as const;

// ------------------------------------------------------------------- the state diff

/**
 * What to send for a target's state, given the revisions a client already holds.
 *
 * `undefined` means nothing moved, so no frame is owed; `"full"` means the client holds
 * nothing (or asked again); otherwise a patch with only the sections whose revision
 * changed. **Absence in a patch means unchanged** — that is the whole rule, and it names
 * no field: the transcript appears exactly when the journal moves, and a plugin's panel
 * appears when its own revision moves.
 */
export function stateDiff(
  previous: Record<string, string> | undefined,
  snapshot: StateSnapshot,
): StatePatch | "full" | undefined {
  if (previous === undefined) {
    return "full";
  }
  const sections: Record<string, unknown> = {};
  let moved = false;
  for (const [name, revision] of Object.entries(snapshot.revisions)) {
    if (Object.hasOwn(previous, name) && previous[name] === revision) {
      continue;
    }
    sections[name] = snapshot.sections[name];
    moved = true;
  }
  // A section that disappeared (a plugin unloaded) has no revision to compare: its
  // absence from the revisions is itself the change.
  for (const name of Object.keys(previous)) {
    if (Object.hasOwn(snapshot.revisions, name)) {
      continue;
    }
    delete sections[name];
    moved = true;
  }
  return moved ? { sections, revisions: snapshot.revisions } : undefined;
}

// ------------------------------------------------------------------- codec

export function encodeFrame(frame: ServerFrame): string {
  return JSON.stringify(frame);
}

export function decodeClientFrame(raw: string): ClientFrame {
  const parsed = parseJson(raw);
  if (!isRecord(parsed) || typeof parsed.op !== "string") {
    throw new Error("bad frame");
  }
  switch (parsed.op) {
    case "hello": {
      if (
        typeof parsed.protocolVersion !== "number" ||
        !Number.isSafeInteger(parsed.protocolVersion)
      ) {
        throw new TypeError("bad protocol version");
      }
      return { op: "hello", protocolVersion: parsed.protocolVersion };
    }
    case "ping":
      return { op: "ping" };
    case "subscribe": {
      if (
        typeof parsed.target !== "string" ||
        (parsed.filter !== undefined && typeof parsed.filter !== "string") ||
        (parsed.compact !== undefined && typeof parsed.compact !== "boolean")
      ) {
        throw new Error("bad frame");
      }
      return {
        op: "subscribe",
        target: parsed.target,
        ...(parsed.filter === undefined ? {} : { filter: parsed.filter }),
        ...(parsed.compact === undefined ? {} : { compact: parsed.compact }),
      };
    }
    case "unsubscribe": {
      if (typeof parsed.target !== "string") {
        throw new TypeError("bad frame");
      }
      return { op: "unsubscribe", target: parsed.target };
    }
    case "call": {
      if (
        typeof parsed.target !== "string" ||
        typeof parsed.action !== "string" ||
        (parsed.requestId !== undefined && typeof parsed.requestId !== "string")
      ) {
        throw new Error("bad frame");
      }
      return {
        op: "call",
        target: parsed.target,
        action: parsed.action,
        ...(parsed.args === undefined ? {} : { args: parsed.args }),
        ...(parsed.requestId === undefined
          ? {}
          : { requestId: parsed.requestId }),
      };
    }
    case "native": {
      if (
        (parsed.kind !== "menu" &&
          parsed.kind !== "tray" &&
          parsed.kind !== "update") ||
        typeof parsed.action !== "string"
      ) {
        throw new Error("bad frame");
      }
      return {
        op: "native",
        kind: parsed.kind,
        action: parsed.action,
        ...(parsed.data === undefined ? {} : { data: parsed.data }),
      };
    }
    default:
      throw new Error("bad frame");
  }
}
