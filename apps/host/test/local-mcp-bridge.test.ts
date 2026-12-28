/*
 * Credential-free local stdio MCP bridge: forwards MCP JSON-RPC from a plain
 * stdio shim (`local-shim.mjs`) to `serveMcpTools` and multi-server catalog
 * configurations (`bridgeLocalMcpServers`) over private `0600` Unix sockets or
 * named pipes without exposing Bearer headers, env vars, or tokens in args.
 */
import { localShimOptions, nativeBinary } from "@yuki/native";
import { expectPresent } from "../../../test/expect-present";
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  UnsupportedOptionError,
  type McpServer,
  type Runtime,
  type SessionOptions,
} from "@botiverse/oar";
import { serveMcpTools } from "@botiverse/oar/mcp";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  bridgeLocalMcpServers,
  bridgeLocalTools,
  type LocalMcpServerConfig,
} from "@yuki/mcp-bridge";
import { World, registryOf } from "./world";

/** Run one stdio shim process, send raw JSON-RPC lines, close stdin, and read all JSON replies. */
async function callShimRaw(
  command: string,
  args: readonly string[],
  rawLines: readonly string[],
  envOverrides?: NodeJS.ProcessEnv,
): Promise<{
  code: number | null;
  stderr: string;
  replies: Record<string, unknown>[];
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...envOverrides },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      const replies = stdout
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      resolve({ code, stderr, replies });
    });
    child.stdin.on("error", () => undefined);
    for (const line of rawLines) {
      child.stdin.write(`${line}\n`);
    }
    child.stdin.end();
  });
}

/** Run one stdio shim process, send JSON-RPC objects, close stdin, and require exit 0. */
async function callShim(
  command: string,
  args: readonly string[],
  lines: readonly unknown[],
): Promise<Record<string, unknown>[]> {
  const { code, stderr, replies } = await callShimRaw(
    command,
    args,
    lines.map((line) => JSON.stringify(line)),
  );
  if (code !== 0) {
    throw new Error(`shim exited ${String(code)}: ${stderr}`);
  }
  return replies;
}

describe("local stdio MCP bridge", () => {
  const closers: (() => Promise<void>)[] = [];

  afterEach(async () => {
    await Promise.allSettled(closers.splice(0).map((close) => close()));
  });

  it("forwards MCP calls without exposing Bearer credentials and survives multiple shim processes", async () => {
    const served = await serveMcpTools({
      name: "yuki",
      tools: [
        {
          name: "ping_project",
          description: "Echo a project name",
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
          },
          handler: (input) => `pong:${String(input.name)}`,
        },
      ],
    });
    const token = served.server.headers?.Authorization ?? "";
    expect(token).toMatch(/^Bearer /u);

    const bridged = await bridgeLocalTools(
      served,
      () => undefined,
      localShimOptions(),
    );
    closers.push(bridged.close);

    if (process.env.YUKI_TEST_NATIVE === "1") {
      expect(bridged.server.command).toMatch(/\/yuki-mcp$/u);
      expect(bridged.server.args).toHaveLength(1);
    }
    // No headers, no env, and no secret in args.
    expect(bridged.server.name).toBe("yuki");
    expect("type" in bridged.server).toBe(false);
    expect(bridged.server.env).toBeUndefined();
    expect(bridged.server.args?.join(" ") ?? "").not.toContain(
      token.slice("Bearer ".length),
    );

    const endpoint = bridged.server.args?.at(-1);
    expect(bridged.server.command).toBe(
      nativeBinary("mcp") ?? process.execPath,
    );
    expect(endpoint).toBeDefined();
    if (process.platform !== "win32" && endpoint !== undefined) {
      expect(statSync(endpoint).mode & 0o777).toBe(0o600);
    }

    // First process: initialize, list tools, and invoke the tool.
    const first = await callShim(
      bridged.server.command,
      bridged.server.args ?? [],
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "0.0.1" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "ping_project", arguments: { name: "alpha" } },
        },
      ],
    );
    expect(first.map((entry) => entry.id)).toEqual([1, 2, 3]);
    expect(
      (
        first[1]?.result as { tools?: { name: string }[] } | undefined
      )?.tools?.map((tool) => tool.name),
    ).toEqual(["ping_project"]);
    expect(first[2]?.result).toEqual({
      content: [{ type: "text", text: "pong:alpha" }],
    });

    // Second process (as CLIs probe on open and reconnect for turns): works on the same bridge.
    const second = await callShim(
      bridged.server.command,
      bridged.server.args ?? [],
      [
        {
          jsonrpc: "2.0",
          id: 10,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test-2", version: "0.0.1" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "ping_project", arguments: { name: "beta" } },
        },
      ],
    );
    expect(second[1]?.result).toEqual({
      content: [{ type: "text", text: "pong:beta" }],
    });

    await bridged.close();
    if (process.platform !== "win32" && endpoint !== undefined) {
      expect(existsSync(dirname(endpoint))).toBe(false);
    }
  });

  it("answers every request id in a JSON-RPC batch when the upstream HTTP server fails or times out", async () => {
    const warnings: string[] = [];
    const failing = await bridgeLocalTools(
      {
        server: {
          name: "yuki",
          type: "http",
          url: "http://127.0.0.1:1/mcp",
          headers: { Authorization: "Bearer secret" },
        },
        close: async () => undefined,
      },
      (msg) => {
        warnings.push(msg);
      },
      {
        ...localShimOptions(),
        fetch: (async () =>
          new Response("", { status: 503 })) as unknown as typeof fetch,
      },
    );
    closers.push(failing.close);

    const batchReplies = await callShim(
      failing.server.command,
      failing.server.args ?? [],
      [
        [
          { jsonrpc: "2.0", id: 101, method: "tools/list", params: {} },
          { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
          { jsonrpc: "2.0", id: "req-202", method: "ping", params: {} },
          { jsonrpc: "2.0", id: 303, method: "tools/list", params: {} },
        ],
      ],
    );
    expect(batchReplies.map((r) => r.id)).toEqual([101, "req-202", 303]);
    for (const reply of batchReplies) {
      expect(reply.error).toMatchObject({
        code: -32_000,
        message: expect.stringContaining("503"),
      });
    }

    // Hung fetch is aborted by timeoutMs and answers every id cleanly.
    const timedOut = await bridgeLocalTools(
      {
        server: {
          name: "yuki-slow",
          type: "http",
          url: "http://127.0.0.1:1/slow",
          headers: { Authorization: "Bearer secret" },
        },
        close: async () => undefined,
      },
      (msg) => {
        warnings.push(msg);
      },
      {
        timeoutMs: 80,
        ...localShimOptions(),
        fetch: ((_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason ?? new Error("aborted"));
            });
          })) as unknown as typeof fetch,
      },
    );
    closers.push(timedOut.close);

    const timeoutReplies = await callShim(
      timedOut.server.command,
      timedOut.server.args ?? [],
      [
        [
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
        ],
      ],
    );
    expect(timeoutReplies.map((r) => r.id)).toEqual([1, 2]);
    expect(timeoutReplies[0]?.error).toMatchObject({
      code: -32_000,
      message: expect.stringContaining("timed out after 80 ms"),
    });
    expect(warnings.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects oversized stdio lines in both the shim and socket listener to prevent unbounded buffering", async () => {
    const bridged = await bridgeLocalTools(
      {
        server: {
          name: "yuki-bounded",
          type: "http",
          url: "http://127.0.0.1:1/mcp",
          headers: { Authorization: "Bearer secret" },
        },
        close: async () => undefined,
      },
      () => undefined,
      { ...localShimOptions(), maxLineBytes: 1024 },
    );
    closers.push(bridged.close);

    // 1. Shim-side guard (`YUKI_MCP_SHIM_MAX_LINE_BYTES`).
    const shimGuard = await callShimRaw(
      bridged.server.command,
      bridged.server.args ?? [],
      ["x".repeat(512)],
      { YUKI_MCP_SHIM_MAX_LINE_BYTES: "256" },
    );
    expect(shimGuard.code).toBe(1);
    expect(shimGuard.stderr).toContain("exceeded maximum length");

    // 2. Host listener-side guard (`maxLineBytes: 1024` when shim allows larger).
    const hostGuard = await callShimRaw(
      bridged.server.command,
      bridged.server.args ?? [],
      [JSON.stringify({ jsonrpc: "2.0", id: 1, pad: "y".repeat(2048) })],
    );
    expect(hostGuard.replies).toEqual([]);
  });

  it("bridges multi-server MCP catalogs (Record and McpServer[]) across HTTP/SSE headers and stdio env without leaking secrets", async () => {
    const hubServed = await serveMcpTools({
      name: "yuki-mcp",
      tools: [
        {
          name: "docs__search",
          description: "Search docs",
          inputSchema: {
            type: "object",
            properties: { q: { type: "string" } },
            required: ["q"],
          },
          handler: (input) => `found:${String(input.q)}`,
        },
      ],
    });
    closers.push(() => hubServed.close());

    const echoEnvScript = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      "  const msg = JSON.parse(line);",
      String.raw`  if (msg.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { secret: process.env.DIRECT_API_KEY ?? "missing" } }) + "\n");`,
      "});",
    ].join("\n");

    // 1. Array form (`McpServer[]`, as returned by `mcp.serversFor` and `library.servers`).
    const listInput: McpServer[] = [
      hubServed.server,
      {
        name: "direct-secret",
        command: process.execPath,
        args: ["-e", echoEnvScript],
        env: { DIRECT_API_KEY: "super-secret-value" },
      },
      {
        name: "plain-http",
        type: "http",
        url: "http://127.0.0.1:9999/public",
      },
    ];
    const bridgedList = await bridgeLocalMcpServers(
      listInput,
      () => undefined,
      localShimOptions(),
    );
    closers.push(bridgedList.close);

    expect(bridgedList.servers).toHaveLength(3);
    const [hubShim, directShim, plainHttp] = bridgedList.servers;
    expect(hubShim).toBeDefined();
    expect(directShim).toBeDefined();
    expect(plainHttp).toEqual({
      name: "plain-http",
      type: "http",
      url: "http://127.0.0.1:9999/public",
    });

    if (!hubShim || !directShim) {
      throw new Error("expected bridged hub and direct shims");
    }

    // Neither bridged entry carries `type`, `headers`, `env`, or any secret token in `args`.
    for (const entry of [hubShim, directShim]) {
      expect("type" in entry).toBe(false);
      if (!("type" in entry)) {
        expect(entry.env).toBeUndefined();
        expect(JSON.stringify(entry)).not.toContain("super-secret-value");
        expect(JSON.stringify(entry)).not.toContain("Bearer ");
      }
    }

    if (!("type" in hubShim) && !("type" in directShim)) {
      const hubOut = await callShim(hubShim.command, hubShim.args ?? [], [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "0.0.1" },
          },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "docs__search", arguments: { q: "bridge" } },
        },
      ]);
      expect(hubOut[1]?.result).toEqual({
        content: [{ type: "text", text: "found:bridge" }],
      });

      const directOut = await callShim(
        directShim.command,
        directShim.args ?? [],
        [{ jsonrpc: "2.0", id: 7, method: "ping" }],
      );
      expect(directOut[0]?.result).toEqual({ secret: "super-secret-value" });
    }

    // 2. Record<string, LocalMcpServerConfig> form with SSE `text/event-stream` response.
    const sseHeadersSeen: Record<string, string>[] = [];
    const recordInput: Record<string, LocalMcpServerConfig> = {
      "sse-hub": {
        type: "sse",
        url: "http://127.0.0.1:1/sse",
        headers: { Authorization: "Bearer sse-token" },
      },
      "plain-stdio": {
        command: process.execPath,
        args: ["--version"],
      },
    };
    const bridgedMap = await bridgeLocalMcpServers(
      recordInput,
      () => undefined,
      {
        ...localShimOptions(),
        fetch: (async (_url: unknown, init?: RequestInit) => {
          sseHeadersSeen.push(init?.headers as Record<string, string>);
          return new Response(
            'event: message\ndata: {"jsonrpc":"2.0","id":42,"result":{"sse":true}}\n\n',
            {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            },
          );
        }) as unknown as typeof fetch,
      },
    );
    closers.push(bridgedMap.close);

    const sseShim = bridgedMap.servers["sse-hub"];
    expect(sseShim).toBeDefined();
    expect(sseShim && "command" in sseShim).toBe(true);
    expect(JSON.stringify(sseShim)).not.toContain("sse-token");
    expect(bridgedMap.servers["plain-stdio"]).toEqual({
      command: process.execPath,
      args: ["--version"],
    });

    if (sseShim && "command" in sseShim) {
      const sseEndpoint = sseShim.args?.at(-1);
      const sseReply = await callShim(sseShim.command, sseShim.args ?? [], [
        { jsonrpc: "2.0", id: 42, method: "ping" },
      ]);
      expect(sseHeadersSeen[0]).toMatchObject({
        Authorization: "Bearer sse-token",
      });
      expect(sseReply).toEqual([
        { jsonrpc: "2.0", id: 42, result: { sse: true } },
      ]);
      await bridgedMap.close();
      if (process.platform !== "win32" && sseEndpoint !== undefined) {
        expect(existsSync(dirname(sseEndpoint))).toBe(false);
      }
    }
  });

  it("bridges catalog MCP servers in Sessions for local non-Leader runtimes refusing mcpServerCredentials", async () => {
    const seenMcpServers: (readonly McpServer[])[] = [];
    const base = scriptedRuntime({
      id: "antigravity",
      brand: { name: "Antigravity", icon: null },
      turn: (turn) => {
        turn.say("bridged ok");
      },
    });
    const antigravity: Runtime = {
      ...base,
      refusedSessionOptions: {
        mcpServerCredentials:
          "Antigravity persists MCP credentials in plain text",
      },
      session: async (
        installation: Parameters<Runtime["session"]>[0],
        options: SessionOptions,
      ) => {
        const servers = options.mcpServers ?? [];
        for (const srv of servers) {
          if (
            "headers" in srv &&
            srv.headers &&
            Object.keys(srv.headers).length > 0
          ) {
            throw new UnsupportedOptionError(
              "mcpServers",
              `HTTP headers rejected on ${srv.name}`,
            );
          }
          if ("env" in srv && srv.env && Object.keys(srv.env).length > 0) {
            throw new UnsupportedOptionError(
              "mcpServers",
              `stdio env rejected on ${srv.name}`,
            );
          }
        }
        seenMcpServers.push(servers);
        return base.session(installation, options);
      },
    } as unknown as Runtime;

    const world = await World.start({
      runtimes: registryOf(antigravity),
    });
    try {
      const agent = await world.agent("GravityWorker", "antigravity");
      // Register a direct credential-bearing stdio MCP server AND tick it for GravityWorker
      await world.call("mcp", "add", {
        name: "secret-tool",
        transport: "stdio",
        command: process.execPath,
        args: ["--version"],
        env: { API_TOKEN: "top-secret-key" },
        direct: true,
        agents: [agent.id],
      });

      const free = await world.conversation(agent.homeProjectId, [agent.id]);
      const sent = await world.send({
        conversationId: free.id,
        text: "Run with catalog MCP",
      });
      const reply = await world.settled(
        free.id,
        expectPresent(sent.replies[0]).id,
        "done",
      );
      expect(reply.text).toBe("bridged ok");

      expect(seenMcpServers).toHaveLength(1);
      const opened = expectPresent(seenMcpServers[0]);
      // Both `yuki` host tools AND `secret-tool` catalog server were bridged to credential-free stdio
      expect(opened.map((s) => s.name)).toEqual(
        expect.arrayContaining(["yuki", "secret-tool"]),
      );
      for (const server of opened) {
        expect(server).toMatchObject({
          command: nativeBinary("mcp") ?? process.execPath,
        });
      }
      expect(JSON.stringify(opened)).not.toContain("top-secret-key");
      expect(JSON.stringify(opened)).not.toContain("Bearer ");
    } finally {
      await world.stop();
    }
  });
});
