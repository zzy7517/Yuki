import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { encodeFrame, FrameReader } from "../src/mcp/frame";
import { StdioBackend, type McpChild } from "../src/mcp/backend-stdio";

function createFakeChild(options?: { readonly failWrite?: boolean }): {
  readonly child: McpChild;
  readonly methods: string[];
} {
  const stdout = new PassThrough();
  const reader = new FrameReader();
  const methods: string[] = [];
  const stdin = new Writable({
    write(chunk: Buffer, _enc, cb) {
      if (options?.failWrite === true) {
        cb(new Error("sync write failure"));
        return;
      }
      for (const msg of reader.push(chunk)) {
        if (typeof msg !== "object" || msg === null || !("method" in msg)) {
          continue;
        }
        const record: Record<string, unknown> = msg;
        const method = typeof record.method === "string" ? record.method : "";
        methods.push(method);
        const id = record.id;
        if (method === "initialize") {
          setTimeout(() => {
            stdout.write(
              encodeFrame({
                jsonrpc: "2.0",
                id,
                result: {
                  serverInfo: { name: "demo", version: "1.0" },
                },
              }),
            );
          }, 15);
        } else if (method === "tools/list") {
          setTimeout(() => {
            stdout.write(
              encodeFrame({
                jsonrpc: "2.0",
                id,
                result: {
                  tools: [{ name: "echo", description: "Echo input" }],
                },
              }),
            );
          }, 10);
        }
      }
      cb();
    },
  });
  if (options?.failWrite === true) {
    stdin.write = (): boolean => {
      throw new Error("ERR_STREAM_DESTROYED");
    };
  }
  const child: McpChild = {
    stdin,
    stdout,
    kill: () => {},
    onExit: () => {},
  };
  return { child, methods };
}

describe("StdioBackend lifecycle", () => {
  it("deduplicates concurrent list() and hello() calls into a single initialize handshake", async () => {
    const { child, methods } = createFakeChild();
    const backend = new StdioBackend(child, "demo-mcp");
    try {
      const [tools, hello] = await Promise.all([
        backend.list(),
        backend.hello(),
      ]);
      expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
      expect(hello.name).toBe("demo");
      expect(methods).toEqual([
        "initialize",
        "notifications/initialized",
        "tools/list",
      ]);
    } finally {
      backend.stop();
    }
  });

  it("rejects immediately and clears pending waiter when stdin.write throws synchronously", async () => {
    const { child } = createFakeChild({ failWrite: true });
    const backend = new StdioBackend(child, "broken-mcp");
    try {
      await expect(backend.call("echo", {})).rejects.toThrow(
        "ERR_STREAM_DESTROYED",
      );
    } finally {
      backend.stop();
    }
  });
});
