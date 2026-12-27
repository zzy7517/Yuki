import { createServer, type Server } from "node:net";
import { isRecord } from "@yuki/json";
import {
  ErrorCode,
  decodeAllFrames,
  encodeFrame,
  errorMessage,
  FrameDecoder,
  FrameType,
  isJsonFrame,
  parseJson,
  type JsonRpcRequest,
  type JsonRpcMessage,
  type NotificationName,
} from "@yuki/remote-protocol";
import type { DaemonInstance } from "./daemon-instance";
import type { DaemonHandlers } from "./daemon-rpc";
import type { DaemonServices } from "./daemon-services";
import type { Client, DaemonState } from "./daemon-state";
import { badRequest, Refused, shapeOf } from "./errors";
import type { McpBridges } from "./mcp-bridges";
import type { Delivery } from "./session-delivery";
import { Writer } from "./writer";

interface ConnectionDeps {
  state: DaemonState;
  instance: Pick<DaemonInstance, "log" | "writeLog" | "ackWindow">;
  machine: DaemonServices;
  delivery: Delivery;
  bridges: McpBridges;
}

function known<T extends string>(
  methods: Record<T, unknown>,
  name: string,
): name is T {
  return Object.hasOwn(methods, name);
}

function recordProcess(client: Client, params: Record<string, unknown>): void {
  if (typeof params.pid === "number" && Number.isInteger(params.pid)) {
    client.pid = params.pid;
  }
  if (typeof params.ppid === "number" && Number.isInteger(params.ppid)) {
    client.ppid = params.ppid;
  }
}

function messageHandler(
  {
    state,
    bridges,
    machine: { services },
    delivery: { reject },
    instance: { log, writeLog },
  }: ConnectionDeps,
  handling: DaemonHandlers,
): (client: Client, message: JsonRpcMessage) => Promise<void> {
  const { entries } = state;
  /**
   * What the daemon does for each notification of the host's (`Notifications`), by name: one it
   * does not know is a line in the log, as it always was.
   */
  const notified = {
    "client.hello": (client, params) => {
      recordProcess(client, params);
      log("client", "hello", {
        client: client.id,
        kind: params.kind,
        pid: params.pid,
        ppid: params.ppid,
      });
    },
    "mcp.open": (client, params) => {
      recordProcess(client, params);
      bridges.openShim(client, String(params.bridgeId ?? ""));
    },
    "mcp.write": (client, params) => {
      bridges.write(
        client,
        String(params.bridgeId ?? ""),
        String(params.data ?? ""),
      );
    },
    "mcp.claim": (client, params) => {
      const entry = entries.get(String(params.sessionId ?? ""));
      if (entry) {
        bridges.claim(client, entry.bridges);
      }
    },
    "mcp.close": (client, params) => {
      bridges.close(client, String(params.bridgeId ?? ""), params.reason);
    },
    "places.cancel": (_client, params) => {
      services.cancelPlace(String(params.callId ?? ""));
    },
  } satisfies {
    readonly [M in NotificationName]: (
      client: Client,
      params: Record<string, unknown>,
    ) => void;
  };

  const onNotification = (
    client: Client,
    method: string,
    params: Record<string, unknown>,
  ): void => {
    if (!known(notified, method)) {
      log("protocol", "unknown notification", { method, client: client.id });
      return;
    }
    notified[method](client, params);
  };
  const onRequest = async (
    client: Client,
    request: JsonRpcRequest,
  ): Promise<void> => {
    const method = request.method;
    if (!known(handling, method)) {
      throw badRequest(`no method ${method}`);
    }
    const params = request.params ?? {};
    if (!isRecord(params)) {
      throw badRequest("params must be an object");
    }
    const starting =
      method === "session.start" ||
      method === "session.control" ||
      method === "browser.open";
    if (starting && state.stopping) {
      throw new Refused(ErrorCode.busy, "Daemon is stopping.");
    }
    if (starting) {
      state.startingOrControlling++;
    }
    try {
      await handling[method](client, request.id, params);
    } finally {
      if (starting) {
        state.startingOrControlling--;
      }
    }
  };

  return async (client, message) => {
    if (!("method" in message)) {
      return;
    }
    if (!("id" in message)) {
      onNotification(client, message.method, message.params ?? {});
      return;
    }
    const request = message;
    try {
      await onRequest(client, request);
    } catch (error) {
      const shaped = shapeOf(error);
      if (shaped.code !== ErrorCode.busy && request.method !== "ping") {
        const data = shaped.data;
        const said =
          typeof data === "object" &&
          data !== null &&
          "said" in data &&
          typeof data.said === "string" &&
          data.said !== ""
            ? data.said.slice(0, 500)
            : undefined;
        await writeLog("protocol", `${request.method} refused`, {
          op: request.params?.op,
          code: shaped.code,
          message: shaped.message,
          ...(said === undefined ? {} : { said }),
        });
      }
      reject(client, request.id, shaped);
    }
  };
}

function closeClient(
  {
    state: { clients },
    machine: { remoteSchedules, remoteBrowsers, services },
    bridges,
    instance: { log },
  }: ConnectionDeps,
  client: Client,
): void {
  if (client.closed) {
    return;
  }
  client.closed = true;
  remoteSchedules.releaseGuards(client.id);
  clients.delete(client);
  client.attached.clear();
  client.deferred.length = 0;
  bridges.disconnect(client);
  for (const callId of client.places) {
    services.cancelPlace(callId);
  }
  client.places.clear();
  void remoteBrowsers.detachClient(client.id);
  log("client", "disconnected", {
    client: client.id,
    kind: client.kind,
    ageMs: Date.now() - client.connectedAt,
    sentRecords: client.sentRecords,
    acked: client.acked,
    framesIn: client.framesIn,
    bytesIn: client.bytesIn,
    framesOut: client.writer.frames,
    bytesOut: client.writer.bytes,
  });
}

export function daemonListener(
  deps: ConnectionDeps,
  handling: DaemonHandlers,
): Server {
  const {
    state,
    instance: { log, ackWindow },
    delivery: { pump, nextId },
    machine: { remoteBrowsers },
  } = deps;
  const { clients } = state;
  const handleMessage = messageHandler(deps, handling);
  let nextClientId = 1;
  return createServer((socket) => {
    if (state.stopping) {
      socket.destroy();
      return;
    }
    const client: Client = {
      id: nextClientId++,
      kind: "host",
      socket,
      writer: new Writer(socket),
      attached: new Map(),
      deferred: [],
      bridges: new Set(),
      places: new Set(),
      sentRecords: 0,
      acked: 0,
      closed: false,
      connectedAt: Date.now(),
      framesIn: 0,
      bytesIn: 0,
    };
    clients.add(client);
    const decoder = new FrameDecoder({ maxFramesPerTurn: 1024 });
    socket.on("data", (chunk: Buffer) => {
      client.bytesIn += chunk.length;
      let frames;
      try {
        frames = decodeAllFrames(decoder, chunk);
      } catch (error) {
        log("protocol", "bad input", {
          client: client.id,
          error: errorMessage(error),
        });
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        client.framesIn += 1;
        // The host's ack travels on every frame it sends, keepalives included: read it first.
        if (frame.ack > client.acked) {
          client.acked = frame.ack;
          if (ackWindow > 0) {
            pump(client);
          }
        }
        if (frame.type === FrameType.KeepAlive) {
          // Answered at once: an idle connection must not look dead to the host's watch.
          client.writer.write(
            encodeFrame(FrameType.KeepAlive, nextId(), 0, ""),
          );
          continue;
        }
        if (!isJsonFrame(frame)) {
          continue;
        }
        let message: JsonRpcMessage;
        try {
          message = parseJson(frame.payload);
        } catch (error) {
          log("protocol", "undecodable frame", {
            client: client.id,
            error: errorMessage(error),
          });
          continue;
        }
        void handleMessage(client, message);
      }
    });
    socket.on("error", (error) => {
      log("client", "socket error", {
        client: client.id,
        error: error.message,
      });
    });
    socket.on("end", () => {
      socket.end();
    });
    socket.on("close", () => {
      closeClient(deps, client);
      state.countAnew();
    });
    // The socket taking frames again is what a held-back pump waits for; session records go first.
    client.writer.onWritable.add(() => {
      pump(client);
      remoteBrowsers.onClientWritable(client.id);
    });
    state.countAnew();
    log("client", "connected", { client: client.id });
  });
}
