import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isRecord } from "@yuki/json";
import {
  BackendPool,
  systemClock,
  type McpChild,
} from "@yuki/machine-library/mcp/backend";
import { Catalog } from "@yuki/machine-library/mcp/catalog";
import { OAuth } from "@yuki/machine-library/mcp/oauth";
import { FrameReader, encodeFrame } from "@yuki/machine-library/mcp/frame";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";

const migrations = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);
const dispose: (() => void)[] = [];
afterEach(() => {
  for (const close of dispose.splice(0)) {
    close();
  }
  vi.useRealTimers();
});

function fixture(
  fetchImpl: typeof fetch = () => {
    throw new Error("Unexpected HTTP request");
  },
) {
  const db = openDatabase(":memory:");
  applyMigrations(db, loadMigrations(migrations));
  const catalog = new Catalog(new Store(db));
  const entry = catalog.add({
    name: "local",
    transport: "stdio",
    command: "fake",
    agents: ["alpha"],
  });
  const row = catalog.require(entry.id);
  const kill = vi.fn<() => void>();
  const spawn = vi.fn((): McpChild => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const reader = new FrameReader();
    stdin.on("data", (chunk: Buffer) => {
      for (const req of reader.push(chunk)) {
        if (!isRecord(req) || typeof req.id !== "number") {
          continue;
        }
        const result = req.method === "initialize" ? {} : { tools: [] };
        stdout.write(encodeFrame({ id: req.id, result }));
      }
    });
    return { stdin, stdout, kill, onExit: () => {} };
  });
  const pool = new BackendPool({
    catalog,
    oauth: new OAuth(fetchImpl),
    spawn,
    fetch: fetchImpl,
    clock: systemClock,
    idleMs: 200,
    cwd: "",
  });
  dispose.push(() => {
    pool.stopAll();
    db.close();
  });
  return { catalog, pool, row, kill, spawn };
}

describe("MCP backend lifetime", () => {
  it.each(["stopAll", "drop", "retain"])(
    "%s stops a process being initialized and releases its slot",
    async (operation) => {
      const { pool, row, spawn, kill } = fixture();
      const first = pool.use(row, async (backend) => backend.list());
      if (operation === "drop") {
        pool.drop(row);
      } else if (operation === "retain") {
        pool.retain(new Set());
      } else {
        pool.stopAll();
      }
      const next = pool.use(row, async (backend) => backend.list());
      await expect(first).rejects.toMatchObject({ why: "stopped" });
      await expect(next).resolves.toEqual([]);
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(pool.held(row)).toBe(true);
    },
  );

  it("cancels a pending SSE connection before it announces an endpoint", async () => {
    const opened = Promise.withResolvers<void>();
    const cancelled = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel: cancelled });
    const { pool, catalog } = fixture(async () => {
      opened.resolve();
      return new Response(stream);
    });
    const added = catalog.add({
      name: "events",
      transport: "sse",
      url: "http://127.0.0.1/events",
      agents: ["alpha"],
    });
    const row = catalog.require(added.id);
    const pending = expect(
      pool.use(row, async (backend) => backend.list()),
    ).rejects.toMatchObject({ why: "stopped" });
    await opened.promise;
    await Promise.resolve();
    pool.stopAll();
    await Promise.resolve();
    expect(cancelled).toHaveBeenCalledTimes(1);
    await pending;
  });

  it("starts the idle timer only after all concurrent users finish", async () => {
    vi.useFakeTimers();
    const { pool, row, kill, spawn } = fixture();
    const release = Promise.withResolvers<void>();
    const pending = pool.use(row, async () => release.promise);
    try {
      await pool.use(row, async (backend) => backend.list());
      vi.advanceTimersByTime(201);
      expect(kill).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await pending;
    }
    vi.advanceTimersByTime(201);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("handles line-delimited, cross-chunk CRLF, non-ASCII, and malformed-header-prefixed stdio replies", async () => {
    const db = openDatabase(":memory:");
    applyMigrations(db, loadMigrations(migrations));
    const catalog = new Catalog(new Store(db));
    const entry = catalog.add({
      name: "framed",
      transport: "stdio",
      command: "fake",
      agents: ["alpha"],
    });
    const row = catalog.require(entry.id);
    const kill = vi.fn<() => void>();
    const spawn = vi.fn((): McpChild => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const reader = new FrameReader();
      stdin.on("data", (chunk: Buffer) => {
        for (const req of reader.push(chunk)) {
          if (!isRecord(req) || typeof req.id !== "number") {
            continue;
          }
          if (req.method === "initialize") {
            // Line-delimited JSON split right across CRLF.
            const initLine = JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "中文服务", version: "1.0" },
              },
            });
            stdout.write(Buffer.from(`${initLine}\r`, "utf8"));
            stdout.write(Buffer.from("\n", "utf8"));
            continue;
          }
          if (req.method === "tools/list") {
            // Malformed header followed in the same chunk by a valid non-ASCII Content-Length frame.
            const wire = Buffer.from(
              `X-Ignored: yes\r\n\r\n${encodeFrame({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  tools: [
                    {
                      name: "echo",
                      description: "回显工具 🚀",
                      inputSchema: { type: "object" },
                    },
                  ],
                },
              })}`,
              "utf8",
            );
            // Split across header/body and inside multi-byte UTF-8.
            const cut = wire.indexOf("回") + 1;
            stdout.write(wire.subarray(0, cut));
            stdout.write(wire.subarray(cut));
          }
        }
      });
      return { stdin, stdout, kill, onExit: () => {} };
    });
    const pool = new BackendPool({
      catalog,
      oauth: new OAuth(() => {
        throw new Error("Unexpected HTTP request");
      }),
      spawn,
      fetch: () => {
        throw new Error("Unexpected HTTP request");
      },
      clock: systemClock,
      idleMs: 200,
      cwd: "",
    });
    dispose.push(() => {
      pool.stopAll();
      db.close();
    });

    const tools = await pool.use(row, async (backend) => backend.list());
    expect(tools).toHaveLength(1);
    expect(tools[0]?.description).toBe("回显工具 🚀");
    const hello = await pool.use(row, async (backend) => backend.hello());
    expect(hello.name).toBe("中文服务");
  });
});
