/*
 * Standalone reference implementation of the pipe connection state machine for
 * `tools/tla-ts` formal models and replays (decoupled from legacy `apps/host/src/pipe/`).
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
} from "../../../packages/client-wire-proto/src/index.ts";
import type { WireTransport } from "../../../packages/host-core/src/pipe/wire-service.ts";

export interface Socket {
  readonly id: number;
  readonly deviceId?: string;
  disconnect?: () => void;
  readonly defer?: string | null;
  send: (frame: ServerFrame) => void;
}

export interface TransportDeps {
  wire: WireTransport;
  mounted: () => { name: string }[];
  warn?: (message: string) => void;
}

export interface Connection {
  handle: (raw: string) => Promise<void>;
  send: (frame: ServerFrame) => void;
  close: () => void;
}

function problemOf(error: unknown): ErrorProblem | undefined {
  if (typeof error !== "object" || error === null || !("problem" in error)) {
    return undefined;
  }
  return isErrorProblem(error.problem) ? error.problem : undefined;
}

function tryDecodeClientFrame(raw: string): ClientFrame | null {
  try {
    return decodeClientFrame(raw);
  } catch {
    return null;
  }
}

async function runQueued(
  previous: Promise<void>,
  next: () => Promise<void>,
): Promise<void> {
  try {
    await previous;
  } catch {
    // Prior frame failures never stall subsequent frames on the same connection.
  }
  await next();
}

export function createConnection(
  socket: Socket,
  deps: TransportDeps,
): Connection {
  let tail: Promise<void> = Promise.resolve();
  let closed = false;
  let negotiated = false;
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
        `[pipe] send to socket ${String(socket.id)} failed: ${String(error)}`,
      );
    }
  };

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
    if (handshake !== null) {
      clearTimeout(handshake);
    }
    deps.wire.dropSocket(socket.id);
  }

  function greet(): void {
    if (handshake !== null) {
      clearTimeout(handshake);
    }
    negotiated = true;
    const stateEntries: [
      string,
      NonNullable<ReturnType<WireTransport["snapshot"]>>,
    ][] = [];
    for (const target of deps.wire.eagerTargets()) {
      if (target === socket.defer) {
        continue;
      }
      const snapshot = deps.wire.snapshot(target);
      if (snapshot !== undefined) {
        stateEntries.push([target, snapshot]);
      }
    }
    send({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      ops: deps.wire.descriptors(),
      mounted: deps.mounted(),
      state: Object.fromEntries(stateEntries),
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
      const frame = tryDecodeClientFrame(raw);
      if (frame === null) {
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
      const chained = runQueued(tail, async () => {
        await applyOne(queued);
      });
      tail = chained;
      await chained;
    },
    send,
    close,
  };
}
