/*
 * What a handler is given besides the call, and what it may answer: the pipe's whole vocabulary.
 * It knows no feature (no session, no task); each module that registers an action brings its own.
 *
 */
import type {
  CallFrame,
  ServerFrame,
  StateSnapshot,
} from "@yuki/client-wire-proto";

/** What a handler is given besides the call. */
export interface OpContext {
  /** Only set by the authenticated Host transport, never from call arguments. */
  deviceId?: string | undefined;
  /** Send a frame to the client that called. */
  reply: (frame: ServerFrame) => void;
  /** Connection id of the calling socket, when dispatched over a live client connection. */
  socketId?: number | undefined;
}

/** What an action did, beyond what it returns. */
export interface DispatchOutcome {
  /** A frame the handler wants sent to every client (a fan-out). */
  broadcast?: ServerFrame | undefined;
  /** What the call produced, for the reply frame. */
  result?: unknown | undefined;
  /** The handler answered for itself: the pipe adds nothing. */
  silent?: boolean | undefined;
}

export type OpHandler = (
  call: CallFrame,
  context: OpContext,
) => Promise<DispatchOutcome | undefined> | DispatchOutcome | undefined;

export interface OpMeta {
  description?: string | undefined;
  /** A JSON schema for `args`, published in `hello.ops` for clients that want to check. */
  schema?: unknown | undefined;
  /**
   * The call does not have to wait for the calls before it on its connection, and the calls after
   * it do not wait for it: for a read-only call that may take a while. Absent means in order,
   * which is what `send` then `stop` need.
   */
  unordered?: boolean | undefined;
}

/** A target's state: what it shows, and when. */
export interface StateProjector {
  project: (compact: boolean) => StateSnapshot;
  /** Include this target's state in `hello`, so a new client draws immediately. */
  eager?: boolean | undefined;
}
