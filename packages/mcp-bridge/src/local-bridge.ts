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
import type { McpServer } from "@botiverse/oar";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
  readonly server: LocalStdioMcpServer;
  close(): Promise<void>;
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
  close(): Promise<void>;
}

export interface LocalBridgedMcpServerList {
  readonly servers: McpServer[];
  close(): Promise<void>;
}

const DEFAULT_SHIM_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "local-shim.mjs",
);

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

interface SocketListenerHandle {
  readonly endpoint: string;
  close(): Promise<void>;
}

async function listenPrivateSocket(
  onConnection: (socket: Socket, isClosed: () => boolean) => void,
  options: { endpoint?: string | undefined; onClose?: () => Promise<void> },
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

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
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
    })());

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

      socket.on("error", () => undefined);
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
    }, 250).unref?.();
  };

  const listener = await listenPrivateSocket(
    (socket, isClosed) => {
      let child: ChildProcess;
      try {
        child = spawn(target.command, [...(target.args ?? [])], {
          ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
          env: {
            ...process.env,
            ...(target.env ?? {}),
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (error) {
        const message = `failed to spawn MCP server ${name}: ${error instanceof Error ? error.message : String(error)}`;
        warn(`[mcp] local bridge (${name}): ${message}`);
        socket.destroy();
        return;
      }
      children.add(child);
      const pendingIds = new Set<number | string>();
      let spawnFailed: string | null = null;

      const reader = createBoundedLineReader({
        maxLineBytes,
        onLine: (line) => {
          if (isClosed()) {
            return;
          }
          const ids = jsonRpcIdsOf(line);
          if (spawnFailed !== null) {
            const errors = jsonRpcErrorLines(
              ids,
              BRIDGE_JSONRPC_ERROR_CODE,
              spawnFailed,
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
          if (
            child.stdin !== null &&
            !child.stdin.destroyed &&
            !child.stdin.writableEnded
          ) {
            child.stdin.write(`${line}\n`);
          }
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
      child.stderr?.on("data", () => undefined);
      child.on("error", (error) => {
        spawnFailed = `MCP server ${name} failed to start: ${error.message}`;
        warn(`[mcp] local bridge (${name}): ${spawnFailed}`);
        if (pendingIds.size > 0 && !socket.destroyed && !socket.writableEnded) {
          const errors = jsonRpcErrorLines(
            [...pendingIds],
            BRIDGE_JSONRPC_ERROR_CODE,
            spawnFailed,
          );
          pendingIds.clear();
          socket.write(`${errors.join("\n")}\n`);
        }
      });
      child.on("close", () => {
        children.delete(child);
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
            spawnFailed ?? `MCP server ${name} exited before answering`,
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
      socket.on("error", () => undefined);
    },
    {
      onClose: async () => {
        for (const child of [...children]) {
          terminateChild(child);
        }
      },
    },
  );

  const launch = shimLaunchOf(listener.endpoint, options);
  return {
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
  return bridgeHttpServerConfig(
    served.server.name,
    served.server,
    warn,
    options,
    () => served.close(),
  );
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
  servers:
    | readonly (McpServer | NamedLocalMcpServerConfig)[]
    | Readonly<Record<string, LocalMcpServerConfig>>,
  warn: (message: string) => void,
  options: LocalBridgeOptions = {},
): Promise<LocalBridgedMcpServerList | LocalBridgedMcpServerMap> {
  const closers: (() => Promise<void>)[] = [];
  let closing: Promise<void> | undefined;
  const closeAll = (): Promise<void> =>
    (closing ??= Promise.allSettled(
      closers.splice(0).map((close) => close()),
    ).then(() => undefined));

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

  try {
    if (Array.isArray(servers)) {
      const out: McpServer[] = [];
      for (const entry of servers as readonly (
        | McpServer
        | NamedLocalMcpServerConfig
      )[]) {
        if ("url" in entry && (entry.type === "http" || entry.type === "sse")) {
          if (entry.type === "sse" || hasNonEmptyRecord(entry.headers)) {
            const bridged = await bridgeHttpServerConfig(
              entry.name,
              entry,
              warn,
              perServerOptions,
            );
            closers.push(bridged.close);
            out.push(bridged.server);
          } else {
            out.push({
              name: entry.name,
              type: "http",
              url: entry.url,
              ...(entry.origin === undefined ? {} : { origin: entry.origin }),
            });
          }
          continue;
        }
        const stdioEntry = entry as Extract<
          NamedLocalMcpServerConfig,
          { command: string }
        >;
        if (hasNonEmptyRecord(stdioEntry.env)) {
          const bridged = await bridgeStdioServerConfig(
            stdioEntry.name,
            stdioEntry,
            warn,
            perServerOptions,
          );
          closers.push(bridged.close);
          out.push(bridged.server);
        } else {
          // Strip `type` and empty `env` so OAR recognizes it as a credential-free stdio server.
          out.push({
            name: stdioEntry.name,
            command: stdioEntry.command,
            ...(stdioEntry.args === undefined
              ? {}
              : { args: [...stdioEntry.args] }),
          });
        }
      }
      return { servers: out, close: closeAll };
    }

    const recordInput = servers as Readonly<
      Record<string, LocalMcpServerConfig>
    >;
    const outRecord: Record<string, LocalMcpServerConfig> = {};
    for (const [name, entry] of Object.entries(recordInput)) {
      if ("url" in entry) {
        if (entry.type === "sse" || hasNonEmptyRecord(entry.headers)) {
          const bridged = await bridgeHttpServerConfig(
            name,
            entry,
            warn,
            perServerOptions,
          );
          closers.push(bridged.close);
          outRecord[name] = {
            command: bridged.server.command,
            ...(bridged.server.args === undefined
              ? {}
              : { args: bridged.server.args }),
          };
        } else {
          outRecord[name] = {
            type: "http",
            url: entry.url,
            ...(entry.origin === undefined ? {} : { origin: entry.origin }),
          };
        }
        continue;
      }
      if (hasNonEmptyRecord(entry.env)) {
        const bridged = await bridgeStdioServerConfig(
          name,
          entry,
          warn,
          perServerOptions,
        );
        closers.push(bridged.close);
        outRecord[name] = {
          command: bridged.server.command,
          ...(bridged.server.args === undefined
            ? {}
            : { args: bridged.server.args }),
        };
      } else {
        outRecord[name] = {
          ...(entry.type === "stdio" ? { type: "stdio" } : {}),
          command: entry.command,
          ...(entry.args === undefined ? {} : { args: [...entry.args] }),
          ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
        };
      }
    }
    return { servers: outRecord, close: closeAll };
  } catch (error) {
    await closeAll().catch(() => undefined);
    throw error;
  }
}
