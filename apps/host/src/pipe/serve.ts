/*
 * The Node binding of the pipe: one HTTP port, one WebSocket endpoint (`/ws`), one connection
 *
 * Plumbing only — the upgrade, id assignment, the socket table, the fan-out. The rules live in
 * `connection.ts`, so they are tested without a port.
 */
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { ServerFrame } from "@yuki/client-wire-proto";
import {
  createConnection,
  type Connection,
  type Socket,
  type TransportDeps,
} from "./connection";

/** One frame a client sends is at most this; a bigger one closes the socket. */
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

interface ServeOptions {
  devbox?:
    | ((req: IncomingMessage, peer: Duplex, head: Buffer) => Promise<void>)
    | undefined;
  port: number;
  /** The interface to listen on. Defaults to loopback: the pipe runs commands and reads files. */
  hostname?: string | undefined;
  /** Asked first, for every request on the port, the WebSocket upgrade included. */
  authorize: (request: Request) => Response | undefined;
  /** The page's origin, when a request comes from a page that may open the socket; what is answered is then readable by it. */
  allowOrigin?: ((request: Request) => string | undefined) | undefined;
  /** Everything on the port that is not the socket; `undefined` is "not found". */
  fetch?:
    | ((
        request: Request,
      ) => Response | undefined | Promise<Response | undefined>)
    | undefined;
}

export interface PipeServer {
  readonly port: number;
  /** How many clients are connected. */
  readonly clients: number;
  /** Attach an alternate transport (such as a decrypted Relay data leg) onto the same Wire sink. */
  attach: (socket: Omit<Socket, "id">) => Connection;
  /** Close every client and stop listening. */
  stop: () => Promise<void>;
}

/** The request a Node request is, in the shape the code answering it reads (`Request`). */
function requestOf(incoming: IncomingMessage): Request {
  const headers = new Headers();
  for (let at = 0; at < incoming.rawHeaders.length; at += 2) {
    headers.append(
      incoming.rawHeaders[at] ?? "",
      incoming.rawHeaders[at + 1] ?? "",
    );
  }
  const method = incoming.method;
  return new Request(
    `http://${headers.get("host") ?? "localhost"}${incoming.url ?? "/"}`,
    {
      ...(typeof method === "string" ? { method } : {}),
      headers,
    },
  );
}

/** Write a `Response` out on a Node response; the page on `origin` may then read it. */
export async function respond(
  out: ServerResponse,
  response: Response,
  origin?: string,
): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  // The answer depends on who asks, so a cache must not hand one site another's.
  if (origin !== undefined) {
    headers["access-control-allow-origin"] = origin;
    headers.vary =
      headers.vary === undefined ? "origin" : `${headers.vary}, origin`;
  }
  out.writeHead(response.status, headers);
  out.end(Buffer.from(await response.arrayBuffer()));
}

/** One WebSocket on `/ws`. */
export function servePipe(
  deps: TransportDeps,
  options: ServeOptions,
): Promise<PipeServer> {
  const connections = new Map<number, Connection>();
  let nextId = 1;

  // The sink: the one place that knows which sockets exist. A frame with a `socketId` goes to
  // that client, a frame with only a `target` goes to whoever subscribed to it, and a frame with
  // neither is a fan-out.
  deps.wire.attachSink((addressed) => {
    if (addressed.socketId !== undefined) {
      connections.get(addressed.socketId)?.send(addressed.frame);
      return;
    }
    for (const [id, connection] of connections) {
      if (addressed.target === undefined) {
        connection.send(addressed.frame);
        continue;
      }
      if (deps.wire.watches(id, addressed.target)) {
        connection.send(addressed.frame);
      }
    }
  });

  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
  });
  sockets.on("connection", (socket, request) => {
    const id = nextId++;
    const connection = createConnection(
      {
        id,
        disconnect: () => {
          connections.delete(id);
          socket.close(1002, "protocol_mismatch");
        },
        defer: new URL(request.url ?? "/", "http://localhost").searchParams.get(
          "defer",
        ),
        send: (frame: ServerFrame) => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify(frame));
          }
        },
      },
      deps,
    );
    connections.set(id, connection);
    // Not awaited one by one: the connection keeps its own tail, so frames still apply in the
    // order they arrived.
    socket.on("message", (data) => {
      const text = Array.isArray(data)
        ? Buffer.concat(data).toString("utf8")
        : Buffer.from(data as Buffer).toString("utf8");
      void connection.handle(text).catch((error: unknown) => {
        deps.warn?.(`[pipe] socket ${id}: ${String(error)}`);
      });
    });
    const gone = (): void => {
      if (connections.delete(id)) {
        connection.close();
      }
    };
    socket.on("close", gone);
    socket.on("error", gone);
  });

  const server: Server = createServer(async (incoming, out) => {
    const request = requestOf(incoming);
    const origin = options.allowOrigin?.(request);
    const refused = options.authorize(request);
    if (refused !== undefined) {
      await respond(out, refused, origin);
      return;
    }
    const found = await options.fetch?.(request);
    await respond(
      out,
      found ?? new Response("not found", { status: 404 }),
      origin,
    );
  });
  server.on(
    "upgrade",
    (incoming: IncomingMessage, peer: Duplex, head: Buffer) => {
      const pathname = new URL(incoming.url ?? "/", "http://localhost")
        .pathname;
      const refuse = (status: number, text: string): void => {
        peer.write(
          `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
        peer.destroy();
      };
      // Dedicated loopback capability, issued only to a local authenticated Wire.
      if (pathname.startsWith("/devbox/") && options.devbox) {
        const upgrade = options.devbox;
        const tunnel = async (): Promise<void> => {
          try {
            await upgrade(incoming, peer, head);
          } catch {
            peer.destroy();
          }
        };
        void tunnel();
        return;
      }
      if (pathname !== "/ws") {
        refuse(404, "Not Found");
        return;
      }
      // Only the transport sees the upgrade: a host that guarded only its own routes would leave
      // the pipe open.
      const refused = options.authorize(requestOf(incoming));
      if (refused !== undefined) {
        refuse(refused.status, "Unauthorized");
        return;
      }
      sockets.handleUpgrade(incoming, peer, head, (socket) => {
        sockets.emit("connection", socket, incoming);
      });
    },
  );

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.hostname ?? "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      resolve({
        port:
          typeof address === "object" && address !== null
            ? address.port
            : options.port,
        get clients(): number {
          return connections.size;
        },
        attach(socket: Omit<Socket, "id">): Connection {
          const id = nextId++;
          const connection = createConnection(
            {
              ...socket,
              id,
              disconnect: () => {
                connections.delete(id);
                socket.disconnect?.();
              },
            },
            deps,
          );
          connections.set(id, connection);
          return {
            handle: (raw) => connection.handle(raw),
            send: (frame) => {
              connection.send(frame);
            },
            close: () => {
              if (connections.delete(id)) {
                connection.close();
              }
            },
          };
        },
        async stop(): Promise<void> {
          for (const connection of connections.values()) {
            connection.close();
          }
          connections.clear();
          for (const socket of sockets.clients) {
            socket.close(1001);
          }
          sockets.close();
          await closeServer(server);
        },
      });
    });
  });
}
