/*
 * Local stdio MCP shim for runtimes that refuse `mcpServerCredentials` (such as
 * Antigravity, whose conversation database persists MCP `env` and `headers` in
 * plain text). The host listens on a private Unix socket or Windows named pipe
 * (`apps/host/src/mcp/local-bridge.ts`) and injects the Bearer token only on
 * the host side; this process carries no secret in its arguments or environment.
 *
 * Plain JavaScript using only `node:net`, spawned with the host's `process.execPath`.
 */
import { createConnection } from "node:net";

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

let pending = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    const cut = pending.indexOf(0x0a);
    if (cut === -1) break;
    const line = pending.subarray(0, cut).toString("utf8").replace(/\r$/, "");
    pending = pending.subarray(cut + 1);
    if (line.trim() !== "" && !socket.destroyed && !socket.writableEnded) {
      socket.write(`${line}\n`);
    }
  }
});

process.stdin.on("end", () => {
  const trailing = pending.toString("utf8").replace(/\r$/, "");
  if (trailing.trim() !== "" && !socket.destroyed && !socket.writableEnded) {
    socket.write(`${trailing}\n`);
  }
  if (!socket.destroyed && !socket.writableEnded) {
    socket.end();
  }
});

process.stdin.on("error", () => {
  socket.destroy();
  finish(1);
});
