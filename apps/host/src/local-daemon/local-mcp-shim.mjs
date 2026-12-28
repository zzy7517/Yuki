#!/usr/bin/env node
/*
 * Lightweight stdio MCP shim for the local SessionBroker.
 * Speaks the exact 13-byte frame protocol of `@yuki/remote-protocol` over a
 * direct Unix socket / Windows named pipe, staying alive on `mcp.hostLost`
 * so running CLIs survive Yuki host restarts seamlessly.
 */
import { createBoundedLineReader } from "@yuki/mcp-bridge/line-reader";
import { createConnection } from "node:net";

const HEADER = 13;
const FRAME_REGULAR = 1;
const FRAME_HANDSHAKE = 2;
const MAX_FRAME = 4 * 1024 * 1024;
const MAX_RETAINED = MAX_FRAME + HEADER + 1024 * 1024;

function option(name) {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
}

const bridgeId = option("--bridge");
const socketPath = option("--socket");
if (!bridgeId || !socketPath) {
  process.stderr.write(
    "yuki local-mcp-shim: requires --bridge <id> and --socket <path>\n",
  );
  process.exit(2);
}

function encodeJson(message, id) {
  const payload = Buffer.from(JSON.stringify(message), "utf8");
  const frame = Buffer.allocUnsafe(HEADER + payload.length);
  frame.writeUInt8(FRAME_REGULAR, 0);
  frame.writeUInt32BE(id >>> 0, 1);
  frame.writeUInt32BE(0, 5);
  frame.writeUInt32BE(payload.length, 9);
  payload.copy(frame, HEADER);
  return frame;
}

let frameId = 0;
let buffer = Buffer.alloc(0);
let ended = false;

function finish(code) {
  if (ended) {
    return;
  }
  ended = true;
  process.stdout.end(() => process.exit(code));
  setTimeout(() => process.exit(code), 200).unref();
}

const socket = createConnection(socketPath);
socket.on("error", (error) => {
  process.stderr.write(
    `yuki local-mcp-shim: cannot reach broker on ${socketPath}: ${error.message}\n`,
  );
  finish(1);
});

const send = (method, params) => {
  frameId += 1;
  const frame = encodeJson({ jsonrpc: "2.0", method, params }, frameId);
  if (frame.length > HEADER + MAX_FRAME) {
    socket.destroy();
    finish(1);
    return;
  }
  if (!ended) {
    socket.write(frame);
  }
};

// Queue stdin behind mcp.open even if the CLI immediately writes and closes.
process.stdin.pause();
socket.once("connect", () => {
  send("mcp.open", { bridgeId, pid: process.pid, ppid: process.ppid });
  process.stdin.resume();
});

socket.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  if (buffer.length > MAX_RETAINED) {
    finish(1);
    return;
  }
  while (buffer.length >= HEADER) {
    const type = buffer.readUInt8(0);
    const length = buffer.readUInt32BE(9);
    if (length > MAX_FRAME) {
      finish(1);
      return;
    }
    if (buffer.length < HEADER + length) {
      break;
    }
    const payload = buffer.subarray(HEADER, HEADER + length);
    buffer = buffer.subarray(HEADER + length);
    if (type !== FRAME_REGULAR && type !== FRAME_HANDSHAKE) {
      continue;
    }
    let message;
    try {
      message = JSON.parse(payload.toString("utf8"));
    } catch {
      continue;
    }
    if (!("method" in message)) {
      continue;
    }
    const params = message.params ?? {};
    if (message.method === "mcp.write" && typeof params.data === "string") {
      const data = params.data;
      process.stdout.write(data.endsWith("\n") ? data : `${data}\n`);
    } else if (message.method === "mcp.close") {
      process.stderr.write(
        `yuki local-mcp-shim: ${String(params.reason ?? "closed by host")}\n`,
      );
      socket.end();
      finish(1);
    }
    // `mcp.hostLost`: stay alive so the CLI keeps its MCP server across host restarts.
  }
});

socket.on("end", () => {
  process.stderr.write("yuki local-mcp-shim: broker closed connection\n");
  finish(1);
});

const reader = createBoundedLineReader({
  maxLineBytes: MAX_FRAME,
  onLine(line) {
    send("mcp.write", { bridgeId, data: line });
  },
  onOverflow() {
    socket.destroy();
    finish(1);
  },
});
process.stdin.on("data", (chunk) => {
  if (!ended) {
    reader.push(chunk);
  }
});
process.stdin.on("end", () => {
  if (ended) {
    return;
  }
  reader.flush();
  send("mcp.close", {
    bridgeId,
    reason: "stdin ended: the CLI closed the MCP server",
  });
  socket.end(() => finish(0));
});
process.stdin.on("error", () => {
  finish(1);
});
process.stdout.on("error", () => {
  finish(1);
});
