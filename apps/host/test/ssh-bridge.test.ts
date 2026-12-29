/*
 * The host's end of a session's bridge (`ssh/runtimes.ts`, `McpBridge`): the host's tools are
 * the session's, and not one MCP server process of the CLI's, so a server the CLI starts again
 * (a probe as the session opens, then the one a turn speaks to) is served here again — with an
 * MCP session of its own, since the one its predecessor opened went with it.
 */
import { expectPresent } from "../../../test/expect-present";
import type { McpServer } from "@yuki/runtimes";
import { ErrorCode } from "@yuki/remote-protocol";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { SqliteMcpIdempotency } from "../src/mcp/idempotency";
import { McpBridge } from "../src/ssh/mcp-bridge";
import { Store } from "@yuki/host-core/store";

const migrationsDir = fileURLToPath(
  new URL("../src/migrations/", import.meta.url),
);

function makeIdempotencyStore(now: () => number, ttlMs?: number) {
  const db = openDatabase(":memory:");
  applyMigrations(db, loadMigrations(migrationsDir));
  const store = new Store(db);
  return {
    db,
    idempotency: new SqliteMcpIdempotency(store, now, ttlMs),
  };
}

const SERVER = {
  type: "http",
  name: "yuki",
  url: "http://127.0.0.1:1/mcp",
  headers: { authorization: "Bearer token" },
} as unknown as McpServer;

const line = (id: number, method: string): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method });

const reply = (id: number | string, result: number): string =>
  `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`;

describe("McpBridge", () => {
  it("serves a session's tools again after the CLI's MCP server ended, and only the host's forgetting takes the bridge away", async () => {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const asked: (Readonly<Record<string, string>> | undefined)[] = [];
    const bridge = new McpBridge(() => undefined, (async (
      _url: unknown,
      init?: RequestInit,
    ) => {
      asked.push(init?.headers as Readonly<Record<string, string>>);
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }),
        { status: 200, headers: { "mcp-session-id": "session-1" } },
      );
    }) as typeof fetch);
    const out: string[] = [];
    bridge.out = (method, params) => {
      sent.push({ method, params });
      out.push(method);
    };
    const served = bridge.served(SERVER);
    expect(served).not.toBeNull();
    bridge.register("bridge-1", expectPresent(served));
    await bridge.fromRemote("bridge-1", line(1, "initialize"));
    expect(asked[0]).toMatchObject({ authorization: "Bearer token" });
    expect(asked[0]?.["mcp-session-id"]).toBeUndefined();
    expect(out).toEqual(["mcp.write"]);
    // The MCP session the first line opened is the one the conversation goes on in.
    await bridge.fromRemote("bridge-1", line(2, "tools/call"));
    expect(asked[1]).toMatchObject({ "mcp-session-id": "session-1" });
    // That session goes with the process that opened it: the server the CLI starts next begins
    // a new one, and is served all the same.
    bridge.shimGone("bridge-1");
    await bridge.fromRemote("bridge-1", line(3, "tools/call"));
    expect(asked[2]?.["mcp-session-id"]).toBeUndefined();
    expect(out).toEqual(["mcp.write", "mcp.write", "mcp.write"]);
    // What ends it is the host letting the session's bridge go.
    bridge.forget("bridge-1");
    await bridge.fromRemote("bridge-1", line(4, "tools/call"));
    const last = expectPresent(sent.at(-1));
    expect(JSON.parse(String(last.params.data))).toMatchObject({
      id: 4,
      error: { code: ErrorCode.unknown_bridge },
    });
  });

  it("answers every request id in a JSON-RPC batch when the bridge is unknown or the tool server fails", async () => {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const bridge = new McpBridge(
      () => undefined,
      (async () => new Response("", { status: 502 })) as typeof fetch,
    );
    bridge.out = (method, params) => {
      sent.push({ method, params });
    };

    const batch = JSON.stringify([
      { jsonrpc: "2.0", id: 10, method: "tools/list" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "req-20", method: "ping" },
    ]);

    // 1. Unknown bridge replies error for both ids 10 and "req-20".
    await bridge.fromRemote("missing-bridge", batch);
    expect(
      sent.map((entry) => JSON.parse(String(entry.params.data))),
    ).toMatchObject([
      { id: 10, error: { code: ErrorCode.unknown_bridge } },
      { id: "req-20", error: { code: ErrorCode.unknown_bridge } },
    ]);

    // 2. Registered bridge with upstream empty 502 replies error for both ids 10 and "req-20".
    sent.length = 0;
    bridge.register("bridge-batch", expectPresent(bridge.served(SERVER)));
    await bridge.fromRemote("bridge-batch", batch);
    expect(
      sent.map((entry) => JSON.parse(String(entry.params.data))),
    ).toMatchObject([
      { id: 10, error: { code: ErrorCode.bridge_disconnected } },
      { id: "req-20", error: { code: ErrorCode.bridge_disconnected } },
    ]);
  });

  it("isolates idempotency keys across shim incarnations, tool/argument fingerprints, and TTL expiration (V-05)", async () => {
    let clock = 10_000;
    const { db, idempotency } = makeIdempotencyStore(() => clock, 60_000);
    try {
      let fetchCalls = 0;
      const fakeFetch: typeof fetch = async (_url, init) => {
        fetchCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          id: number | string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              call: fetchCalls,
              tool: body.params?.name ?? null,
              args: body.params?.arguments ?? null,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const sent: Record<string, unknown>[] = [];
      const bridge = new McpBridge(() => undefined, fakeFetch, idempotency);
      bridge.out = (_method, params) => {
        sent.push(JSON.parse(String(params.data)) as Record<string, unknown>);
      };
      bridge.register("b-1", expectPresent(bridge.served(SERVER)));

      // 1. Shim 1 calls toolA with id=1.
      const callA = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "toolA", arguments: { a: 1, b: 2 } },
      });
      await bridge.fromRemote("b-1", callA);
      expect(fetchCalls).toBe(1);
      expect(sent.at(-1)?.result).toMatchObject({ call: 1, tool: "toolA" });

      // 2. Shim restarts (shimGone) and calls toolB with the same JSON-RPC id=1:
      // must NOT collide with toolA's cached result.
      bridge.shimGone("b-1");
      const callB = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "toolB", arguments: { x: 9 } },
      });
      await bridge.fromRemote("b-1", callB);
      expect(fetchCalls).toBe(2);
      expect(sent.at(-1)?.result).toMatchObject({ call: 2, tool: "toolB" });

      // 3. Even on a fresh bridge after host restart (shimEpoch=0), calling toolB with id=1
      // must NOT hit toolA's cached result, while replaying toolA with canonicalized key order DOES hit cache.
      const restarted = new McpBridge(() => undefined, fakeFetch, idempotency);
      const sentRestarted: Record<string, unknown>[] = [];
      restarted.out = (_method, params) => {
        sentRestarted.push(
          JSON.parse(String(params.data)) as Record<string, unknown>,
        );
      };
      restarted.register("b-1", expectPresent(restarted.served(SERVER)));

      const callAReordered = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "toolA", arguments: { b: 2, a: 1 } },
      });
      await restarted.fromRemote("b-1", callAReordered);
      expect(fetchCalls).toBe(2);
      expect(sentRestarted.at(-1)?.result).toMatchObject({
        call: 1,
        tool: "toolA",
      });

      await restarted.fromRemote("b-1", callB);
      expect(fetchCalls).toBe(3);
      expect(sentRestarted.at(-1)?.result).toMatchObject({
        call: 3,
        tool: "toolB",
      });

      // 4. After TTL expires (without calling sweep()), get() refuses stale cached entries.
      clock += 60_001;
      await restarted.fromRemote("b-1", callA);
      expect(fetchCalls).toBe(4);
      expect(sentRestarted.at(-1)?.result).toMatchObject({
        call: 4,
        tool: "toolA",
      });
    } finally {
      db.close();
    }
  });

  it("replays pre-upgrade SQLite keys and keeps ID types and missing params distinct (N0 R3)", async () => {
    const { db, idempotency } = makeIdempotencyStore(() => 1000);
    try {
      let calls = 0;
      const bridge = new McpBridge(
        () => undefined,
        async () => {
          calls += 1;
          return Response.json({ jsonrpc: "2.0", id: "7", result: calls });
        },
        idempotency,
      );
      const sent: string[] = [];
      bridge.out = (_, params) => {
        sent.push(String(params.data));
      };
      bridge.register("b", expectPresent(bridge.served(SERVER)));
      const call = async (
        id: number | string,
        params: unknown,
      ): Promise<void> =>
        bridge.fromRemote(
          "b",
          JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id, params }),
        );

      // Frozen keys from the Node bridge, including lexicographic integer-like keys.
      idempotency.set("b:0:n:7:f783d5034550befc64bb5eea19cdeb77", reply(7, 10));
      idempotency.set("b:0:n:7:74234e98afe7498fb5daf1f36ac2d78a", reply(7, 20));
      idempotency.set("b:0:n:7:abfc0f46ccf8cd6f4c13aeef53e1f7eb", reply(7, 30));
      const params = {
        name: "写入",
        arguments: { nested: [{ z: 2, a: 1 }], "2": 2, "10": 1 },
        _meta: { progressToken: 1 },
      };
      await call(7, params);
      await call(7, []);
      await call(7, {});
      await Promise.all([call("7", params), call("7", params)]);
      await call("7", params);
      expect(calls).toBe(1);
      expect(sent).toEqual([
        reply(7, 10),
        reply(7, 20),
        reply(7, 30),
        reply("7", 1),
        reply("7", 1),
        reply("7", 1),
      ]);
      expect(idempotency.get("b:0:s:7:f783d5034550befc64bb5eea19cdeb77")).toBe(
        reply("7", 1),
      );
      bridge.shimGone("b");
      await call("7", params);
      expect(sent.at(-1)).toBe(reply("7", 2));
    } finally {
      db.close();
    }
  });

  it("shares a multi-line reply only with current waiters and bypasses non-calls", async () => {
    const { db, idempotency } = makeIdempotencyStore(() => 1000);
    try {
      let calls = 0;
      const messages = [
        { jsonrpc: "2.0", method: "notifications/progress" },
        { jsonrpc: "2.0", id: 0, result: {} },
      ];
      const bridge = new McpBridge(
        () => undefined,
        async () => {
          calls += 1;
          return Response.json(messages);
        },
        idempotency,
      );
      const sent: string[] = [];
      bridge.out = (_, params) => {
        sent.push(String(params.data));
      };
      bridge.register("b", expectPresent(bridge.served(SERVER)));
      const call = line(0, "tools/call");
      await Promise.all([
        bridge.fromRemote("b", call),
        bridge.fromRemote("b", call),
      ]);
      const lines = messages.map((message) => `${JSON.stringify(message)}\n`);
      expect(sent).toEqual([...lines, ...lines]);
      await bridge.fromRemote("b", call);
      expect(calls).toBe(2);
      for (const data of [
        line(0, "tools/list"),
        `[${call}]`,
        '{"method":"tools/call"}',
      ]) {
        await Promise.all([
          bridge.fromRemote("b", data),
          bridge.fromRemote("b", data),
        ]);
      }
      expect(calls).toBe(8);
    } finally {
      db.close();
    }
  });

  it("answers deduplicated in-flight waiters with the error response when the upstream tool call fails (V-40)", async () => {
    const { db, idempotency } = makeIdempotencyStore(() => 1000);
    try {
      let fetchCalls = 0;
      let releaseFetch!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      const fakeFetch: typeof fetch = async () => {
        fetchCalls += 1;
        await gate;
        return new Response("", { status: 502 });
      };

      const sent: Record<string, unknown>[] = [];
      const bridge = new McpBridge(() => undefined, fakeFetch, idempotency);
      bridge.out = (_method, params) => {
        sent.push(JSON.parse(String(params.data)) as Record<string, unknown>);
      };
      bridge.register("b-fail", expectPresent(bridge.served(SERVER)));

      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: { name: "flaky_tool", arguments: { n: 1 } },
      });
      const first = bridge.fromRemote("b-fail", payload);
      const second = bridge.fromRemote("b-fail", payload);
      releaseFetch();
      await Promise.all([first, second]);

      expect(fetchCalls).toBe(1);
      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatchObject({
        id: 77,
        error: { code: ErrorCode.bridge_disconnected },
      });
      expect(sent[1]).toMatchObject({
        id: 77,
        error: { code: ErrorCode.bridge_disconnected },
      });
    } finally {
      db.close();
    }
  });
});
