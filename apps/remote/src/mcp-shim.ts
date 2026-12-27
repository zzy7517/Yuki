/*
 * `mcp --bridge <id>` / `mcp --local-socket <endpoint>`:
 *
 * 1. `--bridge <id>`: the stdio MCP server a coding CLI starts on the remote machine for the
 *    tools the Yuki host has (the task board, asking the user, ...). The CLI speaks MCP's stdio
 *    transport to it, a JSON-RPC 2.0 message to a line; each line is carried to the daemon as a
 *    frame and by the daemon over the SSH connection to the host, which turns it into a request to
 *    its own `serveMcpTools` (the host's `ssh/remote.ts`; the bearer token stays on the host).
 *
 * 2. `--local-socket <endpoint>`: the credential-free local stdio shim for runtimes on the remote
 *    machine that refuse `mcpServerCredentials` (such as Antigravity). Connects directly to a
 *    private `0600` Unix domain socket / named pipe hosted inside the remote daemon process
 *    (`bridgeLocalMcpServers`), keeping the remote library Hub's Bearer token inside the daemon.
 */
import { createConnection, type Socket } from "node:net";
import {
  createBoundedLineReader,
  jsonRpcErrorLines,
  jsonRpcIdsOf,
  MAX_STDIO_LINE_BYTES,
} from "@yuki/mcp-bridge/jsonrpc";
import {
  decodeAllFrames,
  encodeJson,
  ErrorCode,
  errorMessage,
  FrameDecoder,
  isJsonFrame,
  parseJson,
} from "@yuki/remote-protocol";
import { paths as defaultPaths, type Paths } from "./self";

interface ShimOptions {
  readonly bridgeId: string;
  readonly paths?: Paths;
  readonly maxLineBytes?: number;
}

export interface LocalSocketShimOptions {
  readonly endpoint: string;
  readonly maxLineBytes?: number;
}

function resolveMaxLineBytes(explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const fromEnv = Number(process.env.YUKI_MCP_SHIM_MAX_LINE_BYTES);
  return Number.isFinite(fromEnv) && fromEnv > 0
    ? fromEnv
    : MAX_STDIO_LINE_BYTES;
}

export async function runLocalSocketShim(
  options: LocalSocketShimOptions,
): Promise<void> {
  const { endpoint } = options;
  if (endpoint === "") {
    process.exit(1);
  }
  const maxLineBytes = resolveMaxLineBytes(options.maxLineBytes);
  const { stdin, stdout, stderr } = process;
  const socket = createConnection(endpoint);
  let failed = false;
  let ended = false;

  const finish = (code: number): void => {
    if (ended) {
      return;
    }
    ended = true;
    stdout.end(() => process.exit(code));
    setTimeout(() => process.exit(code), 200).unref();
  };

  socket.on("error", (error) => {
    failed = true;
    stderr.write(`yuki-remote local mcp shim: ${error.message}\n`);
    finish(1);
  });

  socket.on("close", () => {
    finish(failed ? 1 : 0);
  });

  socket.pipe(stdout, { end: false });

  stdout.on("error", () => {
    socket.destroy();
    finish(1);
  });

  const reader = createBoundedLineReader({
    maxLineBytes,
    onLine: (line) => {
      if (!socket.destroyed && !socket.writableEnded) {
        socket.write(`${line}\n`);
      }
    },
    onOverflow: (bytes) => {
      failed = true;
      stderr.write(
        `yuki-remote local mcp shim: stdio line exceeded maximum length (${String(bytes)} > ${String(maxLineBytes)} bytes)\n`,
      );
      socket.destroy();
      finish(1);
    },
  });

  stdin.on("data", (chunk: Buffer) => {
    reader.push(chunk);
  });

  stdin.on("end", () => {
    reader.flush();
    if (!socket.destroyed && !socket.writableEnded) {
      socket.end();
    }
  });

  stdin.on("error", () => {
    socket.destroy();
    finish(1);
  });
}

export async function runMcpShim(options: ShimOptions): Promise<void> {
  const bridgeId = options.bridgeId;
  const socketPath = (options.paths ?? defaultPaths()).socket;
  const maxLineBytes = resolveMaxLineBytes(options.maxLineBytes);
  const { stdin, stdout, stderr } = process;
  let frameId = 0;
  const send = (method: string, params: Record<string, unknown>): void => {
    frameId += 1;
    socket.write(encodeJson({ jsonrpc: "2.0", method, params }, frameId, 0));
  };
  let socket: Socket;
  try {
    socket = await new Promise<Socket>((resolve, reject) => {
      const attempt = createConnection(socketPath);
      attempt.once("connect", () => {
        resolve(attempt);
      });
      attempt.once("error", reject);
    });
  } catch (error) {
    stderr.write(
      `yuki-remote mcp: cannot reach the daemon on ${socketPath}: ${errorMessage(error)}\n`,
    );
    process.exit(1);
  }
  let ended = false;
  const finish = (code: number): void => {
    if (ended) {
      return;
    }
    ended = true;
    // Let the last line out before going.
    stdout.end(() => process.exit(code));
    setTimeout(() => process.exit(code), 200).unref();
  };
  const decoder = new FrameDecoder();
  socket.on("data", (chunk: Buffer) => {
    let frames;
    try {
      frames = decodeAllFrames(decoder, chunk);
    } catch {
      finish(1);
      return;
    }
    for (const frame of frames) {
      if (!isJsonFrame(frame)) {
        continue;
      }
      let message;
      try {
        message = parseJson(frame.payload);
      } catch {
        continue;
      }
      if (!("method" in message)) {
        continue;
      }
      const params = (message.params ?? {}) as Record<string, unknown>;
      if (message.method === "mcp.write" && typeof params.data === "string") {
        const data = params.data;
        stdout.write(data.endsWith("\n") ? data : `${data}\n`);
      } else if (message.method === "mcp.close") {
        stderr.write(
          `yuki-remote mcp: ${String(params.reason ?? "closed by the host")}\n`,
        );
        socket.end();
        finish(1);
      }
      // `mcp.hostLost`: nothing to do; a call in flight is answered with an error instead.
    }
  });
  socket.on("end", () => {
    // The daemon is gone: the CLI's MCP client sees its server go.
    stderr.write("yuki-remote mcp: the daemon closed the connection\n");
    finish(1);
  });
  socket.on("error", (error) => {
    stderr.write(`yuki-remote mcp: daemon socket error: ${error.message}\n`);
    finish(1);
  });

  send("mcp.open", { bridgeId, pid: process.pid });
  const reader = createBoundedLineReader({
    maxLineBytes,
    onLine: (line) => {
      try {
        send("mcp.write", { bridgeId, data: line });
      } catch (error) {
        const message = `MCP request exceeded remote frame limit: ${errorMessage(error)}`;
        stderr.write(`yuki-remote mcp: ${message}\n`);
        for (const errLine of jsonRpcErrorLines(
          jsonRpcIdsOf(line),
          ErrorCode.bad_request,
          message,
        )) {
          stdout.write(`${errLine}\n`);
        }
      }
    },
    onOverflow: (bytes) => {
      stderr.write(
        `yuki-remote mcp: stdio line exceeded maximum length (${String(bytes)} > ${String(maxLineBytes)} bytes)\n`,
      );
      socket.destroy();
      finish(1);
    },
  });

  stdin.on("data", (chunk: Buffer) => {
    reader.push(chunk);
  });
  stdin.on("end", () => {
    reader.flush();
    if (ended) {
      return;
    }
    try {
      send("mcp.close", {
        bridgeId,
        reason: "stdin ended: the CLI closed the MCP server",
      });
    } catch {
      // Socket already closed.
    }
    // Give the daemon a moment to take the last frames, then go.
    socket.end();
    finish(0);
  });
  stdin.on("error", () => {
    finish(1);
  });
  stdout.on("error", () => {
    finish(1);
  });
}
