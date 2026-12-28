/*
 * The pipe negotiates a version and carries calls, subscriptions and native events, and no feature. What a
 * client *can* call is whatever is registered, which is what `hello` says.
 *
 * The rules, each from a way this goes wrong:
 *
 * - **Frames from one connection apply strictly in arrival order.** A client sends `send` then
 *   `stop`; if those race, the stop lands before the run starts and the user watches their
 *   cancellation be ignored. So each socket has a tail promise. The one exception is an op that
 *   registered itself `unordered` (a read-only lookup that may wait): it neither waits for the
 *   tail nor becomes it.
 * - **A call with a requestId gets a reply, whichever way it settled.** Fire-and-forget calls
 *   (no requestId) get none.
 * - **A bad frame is an error frame, not a disconnect.**
 * - **hello follows the client version check**: the ops and the state of every eager target, so a client that
 *   just connected can draw before it asks for anything.
 * - **A ping is answered at once**, not after the calls before it.
 */
import {
  type ClientFrame,
  type ClientHelloFrame,
  type ErrorProblem,
  type PingFrame,
  type ServerFrame,
  decodeClientFrame,
  isErrorProblem,
  PROTOCOL_VERSION,
} from "@yuki/client-wire-proto";
import type { WireTransport } from "@yuki/host-core/pipe/wire-service";

/** What one connected client looks like to this file. */
export interface Socket {
  readonly id: number;
  readonly deviceId?: string;
  /** Close the transport after sending the incompatibility notice. */
  disconnect?: () => void;
  /** This client can paint a cached target while it waits for the first subscription. */
  readonly defer?: string | null;
  send: (frame: ServerFrame) => void;
}

export interface TransportDeps {
  wire: WireTransport;
  /** Every module the host mounted, as `hello.mounted` reports them. */
  mounted: () => { name: string }[];
  /** Diagnostics. */
  warn?: (message: string) => void;
}

export interface Connection {
  /** Feed one raw frame from the client. */
  handle: (raw: string) => Promise<void>;
  /** Send a frame to this client (a pushed state, an event). */
  send: (frame: ServerFrame) => void;
  close: () => void;
}

/**
 * The `problem` an error carries (a stable code and its params, for the client to translate),
 * if it has one.
 */
function problemOf(error: unknown): ErrorProblem | undefined {
  if (typeof error !== "object" || error === null || !("problem" in error)) {
    return undefined;
  }
  return isErrorProblem(error.problem) ? error.problem : undefined;
}

/** Everything that is true of one connection, with no socket library involved. */
export function createConnection(
  socket: Socket,
  deps: TransportDeps,
): Connection {
  let tail: Promise<void> = Promise.resolve();
  let closed = false;
  let negotiated = false;
  // A client from before negotiation waits for a server greeting and writes nothing.
  // Release that socket even if its transport would otherwise stay open forever.
  const handshake = socket.disconnect
    ? setTimeout(refuseVersion, 15_000)
    : null;
  handshake?.unref();

  const write = (frame: ServerFrame): void => {
    if (closed) {
      return;
    }
    try {
      socket.send(frame);
    } catch (error) {
      deps.warn?.(
        `[pipe] send to socket ${socket.id} failed: ${String(error)}`,
      );
    }
  };

  // The connection already exists in the sink while negotiation is pending.
  // Apply the gate to direct replies, native events and untargeted broadcasts alike.
  function send(frame: ServerFrame): void {
    if (negotiated) {
      write(frame);
    }
  }

  function refuseVersion(): void {
    if (closed || negotiated) {
      return;
    }
    write({
      type: "error",
      code: "protocol_mismatch",
      protocolVersion: PROTOCOL_VERSION,
      message:
        "Incompatible client and host protocols. Update the client and host.",
    });
    close();
    socket.disconnect?.();
  }

  function close(): void {
    if (closed) {
      return;
    }
    closed = true;
    if (handshake) {
      clearTimeout(handshake);
    }
    deps.wire.dropSocket(socket.id);
  }

  function greet(): void {
    if (handshake) {
      clearTimeout(handshake);
    }
    negotiated = true;
    send({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      ops: deps.wire.descriptors(),
      mounted: deps.mounted(),
      // Every eager target's state, so a client that just connected draws without asking.
      state: Object.fromEntries(
        deps.wire.eagerTargets().flatMap((target: string) => {
          if (target === socket.defer) {
            return [];
          }
          const snapshot = deps.wire.snapshot(target);
          return snapshot === undefined ? [] : [[target, snapshot] as const];
        }),
      ),
      heartbeat: true,
    });
  }

  const applyOne = async (
    frame: Exclude<ClientFrame, PingFrame | ClientHelloFrame>,
  ): Promise<void> => {
    if (closed) {
      return;
    }
    if (frame.op === "subscribe") {
      deps.wire.subscribe(
        socket.id,
        frame.target,
        frame.filter,
        frame.compact === true,
      );
      return;
    }
    if (frame.op === "unsubscribe") {
      deps.wire.unsubscribe(socket.id, frame.target);
      return;
    }
    if (frame.op === "native") {
      // The shell that clicked is a client like any other: a native frame is an event on the
      // `native` target, the same fan-out as everything else.
      deps.wire.broadcast({
        type: "event",
        target: "native",
        name: frame.action,
        data: {
          kind: frame.kind,
          ...(frame.data === undefined ? {} : { data: frame.data }),
        },
      });
      return;
    }
    const requestId = frame.requestId;
    try {
      const outcome = await deps.wire.dispatch(frame, {
        reply: (incomingFrame) => {
          send(incomingFrame);
        },
        socketId: socket.id,
        deviceId: socket.deviceId,
      });
      if (outcome.broadcast !== undefined) {
        send(outcome.broadcast);
      }
      if (outcome.silent !== true && requestId !== undefined) {
        send({
          type: "reply",
          requestId,
          ok: true,
          ...(outcome.result === undefined ? {} : { result: outcome.result }),
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (requestId === undefined) {
        // Fire-and-forget cannot be answered in place, so the failure is an error frame:
        // silence would make a typo look like a slow server.
        send({ type: "error", message });
        return;
      }
      const problem = problemOf(error);
      send({
        type: "reply",
        requestId,
        ok: false,
        error: message,
        ...(problem === undefined ? {} : { problem }),
      });
    }
  };

  return {
    async handle(raw: string): Promise<void> {
      if (closed) {
        return;
      }
      let frame: ClientFrame;
      try {
        frame = decodeClientFrame(raw);
      } catch {
        if (!negotiated) {
          refuseVersion();
          return;
        }
        send({ type: "error", message: "bad frame" });
        return;
      }
      if (!negotiated) {
        if (
          frame.op !== "hello" ||
          frame.protocolVersion !== PROTOCOL_VERSION
        ) {
          refuseVersion();
          return;
        }
        greet();
        return;
      }
      if (frame.op === "hello") {
        send({ type: "error", message: "bad frame" });
        return;
      }
      if (frame.op === "ping") {
        send({ type: "pong" });
        return;
      }
      const queued = frame;
      if (
        queued.op === "call" &&
        deps.wire.isUnordered(queued.target, queued.action)
      ) {
        await applyOne(queued);
        return;
      }
      const run = (): Promise<void> => applyOne(queued);
      const chained = tail.then(run, run);
      tail = chained;
      await chained;
    },
    send,
    close,
  };
}
