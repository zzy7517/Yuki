import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { encodeFrame, FrameReader } from "../src/mcp/frame";
import { StdioBackend, type McpChild } from "../src/mcp/backend-stdio";

function createFakeChild(options?: {
  readonly failWrite?: boolean;
  readonly failFirstInitialize?: boolean;
}): {
  readonly child: McpChild;
  readonly stdout: PassThrough;
  readonly methods: string[];
} {
  const stdout = new PassThrough();
  const reader = new FrameReader();
  const methods: string[] = [];
  let initCount = 0;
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
          initCount += 1;
          const shouldFail =
            options?.failFirstInitialize === true && initCount === 1;
          setTimeout(() => {
            stdout.write(
              encodeFrame(
                shouldFail
                  ? {
                      jsonrpc: "2.0",
                      id,
                      error: { code: -32_000, message: "transient init error" },
                    }
                  : {
                      jsonrpc: "2.0",
                      id,
                      result: {
                        serverInfo: { name: "demo", version: "1.0" },
                      },
                    },
              ),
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
  return { child, stdout, methods };
}

function afterMicrotasks(depth: number, fn: () => void): void {
  if (depth <= 0) {
    fn();
    return;
  }
  queueMicrotask(() => {
    afterMicrotasks(depth - 1, fn);
  });
}

async function swallowRejection(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch {
    // Rejection is explicitly asserted later via `expect(promise).rejects`.
  }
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

  it("does not clobber a concurrent retry promise when a second waiter rejects from the prior attempt", async () => {
    const { child, stdout, methods } = createFakeChild({
      failFirstInitialize: true,
    });
    const backend = new StdioBackend(child, "flaky-mcp");
    let retryPromise:
      | Promise<readonly { readonly name: string }[]>
      | undefined = undefined;
    let waiterB: Promise<readonly { readonly name: string }[]> | undefined =
      undefined;
    let waiterC: Promise<readonly { readonly name: string }[]> | undefined =
      undefined;
    const raceScheduled = Promise.withResolvers<void>();

    // Listener registered after StdioBackend's stdout handler runs right after waiter.reject():
    // By Depth 3, p1 has rejected and A_catch is queued at Depth 4.
    // At Depth 3: queue M4 (retry -> starts p2 at Depth 4 after A_catch), then attach waiterB
    // to rejected p1 (queues B_catch at Depth 4 AFTER M4).
    // Depth 4 order: A_catch (clears p1) -> M4 (sets #listing = p2) -> B_catch (must NOT clobber p2!).
    // Depth 5: waiterC calls list() and must share p2 instead of sending a 3rd initialize.
    stdout.once("data", () => {
      afterMicrotasks(3, () => {
        queueMicrotask(() => {
          retryPromise = backend.list();
          queueMicrotask(() => {
            waiterC = backend.list();
            raceScheduled.resolve();
          });
        });
        waiterB = backend.list();
        void swallowRejection(waiterB);
      });
    });

    try {
      const waiterA = backend.list();
      await expect(waiterA).rejects.toThrow("transient init error");
      await raceScheduled.promise;
      await expect(waiterB).rejects.toThrow("transient init error");

      const [toolsRetry, toolsC] = await Promise.all([retryPromise, waiterC]);
      expect(toolsRetry?.map((tool) => tool.name)).toEqual(["echo"]);
      expect(toolsC?.map((tool) => tool.name)).toEqual(["echo"]);
      expect(methods.filter((method) => method === "initialize")).toHaveLength(
        2,
      );
    } finally {
      backend.stop();
    }
  });
});
