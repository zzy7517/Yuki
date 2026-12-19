/*
 * `mcp --bridge <id>`: the stdio MCP server a coding CLI starts on the remote machine, for the
 * tools the Yuki host has (the task board, asking the user, ...). The CLI speaks MCP's stdio
 * transport to it, a JSON-RPC 2.0 message to a line; each line is carried to the daemon as a
 * frame and by the daemon over the SSH connection to the host, which turns it into a request to
 * its own `serveMcpTools` (the host's `ssh/remote.ts`; the bearer token stays on the host).
 * Answers come back the same way and are written to the CLI as the line it expects.
 *
 * The shim knows no tool and holds no secret: it is a pipe with a name in it.
 *
 * It outlives the host's connection on purpose (the spike's finding): when the host goes, the
 * daemon tells it `mcp.hostLost`, and a call waiting on an answer gets an error at once, but the
 * process stays, since a CLI whose MCP server dies in the middle of a turn waits on it forever.
 * When the host is back, the calls go through again.
 */
import { createConnection, type Socket } from "node:net";
import { encodeJson, errorMessage, FrameDecoder, parseJson } from "./protocol";
import { paths as defaultPaths, type Paths } from "./self";

interface ShimOptions {
  readonly bridgeId: string;
  readonly paths?: Paths;
}

export async function runMcpShim(options: ShimOptions): Promise<void> {
  const bridgeId = options.bridgeId;
  const socketPath = (options.paths ?? defaultPaths()).socket;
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
      attempt.once("connect", () => resolve(attempt));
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
      frames = [...decoder.feed(chunk), ...decoder.flush()];
    } catch {
      finish(1);
      return;
    }
    for (const frame of frames) {
      if (frame.type !== 1 && frame.type !== 2) {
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
  let pending = Buffer.alloc(0);
  stdin.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const cut = pending.indexOf(0x0a);
      if (cut === -1) {
        return;
      }
      const line = pending.subarray(0, cut).toString("utf8").replace(/\r$/, "");
      pending = pending.subarray(cut + 1);
      if (line.trim() !== "") {
        send("mcp.write", { bridgeId, data: line });
      }
    }
  });
  stdin.on("end", () => {
    send("mcp.close", {
      bridgeId,
      reason: "stdin ended: the CLI closed the MCP server",
    });
    // Give the daemon a moment to take the last frames, then go.
    socket.end();
    finish(0);
  });
  stdin.on("error", () => finish(1));
  stdout.on("error", () => finish(1));
}
