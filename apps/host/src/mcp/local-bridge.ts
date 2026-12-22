/*
 * Credential-free local stdio bridge over a host `serveMcpTools` HTTP server.
 *
 * Runtimes that declare `refusedSessionOptions.mcpServerCredentials` (notably
 * Antigravity, whose conversation database persists MCP `env` and `headers` in
 * plain text) refuse an HTTP MCP server that carries an `Authorization` header.
 * This bridge exposes a plain stdio MCP server (`local-shim.mjs`) connected to
 * a private per-session Unix domain socket (mode 0600 inside a 0700 directory)
 * or Windows named pipe. The Bearer token stays inside the host process and is
 * never passed in arguments, environment variables, or headers.
 */
import type { McpServer } from "@botiverse/oar";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type LocalStdioMcpServer = Extract<McpServer, { command: string }>;

export interface LocalHttpToolServer {
  readonly server: Extract<McpServer, { type: "http" }>;
  close(): Promise<void>;
}

export interface LocalBridgedToolServer {
  readonly server: LocalStdioMcpServer;
  close(): Promise<void>;
}

export interface LocalBridgeOptions {
  readonly fetch?: typeof fetch;
  readonly shimPath?: string;
  readonly endpoint?: string;
}

const DEFAULT_SHIM_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "local-shim.mjs",
);

const BRIDGE_ERROR_CODE = -32_000;

function idsOf(line: string): (number | string)[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  const one = (value: unknown): (number | string)[] =>
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    (typeof (value as { id: unknown }).id === "number" ||
      typeof (value as { id: unknown }).id === "string")
      ? [(value as { id: number | string }).id]
      : [];
  return Array.isArray(parsed) ? parsed.flatMap(one) : one(parsed);
}

function writeJsonRpcError(
  socket: Socket,
  ids: readonly (number | string)[],
  message: string,
): void {
  if (ids.length === 0 || socket.destroyed || socket.writableEnded) return;
  socket.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: ids[0],
      error: { code: BRIDGE_ERROR_CODE, message },
    })}\n`,
  );
}

/**
 * Wrap a host-served HTTP MCP tool server in a local credential-free stdio
 * bridge. Closing the returned handle tears down the bridge and closes `served`.
 */
export async function bridgeLocalTools(
  served: LocalHttpToolServer,
  warn: (message: string) => void,
  options: LocalBridgeOptions = {},
): Promise<LocalBridgedToolServer> {
  const fetchImpl = options.fetch ?? fetch;
  const shimPath = options.shimPath ?? DEFAULT_SHIM_PATH;
  const dir =
    options.endpoint === undefined && process.platform !== "win32"
      ? mkdtempSync(join(tmpdir(), "yuki-mcp-"))
      : undefined;
  const endpoint =
    options.endpoint ??
    (dir !== undefined
      ? join(dir, "s.sock")
      : `\\\\.\\pipe\\yuki-mcp-${randomUUID()}`);

  const sockets = new Set<Socket>();
  let closed = false;

  const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
    if (closed) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let mcpSessionId: string | null = null;
    let pending = Buffer.alloc(0);
    let inFlight = 0;
    let inputEnded = false;

    const maybeEnd = (): void => {
      if (inputEnded && inFlight === 0 && !socket.destroyed) {
        socket.end();
      }
    };

    const forward = async (line: string): Promise<void> => {
      const ids = idsOf(line);
      try {
        const response = await fetchImpl(served.server.url, {
          method: "POST",
          headers: {
            ...(served.server.headers ?? {}),
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(mcpSessionId === null
              ? {}
              : { "mcp-session-id": mcpSessionId }),
          },
          body: line,
        });
        const session = response.headers.get("mcp-session-id");
        if (session !== null) mcpSessionId = session;
        if (response.status === 202) return;
        const text = (await response.text()).trim();
        if (text === "") {
          const message = `the host's tool server answered ${response.status} with an empty body`;
          warn(`[mcp] local bridge: ${message}`);
          writeJsonRpcError(socket, ids, message);
          return;
        }
        if (!socket.destroyed && !socket.writableEnded) {
          socket.write(`${text.replace(/\r?\n/g, "")}\n`);
        }
      } catch (error) {
        const message = `the host's tool server could not be reached: ${error instanceof Error ? error.message : String(error)}`;
        warn(`[mcp] local bridge: ${message}`);
        writeJsonRpcError(socket, ids, message);
      }
    };

    const dispatch = (line: string): void => {
      if (line.trim() === "" || closed) return;
      inFlight += 1;
      void forward(line).finally(() => {
        inFlight -= 1;
        maybeEnd();
      });
    };

    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const cut = pending.indexOf(0x0a);
        if (cut === -1) break;
        const line = pending
          .subarray(0, cut)
          .toString("utf8")
          .replace(/\r$/, "");
        pending = pending.subarray(cut + 1);
        dispatch(line);
      }
    });

    socket.on("end", () => {
      inputEnded = true;
      const trailing = pending.toString("utf8").replace(/\r$/, "");
      pending = Buffer.alloc(0);
      dispatch(trailing);
      maybeEnd();
    });

    socket.on("error", () => undefined);
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (dir !== undefined) {
      chmodSync(endpoint, 0o600);
    }
  } catch (error) {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    throw error;
  }

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      closed = true;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      await served.close();
    })());

  return {
    server: {
      name: served.server.name,
      command: process.execPath,
      args: [shimPath, endpoint],
    },
    close,
  };
}
