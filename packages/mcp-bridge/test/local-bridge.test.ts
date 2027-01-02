import { createConnection, createServer, type Server } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  bridgeLocalMcpServers,
  relayLocalTools,
  type LocalMcpServerConfig,
} from "../src/local-bridge";

const warn = (message: string): void => {
  throw new Error(message);
};

it("keeps a plain command's cwd and stdio tag only in the named map", async () => {
  const script: LocalMcpServerConfig = {
    type: "stdio",
    command: "tools",
    cwd: "project",
    args: ["serve"],
    env: {},
  };
  const http: LocalMcpServerConfig = {
    type: "http",
    url: "http://127.0.0.1",
    origin: "serveMcpTools",
    headers: {},
  };
  const list = await bridgeLocalMcpServers(
    [
      { name: "script", ...script },
      { name: "http", ...http },
    ],
    warn,
  );
  const map = await bridgeLocalMcpServers({ script, http }, warn);
  try {
    expect(list.servers).toEqual([
      { name: "script", command: "tools", args: ["serve"] },
      { name: "http", type: "http", url: http.url, origin: "serveMcpTools" },
    ]);
    expect(map.servers).toEqual({
      script: {
        type: "stdio",
        command: "tools",
        args: ["serve"],
        cwd: "project",
      },
      http: { type: "http", url: http.url, origin: "serveMcpTools" },
    });
  } finally {
    await Promise.all([list.close(), map.close()]);
  }
});

it("flushes trailing newline-less JSON-RPC lines at EOF in relayLocalTools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-relay-eof-"));
  const upstreamEndpoint = join(dir, "upstream.sock");
  const receivedRequests: string[] = [];
  const upstream: Server = createServer({ allowHalfOpen: true }, (socket) => {
    let raw = "";
    socket.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
      const nl = raw.indexOf("\n");
      if (nl !== -1) {
        const line = raw.slice(0, nl);
        receivedRequests.push(line);
        // Reply WITHOUT a trailing newline and immediately close!
        socket.end(
          JSON.stringify({ jsonrpc: "2.0", id: 7, result: { ok: true } }),
        );
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(upstreamEndpoint, () => {
        upstream.off("error", reject);
        resolve();
      });
    });

    const relay = await relayLocalTools(upstreamEndpoint);
    try {
      const relayEndpoint = relay.args[1];
      expect(relayEndpoint).toBeDefined();
      if (relayEndpoint === undefined) {
        return;
      }
      const response = await new Promise<string>((resolve, reject) => {
        const client = createConnection(relayEndpoint);
        let out = "";
        client.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
        });
        client.on("error", reject);
        client.on("end", () => {
          resolve(out);
        });
        // Send request WITHOUT trailing newline and half-close!
        client.end(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }));
      });
      expect(receivedRequests).toEqual([
        JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }),
      ]);
      expect(JSON.parse(response.trim())).toEqual({
        jsonrpc: "2.0",
        id: 7,
        result: { ok: true },
      });
    } finally {
      await relay.close();
    }
  } finally {
    await new Promise<void>((resolve) => {
      upstream.close(() => {
        resolve();
      });
    });
    rmSync(dir, { recursive: true, force: true });
  }
});

it("returns a JSON-RPC error immediately without EPIPE crash when a stdio MCP child exits while stdout stays open", async () => {
  const warnings: string[] = [];
  const childScript = [
    'const { spawn } = require("node:child_process");',
    'const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 800)"], { stdio: ["ignore", "inherit", "ignore"] });',
    "g.unref();",
    String.raw`process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 0, result: { ready: true } }) + "\n");`,
    "process.exit(0);",
  ].join(" ");
  const bridged = await bridgeLocalMcpServers(
    [
      {
        name: "ephemeral",
        command: process.execPath,
        args: ["-e", childScript],
        env: { YUKI_BRIDGE_TEST: "1" },
      },
    ],
    (message) => {
      warnings.push(message);
    },
  );
  try {
    const server = bridged.servers[0];
    expect(server !== undefined && "args" in server).toBe(true);
    if (server === undefined || !("args" in server)) {
      return;
    }
    const endpoint = server.args[1];
    expect(endpoint).toBeDefined();
    if (endpoint === undefined) {
      return;
    }
    const { lines, replyDelayMs } = await new Promise<{
      lines: string[];
      replyDelayMs: number;
    }>((resolve, reject) => {
      const client = createConnection(endpoint);
      let buf = "";
      const received: string[] = [];
      let sentAt = 0;
      const done = (delay: number): void => {
        client.destroy();
        resolve({ lines: received, replyDelayMs: delay });
      };
      client.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) {
            break;
          }
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.length > 0) {
            received.push(line);
          }
        }
        if (sentAt === 0 && received.length > 0) {
          // Wait briefly so child exits while grandchild still holds stdout open for 800ms.
          setTimeout(() => {
            sentAt = Date.now();
            client.write(
              `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
            );
          }, 50);
        } else if (sentAt > 0 && received.length >= 2) {
          done(Date.now() - sentAt);
        }
      });
      client.on("error", reject);
      client.on("end", () => {
        if (buf.trim().length > 0) {
          received.push(buf.trim());
        }
        done(sentAt > 0 ? Date.now() - sentAt : 0);
      });
    });
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(replyDelayMs).toBeLessThan(300);
    const second: unknown = JSON.parse(lines[1] ?? "{}");
    expect(second).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
    });
    expect(lines[1]).toContain("exited");
  } finally {
    await bridged.close();
  }
});
