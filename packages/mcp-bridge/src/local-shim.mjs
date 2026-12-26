/*
 * Local stdio MCP shim for runtimes that refuse `mcpServerCredentials` (such as
 * Antigravity, whose conversation database persists MCP `env` and `headers` in
 * plain text). The host listens on a private Unix socket or Windows named pipe
 * (`packages/mcp-bridge/src/local-bridge.ts`) and injects the Bearer token or env
 * secrets only on the host side; this process carries no secret in its
 * arguments or environment.
 *
 * Plain JavaScript using only `node:net`, spawned with the host's `process.execPath`.
 */
import { createConnection } from "node:net";

const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;
const configuredMax = Number(process.env.YUKI_MCP_SHIM_MAX_LINE_BYTES);
const MAX_LINE_BYTES =
  Number.isFinite(configuredMax) && configuredMax > 0
    ? configuredMax
    : DEFAULT_MAX_LINE_BYTES;

const endpoint = process.argv[2];
if (endpoint === undefined || endpoint === "") {
  process.exit(1);
}

const socket = createConnection(endpoint);
let failed = false;
let ended = false;

const finish = (code) => {
  if (ended) return;
  ended = true;
  process.stdout.end(() => process.exit(code));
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

let parts = [];
let bufferedBytes = 0;

const resetBuffer = () => {
  parts = [];
  bufferedBytes = 0;
};

const failOverflow = (bytes) => {
  failed = true;
  resetBuffer();
  process.stderr.write(
    `yuki local mcp shim: stdio line exceeded maximum length (${bytes} > ${MAX_LINE_BYTES} bytes)\n`,
  );
  socket.destroy();
  finish(1);
};

const emitLine = (buf) => {
  const end =
    buf.length > 0 && buf[buf.length - 1] === 0x0d
      ? buf.length - 1
      : buf.length;
  if (end > MAX_LINE_BYTES) {
    failOverflow(end);
    return false;
  }
  if (end === 0) return true;
  const line = buf.subarray(0, end).toString("utf8");
  if (line.trim() !== "" && !socket.destroyed && !socket.writableEnded) {
    socket.write(`${line}\n`);
  }
  return true;
};

process.stdin.on("data", (chunk) => {
  if (ended || chunk.length === 0) return;
  let offset = 0;
  while (offset < chunk.length) {
    const cut = chunk.indexOf(0x0a, offset);
    if (cut === -1) {
      const tail = chunk.subarray(offset);
      const nextBytes = bufferedBytes + tail.length;
      if (nextBytes > MAX_LINE_BYTES) {
        failOverflow(nextBytes);
        return;
      }
      parts.push(tail);
      bufferedBytes = nextBytes;
      return;
    }
    const head = chunk.subarray(offset, cut);
    const total = bufferedBytes + head.length;
    const effective =
      total > 0 &&
      (head.length > 0
        ? head[head.length - 1] === 0x0d
        : (parts.at(-1)?.at(-1) ?? 0) === 0x0d)
        ? total - 1
        : total;
    if (effective > MAX_LINE_BYTES) {
      failOverflow(effective);
      return;
    }
    const full = parts.length === 0 ? head : Buffer.concat([...parts, head]);
    resetBuffer();
    if (!emitLine(full)) return;
    offset = cut + 1;
  }
});

process.stdin.on("end", () => {
  if (ended) return;
  if (bufferedBytes > 0) {
    const full = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    resetBuffer();
    if (!emitLine(full)) return;
  }
  if (!socket.destroyed && !socket.writableEnded) {
    socket.end();
  }
});

process.stdin.on("error", () => {
  socket.destroy();
  finish(1);
});
