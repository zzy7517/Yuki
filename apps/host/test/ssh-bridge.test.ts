/*
 * The host's end of a session's bridge (`ssh/runtimes.ts`, `McpBridge`): the host's tools are
 * the session's, and not one MCP server process of the CLI's, so a server the CLI starts again
 * (a probe as the session opens, then the one a turn speaks to) is served here again — with an
 * MCP session of its own, since the one its predecessor opened went with it.
 */
import type { McpServer } from "@botiverse/oar";
import { ErrorCode } from "@yuki/remote/protocol";
import { describe, expect, it } from "vitest";
import { McpBridge } from "../src/ssh/runtimes";

const SERVER = {
  type: "http",
  name: "yuki",
  url: "http://127.0.0.1:1/mcp",
  headers: { authorization: "Bearer token" },
} as unknown as McpServer;

const line = (id: number, method: string): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method });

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
    bridge.register("bridge-1", served!);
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
    const last = sent.at(-1)!;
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
    bridge.register("bridge-batch", bridge.served(SERVER)!);
    await bridge.fromRemote("bridge-batch", batch);
    expect(
      sent.map((entry) => JSON.parse(String(entry.params.data))),
    ).toMatchObject([
      { id: 10, error: { code: ErrorCode.bridge_disconnected } },
      { id: "req-20", error: { code: ErrorCode.bridge_disconnected } },
    ]);
  });
});
