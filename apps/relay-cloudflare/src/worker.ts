import type {
  DurableObjectNamespace,
  DurableObjectId,
  DurableObjectState,
  SqlStorage,
  Request,
  Response as WorkerResponse,
  WebSocketPair as Pair,
} from "@cloudflare/workers-types/latest";
import { RELAY_LIMITS, RELAY_PROTOCOL_VERSION } from "@yuki/relay-contract";
import {
  createRelayEngine,
  RelayLedger,
  RELAY_VERSION,
  type RelayDatabase,
} from "@yuki/relay-core";
import { WorkerSocket } from "./socket";

declare const WebSocketPair: typeof Pair;
declare const Response: typeof WorkerResponse;

interface Env {
  HOSTS: DurableObjectNamespace;
  JOIN_SECRET?: string;
}

function database(sql: SqlStorage): RelayDatabase {
  return {
    exec(query) {
      sql.exec(query);
    },
    prepare(query) {
      return {
        get: (...values) => sql.exec(query, ...values).next().value,
        run: (...values) => ({
          changes: sql.exec(query, ...values).rowsWritten,
        }),
      };
    },
    close() {},
  };
}

type Route =
  | { kind: "client" | "control"; hostId: string }
  | { kind: "data"; hostId: string; connId: string };
export function relayRoute(url: URL): Route | undefined {
  if (url.pathname === "/v1/host/control") {
    const hostId = url.searchParams.get("hostId");
    if (hostId !== null && /^[A-Za-z0-9_-]{16}$/u.test(hostId)) {
      return { kind: "control", hostId };
    }
  }
  const hostId = /^\/v1\/connect\/([A-Za-z0-9_-]{16})$/u.exec(
    url.pathname,
  )?.[1];
  if (hostId !== undefined) {
    return { kind: "client", hostId };
  }
  const data =
    /^\/v1\/host\/data\/(([A-Za-z0-9_-]{16})\.[A-Za-z0-9_-]{16})$/u.exec(
      url.pathname,
    );
  if (data?.[1] !== undefined && data[2] !== undefined) {
    return { kind: "data", hostId: data[2], connId: data[1] };
  }
  return undefined;
}

const worker = {
  fetch(request: Request, env: Env): WorkerResponse | Promise<WorkerResponse> {
    const url = new URL(request.url);
    if (url.pathname === "/up") {
      return new Response("ok\n", { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/version") {
      return Response.json({
        name: "yuki-relay",
        version: RELAY_VERSION,
        protocol: RELAY_PROTOCOL_VERSION,
      });
    }
    const route = relayRoute(url);
    if (!route) {
      return new Response(null, { status: 404 });
    }
    if (
      request.method !== "GET" ||
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
    ) {
      return new Response(null, { status: 426 });
    }
    if (env.JOIN_SECRET === undefined || env.JOIN_SECRET === "") {
      return new Response(null, { status: 503 });
    }
    return env.HOSTS.getByName(route.hostId).fetch(request);
  },
};

export default worker;

// Use the standard WebSocket API while a control socket is live. A DO
// restart drops every leg together. Only host identity and credential
// hashes survive in SQLite, never pending challenges or live tickets.
export class HostRelay {
  readonly #engine: ReturnType<typeof createRelayEngine>;
  readonly #id: DurableObjectId;
  readonly #hosts: DurableObjectNamespace;
  constructor(ctx: DurableObjectState, env: Env) {
    if (env.JOIN_SECRET === undefined || env.JOIN_SECRET === "") {
      throw new Error("Missing JOIN_SECRET");
    }
    this.#id = ctx.id;
    this.#hosts = env.HOSTS;
    this.#engine = createRelayEngine(
      new RelayLedger(database(ctx.storage.sql)),
      { joinSecret: env.JOIN_SECRET },
    );
  }
  fetch(request: Request): WorkerResponse {
    const route = relayRoute(new URL(request.url));
    if (!route || !this.#id.equals(this.#hosts.idFromName(route.hostId))) {
      return new Response(null, { status: 404 });
    }
    const pair = new WebSocketPair();
    const socket = new WorkerSocket(
      pair[1],
      route.kind === "control"
        ? RELAY_LIMITS.maxControlFrameBytes
        : RELAY_LIMITS.maxDataFrameBytes,
    );
    pair[1].accept();
    const headers = Object.fromEntries(request.headers);
    switch (route.kind) {
      case "control":
        this.#engine.handleHostControl(socket, route.hostId);
        break;
      case "client":
        this.#engine.handleClientConnect(socket, headers, route.hostId);
        break;
      case "data":
        this.#engine.handleHostData(socket, headers, route.connId);
        break;
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
}
