/*
 * Local stdio MCP shim for runtimes that refuse `mcpServerCredentials` (such as
 * Antigravity, whose conversation database persists MCP `env` and `headers` in
 * plain text). The host listens on a private Unix socket or Windows named pipe
 * (`packages/mcp-bridge/src/local-bridge.ts`) and injects the Bearer token or env
 * secrets only on the host side; this process carries no secret in its
 * arguments or environment.
 *
 * Plain JavaScript using Node built-ins and the shared line reader, spawned with the host's `process.execPath`.
 */
import { createConnection } from "node:net";

import {
  createBoundedLineReader,
  MAX_STDIO_LINE_BYTES,
} from "./line-reader.mjs";

const configuredMax = Number(process.env.YUKI_MCP_SHIM_MAX_LINE_BYTES);
const MAX_LINE_BYTES =
  Number.isFinite(configuredMax) && configuredMax > 0
    ? configuredMax
    : MAX_STDIO_LINE_BYTES;

const endpoint = process.argv[2];
if (endpoint === undefined || endpoint === "") {
  process.exit(1);
}

const socket = createConnection(endpoint);
let failed = false;
let ended = false;

/** @param {number} code */
const finish = (code) => {
  if (ended) {
    return;
  }
  ended = true;
  process.stdout.end(() => {
    process.exit(code);
  });
  setTimeout(() => process.exit(code), 200).unref();
};

socket.on("error", (error) => {
  failed = true;
  process.stderr.write(`yuki local mcp shim: ${error.message}\n`);
  finish(1);
});

socket.on("close", () => {
  finish(failed ? 1 : 0);
});

socket.pipe(process.stdout, { end: false });

process.stdout.on("error", () => {
  socket.destroy();
  finish(1);
});

const reader = createBoundedLineReader({
  maxLineBytes: MAX_LINE_BYTES,
  onLine(line) {
    if (!ended && !socket.destroyed && !socket.writableEnded) {
      socket.write(`${line}\n`);
    }
  },
  onOverflow(bytes) {
    failed = true;
    process.stderr.write(
      `yuki local mcp shim: stdio line exceeded maximum length (${bytes} > ${MAX_LINE_BYTES} bytes)\n`,
    );
    socket.destroy();
    finish(1);
  },
});

process.stdin.on("data", (chunk) => {
  if (!ended && Buffer.isBuffer(chunk)) {
    reader.push(chunk);
  }
});

process.stdin.on("end", () => {
  if (ended) {
    return;
  }
  reader.flush();
  if (!socket.destroyed && !socket.writableEnded) {
    socket.end();
  }
});

process.stdin.on("error", () => {
  socket.destroy();
  finish(1);
});
