/**
 * Single-node Yuki Relay HTTP/WebSocket server.
 *
 * Runs identically on a same-Wi-Fi LAN host or a public VPS behind TLS:
 * - GET  /up, /version
 * - WS   /v1/host/control       (1 persistent control socket per host)
 * - WS   /v1/connect/:hostId    (client outbound data leg; header OR first-frame auth)
 * - WS   /v1/host/data/:connId  (host outbound data leg spliced to waiting client leg)
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { RELAY_LIMITS, RELAY_PROTOCOL_VERSION } from "@yuki/relay-contract";
import {
  createRelayEngine,
  RELAY_VERSION,
  type RelayOptions,
} from "@yuki/relay-core";
import { RelayStore } from "./store";

export { RELAY_VERSION } from "@yuki/relay-core";

export interface RelayServerOptions extends RelayOptions {
  readonly port: number;
  readonly hostname?: string;
  readonly dbPath: string;
}

export interface RelayServer {
  readonly port: number;
  readonly hostname: string;
  readonly url: string;
  readonly wsUrl: string;
  readonly store: RelayStore;
  /** Active host count. */
  hosts(): number;
  /** Active spliced data connections. */
  activeSplices(): number;
  /** Notify all connected hosts to drain and stop accepting new client connections. */
  drain(graceMs?: number, reason?: string): void;
  /** Stop the server and close all sockets + SQLite store. */
  stop(): Promise<void>;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

export async function startRelayServer(
  options: RelayServerOptions,
): Promise<RelayServer> {
  const store = new RelayStore(options.dbPath);
  const hostname = options.hostname ?? "127.0.0.1";
  const engine = createRelayEngine(store, options);

  const controlWss = new WebSocketServer({
    noServer: true,
    maxPayload: RELAY_LIMITS.maxControlFrameBytes,
  });
  const dataWss = new WebSocketServer({
    noServer: true,
    maxPayload: RELAY_LIMITS.maxDataFrameBytes,
  });

  // ----------------------------------------------------------------- HTTP server + Upgrade router
  const server: Server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname === "/up") {
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("ok\n");
      return;
    }
    if (pathname === "/version") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(
        JSON.stringify({
          name: "yuki-relay",
          version: RELAY_VERSION,
          protocol: RELAY_PROTOCOL_VERSION,
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });

  server.on("upgrade", (req: IncomingMessage, peer: Duplex, head: Buffer) => {
    const { pathname, searchParams } = new URL(
      req.url ?? "/",
      "http://localhost",
    );
    const reject = (status: number, text: string): void => {
      peer.write(
        `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      peer.destroy();
    };

    if (pathname === "/v1/host/control") {
      controlWss.handleUpgrade(req, peer, head, (ws) => {
        engine.handleHostControl(ws, searchParams.get("hostId") ?? undefined);
      });
      return;
    }
    const connectMatch = /^\/v1\/connect\/([A-Za-z0-9_-]{8,64})$/u.exec(
      pathname,
    );
    if (connectMatch?.[1] !== undefined) {
      const relayHostId = connectMatch[1];
      dataWss.handleUpgrade(req, peer, head, (ws) => {
        // Header authentication is asynchronous. Handle errors before a splice is bound.
        ws.once("error", () => {
          ws.terminate();
        });
        engine.handleClientConnect(ws, req.headers, relayHostId);
      });
      return;
    }
    const dataMatch = /^\/v1\/host\/data\/([A-Za-z0-9_.-]{8,128})$/u.exec(
      pathname,
    );
    if (dataMatch?.[1] !== undefined) {
      const connId = dataMatch[1];
      dataWss.handleUpgrade(req, peer, head, (ws) => {
        // Header authentication is asynchronous. Handle errors before a splice is bound.
        ws.once("error", () => {
          ws.terminate();
        });
        engine.handleHostData(ws, req.headers, connId);
      });
      return;
    }
    reject(404, "Not Found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, hostname, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  const actualPort =
    typeof addr === "object" && addr !== null ? addr.port : options.port;
  const shownHost =
    hostname === "0.0.0.0" || hostname === "::" ? "127.0.0.1" : hostname;
  const formattedHost = shownHost.includes(":") ? `[${shownHost}]` : shownHost;

  return {
    port: actualPort,
    hostname,
    url: `http://${formattedHost}:${actualPort}`,
    wsUrl: `ws://${formattedHost}:${actualPort}`,
    store,
    hosts: engine.hosts,
    activeSplices: engine.activeSplices,
    drain: engine.drain,
    async stop(): Promise<void> {
      engine.close();
      controlWss.close();
      dataWss.close();
      await closeServer(server);
      store.close();
    },
  };
}
