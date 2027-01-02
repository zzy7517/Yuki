/*
 * Credential-free local stdio bridge over host HTTP/SSE MCP servers (such as
 * `serveMcpTools` and the `yuki-mcp` catalog Hub) and credential-bearing stdio
 * MCP servers.
 *
 * Runtimes that declare `refusedSessionOptions.mcpServerCredentials` (notably
 * Antigravity, whose conversation database persists MCP `env` and `headers` in
 * plain text) refuse any HTTP MCP server carrying `headers` or stdio MCP server
 * carrying `env`. This module exposes plain credential-free stdio MCP server
 * entries connected to private per-session Unix domain sockets (mode 0600
 * inside a 0700 directory) or Windows named pipes. Secrets stay inside the
 * host/daemon process and never cross in arguments, environment variables, or
 * headers.
 */
import type { McpServer } from "./serve-tools";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRIDGE_JSONRPC_ERROR_CODE,
  createBoundedLineReader,
  DEFAULT_BRIDGE_FETCH_TIMEOUT_MS,
  forwardJsonRpcOverHttp,
  jsonRpcErrorLines,
  jsonRpcIdsOf,
  MAX_STDIO_LINE_BYTES,
} from "./jsonrpc-bridge";

export type LocalStdioMcpServer = Extract<McpServer, { command: string }>;

export interface LocalHttpToolServer {
  readonly server: Extract<McpServer, { type: "http" }>;
  close(): Promise<void>;
}

export interface LocalBridgedToolServer {
  readonly endpoint: string;
  readonly server: LocalStdioMcpServer;
  close(this: void): Promise<void>;
}

export interface LocalBridgeOptions {
  readonly fetch?: typeof fetch | undefined;
  readonly shimPath?: string | undefined;
  readonly shimCommand?: string | undefined;
  readonly shimArgs?: ((endpoint: string) => readonly string[]) | undefined;
  readonly endpoint?: string | undefined;
  /** Per-request HTTP fetch timeout in ms (defaults to 60_000 ms). */
  readonly timeoutMs?: number | undefined;
  /** Maximum stdio JSON-RPC line length in bytes (defaults to 64 MiB). */
  readonly maxLineBytes?: number | undefined;
}

export type LocalMcpServerConfig =
  | {
      readonly type?: "stdio" | undefined;
      readonly command: string;
      readonly args?: readonly string[] | undefined;
      readonly env?: Readonly<Record<string, string>> | undefined;
      readonly cwd?: string | undefined;
    }
  | {
      readonly type: "http" | "sse";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>> | undefined;
      readonly origin?: "serveMcpTools" | undefined;
    };

export type NamedLocalMcpServerConfig = LocalMcpServerConfig & {
  readonly name: string;
};

export interface LocalBridgedMcpServerMap {
  readonly servers: Record<string, LocalMcpServerConfig>;
  close(this: void): Promise<void>;
}

export interface LocalBridgedMcpServerList {
  readonly servers: McpServer[];
  close(this: void): Promise<void>;
}

const DEFAULT_SHIM_PATH = join(import.meta.dirname, "local-shim.mjs");

function hasNonEmptyRecord(
  record: Readonly<Record<string, string>> | undefined,
): boolean {
  return record !== undefined && Object.keys(record).length > 0;
}

function shimLaunchOf(
  endpoint: string,
  options: LocalBridgeOptions,
): { command: string; args: string[] } {
  const command = options.shimCommand ?? process.execPath;
  const shimPath = options.shimPath ?? DEFAULT_SHIM_PATH;
  const args = options.shimArgs
    ? [...options.shimArgs(endpoint)]
    : [shimPath, endpoint];
  return { command, args };
}

/** Every caller waits for the same shutdown, including the socket and tool server. */
function closeOnce(stop: () => Promise<void>): () => Promise<void> {
  let closing: Promise<void> | undefined = undefined;
  return async () => {
    closing ??= stop();
    await closing;
  };
}

interface SocketListenerHandle {
  readonly endpoint: string;
  close(this: void): Promise<void>;
}

async function listenPrivateSocket(
  onConnection: (socket: Socket, isClosed: () => boolean) => void,
  options: {
    endpoint?: string | undefined;
    onClose?: () => void | Promise<void>;
  },
): Promise<SocketListenerHandle> {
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
    socket.on("close", () => {
      sockets.delete(socket);
    });
    onConnection(socket, () => closed);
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
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
    throw error;
  }

  const close = closeOnce(async () => {
    closed = true;
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => {
        resolve();
      });
    });
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
    await options.onClose?.();
  });

  return { endpoint, close };
}

async function bridgeHttpServerConfig(
  name: string,
  target: {
    readonly url: string;
    readonly headers?: Readonly<Record<string, string>> | undefined;
  },
  warn: (message: string) => void,
  options: LocalBridgeOptions,
  onClose?: () => Promise<void>,
): Promise<LocalBridgedToolServer> {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BRIDGE_FETCH_TIMEOUT_MS;
  const maxLineBytes = options.maxLineBytes ?? MAX_STDIO_LINE_BYTES;
  const closeAbort = new AbortController();

  const listener = await listenPrivateSocket(
    (socket, isClosed) => {
      let mcpSessionId: string | null = null;
      let inFlight = 0;
      let inputEnded = false;

      const maybeEnd = (): void => {
        if (inputEnded && inFlight === 0 && !socket.destroyed) {
          socket.end();
        }
      };

      const writeLines = (lines: readonly string[]): void => {
        if (lines.length === 0 || socket.destroyed || socket.writableEnded) {
          return;
        }
        socket.write(`${lines.join("\n")}\n`);
      };

      const forward = async (line: string): Promise<void> => {
        const result = await forwardJsonRpcOverHttp({
          fetchImpl,
          url: target.url,
          headers: target.headers,
          mcpSessionId,
          line,
          timeoutMs,
          errorCode: BRIDGE_JSONRPC_ERROR_CODE,
          signal: closeAbort.signal,
        });
        mcpSessionId = result.mcpSessionId;
        if (result.warning !== undefined && !isClosed()) {
          warn(`[mcp] local bridge (${name}): ${result.warning}`);
        }
        writeLines(result.lines);
      };

      const dispatch = (line: string): void => {
        if (line.trim() === "" || isClosed()) {
          return;
        }
        inFlight += 1;
        void forward(line).finally(() => {
          inFlight -= 1;
          maybeEnd();
        });
      };

      const reader = createBoundedLineReader({
        maxLineBytes,
        onLine: dispatch,
        onOverflow: (bytes) => {
          warn(
            `[mcp] local bridge (${name}): disconnecting client whose stdio line exceeded ${String(maxLineBytes)} bytes (${String(bytes)} bytes)`,
          );
          socket.destroy();
        },
      });

      socket.on("data", (chunk: Buffer) => {
        reader.push(chunk);
      });

      socket.on("end", () => {
        inputEnded = true;
        reader.flush();
        maybeEnd();
      });

      socket.on("error", () => {});
    },
    {
      endpoint: options.endpoint,
      onClose: async () => {
        closeAbort.abort();
        await onClose?.();
      },
    },
  );

  const launch = shimLaunchOf(listener.endpoint, options);
  return {
    endpoint: listener.endpoint,
    server: {
      name,
      command: launch.command,
      args: launch.args,
    },
    close: listener.close,
  };
}

async function bridgeStdioServerConfig(
  name: string,
  target: {
    readonly command: string;
    readonly args?: readonly string[] | undefined;
    readonly env?: Readonly<Record<string, string>> | undefined;
    readonly cwd?: string | undefined;
  },
  warn: (message: string) => void,
  options: LocalBridgeOptions,
): Promise<LocalBridgedToolServer> {
  const maxLineBytes = options.maxLineBytes ?? MAX_STDIO_LINE_BYTES;
  const children = new Set<ChildProcess>();

  const terminateChild = (child: ChildProcess): void => {
    children.delete(child);
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }, 250).unref();
  };

  const listener = await listenPrivateSocket(
    (socket, isClosed) => {
      let spawned: ChildProcess | null = null;
      try {
        spawned = spawn(target.command, [...(target.args ?? [])], {
          ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
          env: {
            ...process.env,
            ...target.env,
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        const message = `failed to spawn MCP server ${name}: ${error instanceof Error ? error.message : String(error)}`;
        warn(`[mcp] local bridge (${name}): ${message}`);
        socket.destroy();
        return;
      }
      const child = spawned;
      children.add(child);
      const pendingIds = new Set<number | string>();
      let closedReason: string | null = null;
      child.stdin?.on("error", () => {});

      const reader = createBoundedLineReader({
        maxLineBytes,
        onLine: (line) => {
          if (isClosed()) {
            return;
          }
          const ids = jsonRpcIdsOf(line);
          const deadReason =
            closedReason ??
            (child.exitCode !== null ||
            child.signalCode !== null ||
            child.stdin === null ||
            child.stdin.destroyed ||
            child.stdin.writableEnded
              ? `MCP server ${name} exited before answering`
              : null);
          if (deadReason !== null) {
            const errors = jsonRpcErrorLines(
              ids,
              BRIDGE_JSONRPC_ERROR_CODE,
              deadReason,
            );
            if (
              errors.length > 0 &&
              !socket.destroyed &&
              !socket.writableEnded
            ) {
              socket.write(`${errors.join("\n")}\n`);
            }
            return;
          }
          for (const id of ids) {
            pendingIds.add(id);
          }
          child.stdin?.write(`${line}\n`);
        },
        onOverflow: (bytes) => {
          warn(
            `[mcp] local bridge (${name}): disconnecting client whose stdio line exceeded ${String(maxLineBytes)} bytes (${String(bytes)} bytes)`,
          );
          terminateChild(child);
          socket.destroy();
        },
      });

      const outReader = createBoundedLineReader({
        maxLineBytes,
        onLine: (line) => {
          for (const id of jsonRpcIdsOf(line)) {
            pendingIds.delete(id);
          }
          if (!socket.destroyed && !socket.writableEnded) {
            socket.write(`${line}\n`);
          }
        },
        onOverflow: (bytes) => {
          warn(
            `[mcp] local bridge (${name}): MCP server stdout line exceeded ${String(maxLineBytes)} bytes (${String(bytes)} bytes)`,
          );
          terminateChild(child);
          socket.destroy();
        },
      });

      child.stdout?.on("data", (chunk: Buffer) => {
        outReader.push(chunk);
      });
      child.stderr?.on("data", () => {});
      child.on("error", (error) => {
        closedReason = `MCP server ${name} failed to start: ${error.message}`;
        warn(`[mcp] local bridge (${name}): ${closedReason}`);
        if (pendingIds.size > 0 && !socket.destroyed && !socket.writableEnded) {
          const errors = jsonRpcErrorLines(
            [...pendingIds],
            BRIDGE_JSONRPC_ERROR_CODE,
            closedReason,
          );
          pendingIds.clear();
          socket.write(`${errors.join("\n")}\n`);
        }
      });
      child.on("exit", () => {
        closedReason ??= `MCP server ${name} exited before answering`;
      });
      child.on("close", () => {
        children.delete(child);
        closedReason ??= `MCP server ${name} exited before answering`;
        outReader.flush();
        if (
          pendingIds.size > 0 &&
          !isClosed() &&
          !socket.destroyed &&
          !socket.writableEnded
        ) {
          const errors = jsonRpcErrorLines(
            [...pendingIds],
            BRIDGE_JSONRPC_ERROR_CODE,
            closedReason,
          );
          pendingIds.clear();
          socket.write(`${errors.join("\n")}\n`);
        }
        if (!socket.destroyed && !socket.writableEnded) {
          socket.end();
        }
      });

      socket.on("data", (chunk: Buffer) => {
        reader.push(chunk);
      });
      socket.on("end", () => {
        reader.flush();
        child.stdin?.end();
      });
      socket.on("close", () => {
        terminateChild(child);
      });
      socket.on("error", () => {});
    },
    {
      onClose: () => {
        for (const child of children) {
          terminateChild(child);
        }
      },
    },
  );

  const launch = shimLaunchOf(listener.endpoint, options);
  return {
    endpoint: listener.endpoint,
    server: {
      name,
      command: launch.command,
      args: launch.args,
    },
    close: listener.close,
  };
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
  const bridged = await bridgeHttpServerConfig(
    served.server.name,
    served.server,
    warn,
    options,
    async () => {
      await served.close();
    },
  );
  return bridged;
}

/**
 * The CLI keeps the same stdio shim for its lifetime. When the Host changes,
 * redirect future lines and fail any unanswered calls without replaying them.
 */
export async function relayLocalTools(endpoint: string): Promise<{
  args: string[];
  rebind: (next: string) => void;
  close: () => Promise<void>;
}> {
  const connections = new Set<() => void>();
  const listener = await listenPrivateSocket((shim) => {
    let host: Socket | null = null;
    const pending = new Set<number | string>();
    const finish = (): void => {
      if (shim.readableEnded && pending.size === 0) {
        shim.end();
      }
    };
    const disconnect = (): void => {
      host?.destroy();
      host = null;
      if (!shim.destroyed && !shim.writableEnded && pending.size > 0) {
        for (const line of jsonRpcErrorLines(
          [...pending],
          BRIDGE_JSONRPC_ERROR_CODE,
          "Task host disconnected",
        )) {
          shim.write(`${line}\n`);
        }
      }
      pending.clear();
      finish();
    };
    connections.add(disconnect);
    const connect = (): Socket => {
      const socket = createConnection(endpoint);
      const output = createBoundedLineReader({
        maxLineBytes: MAX_STDIO_LINE_BYTES,
        onLine: (line) => {
          if (host !== socket) {
            return;
          }
          for (const id of jsonRpcIdsOf(line)) {
            pending.delete(id);
          }
          shim.write(`${line}\n`);
          finish();
        },
        onOverflow: () => {
          socket.destroy();
        },
      });
      socket.on("data", (chunk: Buffer) => {
        output.push(chunk);
      });
      socket.on("error", () => {});
      socket.on("end", () => {
        if (host === socket) {
          output.flush();
        }
      });
      socket.on("close", () => {
        if (host === socket) {
          output.flush();
          disconnect();
        }
      });
      return socket;
    };
    const input = createBoundedLineReader({
      maxLineBytes: MAX_STDIO_LINE_BYTES,
      onLine: (line) => {
        host ??= connect();
        for (const id of jsonRpcIdsOf(line)) {
          pending.add(id);
        }
        host.write(`${line}\n`);
      },
      onOverflow: () => {
        shim.destroy();
      },
    });
    shim.on("data", (chunk: Buffer) => {
      input.push(chunk);
    });
    shim.on("error", () => {});
    shim.on("end", () => {
      input.flush();
      finish();
    });
    shim.on("close", () => {
      connections.delete(disconnect);
      disconnect();
    });
  }, {});
  return {
    args: shimLaunchOf(listener.endpoint, {}).args,
    rebind: (next) => {
      if (endpoint !== next) {
        endpoint = next;
        for (const disconnect of connections) {
          disconnect();
        }
      }
    },
    close: listener.close,
  };
}

type LocalServers =
  | readonly (McpServer | NamedLocalMcpServerConfig)[]
  | Readonly<Record<string, LocalMcpServerConfig>>;

function namedList(
  servers: LocalServers,
): servers is readonly (McpServer | NamedLocalMcpServerConfig)[] {
  return Array.isArray(servers);
}

/**
 * Wrap a list or named map of MCP server configurations so every credentialed
 * `http` / `sse` server (such as the `yuki-mcp` Hub carrying `Authorization`
 * headers, or any `sse` server) and every credentialed `stdio` server carrying
 * non-empty `env` is replaced by a credential-free local `stdio` shim over a
 * private `0600` Unix domain socket or Windows named pipe.
 *
 * Unauthenticated `http` and `stdio` entries pass through unchanged. Closing
 * the returned handle tears down all sockets created for this session without
 * stopping shared upstream HTTP hubs.
 */
export function bridgeLocalMcpServers(
  servers: readonly (McpServer | NamedLocalMcpServerConfig)[],
  warn: (message: string) => void,
  options?: LocalBridgeOptions,
): Promise<LocalBridgedMcpServerList>;
export function bridgeLocalMcpServers(
  servers: Readonly<Record<string, LocalMcpServerConfig>>,
  warn: (message: string) => void,
  options?: LocalBridgeOptions,
): Promise<LocalBridgedMcpServerMap>;
export async function bridgeLocalMcpServers(
  servers: LocalServers,
  warn: (message: string) => void,
  options: LocalBridgeOptions = {},
): Promise<LocalBridgedMcpServerList | LocalBridgedMcpServerMap> {
  const closers: (() => Promise<void>)[] = [];
  const closeAll = closeOnce(async () => {
    await Promise.allSettled(
      closers.splice(0).map(async (close) => {
        await close();
      }),
    );
  });

  const perServerOptions: LocalBridgeOptions = {
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.shimPath === undefined ? {} : { shimPath: options.shimPath }),
    ...(options.shimCommand === undefined
      ? {}
      : { shimCommand: options.shimCommand }),
    ...(options.shimArgs === undefined ? {} : { shimArgs: options.shimArgs }),
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.maxLineBytes === undefined
      ? {}
      : { maxLineBytes: options.maxLineBytes }),
  };

  async function prepare(
    name: string,
    entry: LocalMcpServerConfig,
  ): Promise<McpServer> {
    if ("url" in entry) {
      if (entry.type === "http" && !hasNonEmptyRecord(entry.headers)) {
        return {
          name,
          type: "http",
          url: entry.url,
          ...(entry.origin === undefined ? {} : { origin: entry.origin }),
        };
      }
      const http = await bridgeHttpServerConfig(
        name,
        entry,
        warn,
        perServerOptions,
      );
      closers.push(http.close);
      return http.server;
    }
    if (!hasNonEmptyRecord(entry.env)) {
      // OAR's list form omits the stdio tag and empty environment.
      return {
        name,
        command: entry.command,
        ...(entry.args === undefined ? {} : { args: [...entry.args] }),
      };
    }
    const stdio = await bridgeStdioServerConfig(
      name,
      entry,
      warn,
      perServerOptions,
    );
    closers.push(stdio.close);
    return stdio.server;
  }

  try {
    if (namedList(servers)) {
      const out: McpServer[] = [];
      for (const entry of servers) {
        out.push(await prepare(entry.name, entry));
      }
      return { servers: out, close: closeAll };
    }

    const outRecord: Record<string, LocalMcpServerConfig> = {};
    for (const [name, entry] of Object.entries(servers)) {
      const ready = await prepare(name, entry);
      if ("url" in ready) {
        outRecord[name] = {
          type: "http",
          url: ready.url,
          ...(ready.origin === undefined ? {} : { origin: ready.origin }),
        };
        continue;
      }
      // Only a direct command keeps the caller's cwd and optional stdio tag.
      const direct = "command" in entry && !hasNonEmptyRecord(entry.env);
      outRecord[name] = {
        ...(direct && entry.type === "stdio" ? { type: "stdio" } : {}),
        command: ready.command,
        ...(ready.args === undefined ? {} : { args: ready.args }),
        ...(direct && entry.cwd !== undefined ? { cwd: entry.cwd } : {}),
      };
    }
    return { servers: outRecord, close: closeAll };
  } catch (error) {
    await closeAll();
    throw error;
  }
}
