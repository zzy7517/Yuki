import { createConnection } from "node:net";

import {
  createBoundedLineReader,
  MAX_STDIO_LINE_BYTES,
} from "./line-reader.mjs";

/** @param {number | undefined} [explicit] */
export function resolveMaxLineBytes(explicit) {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const fromEnv = Number(process.env.YUKI_MCP_SHIM_MAX_LINE_BYTES);
  return Number.isFinite(fromEnv) && fromEnv > 0
    ? fromEnv
    : MAX_STDIO_LINE_BYTES;
}

/**
 * Connect the current CLI's stdio to the bridge on this machine.
 * @param {string} endpoint
 * @param {string} label
 * @param {number | undefined} [limit]
 */
export function runSocketShim(endpoint, label, limit) {
  if (!endpoint) {
    process.exit(1);
  }
  const maxLineBytes = resolveMaxLineBytes(limit);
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
    process.stderr.write(`${label}: ${error.message}\n`);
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
    maxLineBytes,
    onLine(line) {
      if (!ended && !socket.destroyed && !socket.writableEnded) {
        socket.write(`${line}\n`);
      }
    },
    onOverflow(bytes) {
      failed = true;
      process.stderr.write(
        `${label}: stdio line exceeded maximum length (${bytes} > ${maxLineBytes} bytes)\n`,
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
}
