#!/usr/bin/env node
/*
 * Lightweight stdio MCP shim for the local SessionBroker.
 * Speaks the exact 13-byte frame protocol of `@yuki/remote-protocol` over a
 * direct Unix socket / Windows named pipe, staying alive on `mcp.hostLost`
 * so running CLIs survive Yuki host restarts seamlessly.
 */
import { createBoundedLineReader } from "@yuki/mcp-bridge/line-reader";
import { createConnection } from "node:net";

import {
  encodeFrame,
  FrameDecoder,
  FrameType,
  MAX_FRAME,
} from "@yuki/remote-protocol/frames";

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

let frameId = 0;
const decoder = new FrameDecoder();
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
  if (ended) {
    return;
  }
  try {
    socket.write(
      encodeFrame(
        FrameType.Regular,
        frameId,
        0,
        JSON.stringify({ jsonrpc: "2.0", method, params }),
      ),
    );
  } catch {
    socket.destroy();
    finish(1);
  }
};

// Queue stdin behind mcp.open even if the CLI immediately writes and closes.
process.stdin.pause();
socket.once("connect", () => {
  send("mcp.open", { bridgeId, pid: process.pid, ppid: process.ppid });
  process.stdin.resume();
});

function deliver(frames) {
  for (const { type, payload } of frames) {
    if (type !== FrameType.Regular && type !== FrameType.Handshake) {
      continue;
    }
    let message;
    try {
      message = JSON.parse(payload.toString("utf8"));
    } catch {
      continue;
    }
    if (
      message === null ||
      typeof message !== "object" ||
      !("method" in message)
    ) {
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
}

socket.on("data", (chunk) => {
  try {
    deliver(decoder.feed(chunk));
    while (decoder.hasPending) {
      if (ended) {
        break;
      }
      deliver(decoder.flush());
    }
  } catch {
    socket.destroy();
    finish(1);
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
