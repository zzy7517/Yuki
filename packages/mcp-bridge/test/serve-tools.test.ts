import { afterEach, describe, expect, it } from "vitest";
import { serveMcpTools, type ServedMcpTools } from "../src/index";

async function post(
  served: ServedMcpTools,
  body: unknown,
  headers?: Record<string, string>,
): Promise<Response> {
  return fetch(served.server.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...served.server.headers,
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("serveMcpTools", () => {
  const active: ServedMcpTools[] = [];

  afterEach(async () => {
    await Promise.allSettled(active.splice(0).map(async (s) => s.close()));
  });

  it("validates server and tool names up front", async () => {
    await expect(
      serveMcpTools({ name: "__proto__", tools: [] }),
    ).rejects.toThrow(/serveMcpTools name/u);
    await expect(
      serveMcpTools({ name: "bad name", tools: [] }),
    ).rejects.toThrow(/serveMcpTools name/u);
    await expect(
      serveMcpTools({
        name: "yuki",
        tools: [
          { name: "dup", inputSchema: { type: "object" }, handler: () => "a" },
          { name: "dup", inputSchema: { type: "object" }, handler: () => "b" },
        ],
      }),
    ).rejects.toThrow(/serveMcpTools tool name/u);
  });

  it("enforces Bearer auth, local Origin guard, HTTP method check, body cap, and JSON-RPC error codes", async () => {
    const served = await serveMcpTools({
      name: "yuki",
      tools: [
        {
          name: "echo",
          inputSchema: { type: "object", properties: {} },
          handler: () => "ok",
        },
      ],
    });
    active.push(served);

    expect(served.server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
    expect(served.server.origin).toBe("serveMcpTools");
    expect(served.server.headers?.Authorization).toMatch(/^Bearer /u);

    // Unauthorized
    const unauth = await fetch(served.server.url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(unauth.status).toBe(401);

    // Bad Origin (DNS rebinding guard)
    const badOrigin = await post(
      served,
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { origin: "https://evil.example" },
    );
    expect(badOrigin.status).toBe(403);

    // Local Origin allowed
    const okOrigin = await post(
      served,
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { origin: "http://localhost:3000" },
    );
    expect(okOrigin.status).toBe(200);

    // Method not allowed
    const del = await fetch(served.server.url, {
      method: "DELETE",
      headers: { ...served.server.headers },
    });
    expect(del.status).toBe(405);
    expect(del.headers.get("allow")).toBe("GET, POST");

    // Parse error (-32700)
    const badJson = await post(served, "{not-json");
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32_700 },
    });

    // Invalid request (-32600)
    const badReq = await post(served, "[]");
    expect(badReq.status).toBe(400);
    expect(await badReq.json()).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32_600 },
    });

    // Body cap (413)
    const huge = await post(served, "x".repeat(4 * 1024 * 1024 + 64));
    expect(huge.status).toBe(413);

    // Unknown method (-32601)
    const unknownMethod = await post(served, {
      jsonrpc: "2.0",
      id: 2,
      method: "nope/method",
    });
    expect(unknownMethod.status).toBe(200);
    expect(await unknownMethod.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32_601 },
    });

    // Unknown tool (-32602)
    const unknownTool = await post(served, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "missing_tool", arguments: {} },
    });
    expect(unknownTool.status).toBe(200);
    expect(await unknownTool.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32_602 },
    });
  });

  it("rejects malformed tool arguments before invoking the handler", async () => {
    const calls: unknown[] = [];
    const served = await serveMcpTools({
      name: "yuki",
      tools: [
        {
          name: "open",
          inputSchema: { type: "object" },
          handler: (input) => {
            calls.push(input);
            return "ok";
          },
        },
      ],
    });
    active.push(served);
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call" };
    for (const args of [[2, 3], null, 1, false, "bad"]) {
      const response = await post(served, {
        ...request,
        params: { name: "open", arguments: args },
      });
      expect(await response.json()).toMatchObject({
        id: 1,
        error: { code: -32_602 },
      });
    }
    expect(calls).toEqual([]);
    const omitted = await post(served, {
      ...request,
      params: { name: "open" },
    });
    expect(await omitted.json()).toHaveProperty("result");
    expect(calls).toEqual([{}]);
  });

  it("handles initialize, notifications/initialized, tools/list, tools/call (text, image, thrown error), setTools SSE, and cancellation", async () => {
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();

    const served = await serveMcpTools({
      name: "yuki",
      instructions: "Use these host tools.",
      tools: [
        {
          name: "text_tool",
          description: "Returns plain text",
          inputSchema: {
            type: "object",
            properties: { who: { type: "string" } },
          },
          annotations: { readOnlyHint: true },
          handler: (input) =>
            `hi:${typeof input.who === "string" ? input.who : ""}`,
        },
        {
          name: "image_tool",
          inputSchema: { type: "object", properties: {} },
          handler: () => ({
            content: [
              { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
              { type: "text", text: "caption" },
            ],
          }),
        },
        {
          name: "fail_tool",
          inputSchema: { type: "object", properties: {} },
          handler: () => {
            throw new Error("boom");
          },
        },
        {
          name: "slow_tool",
          inputSchema: { type: "object", properties: {} },
          handler: async (_input, { signal }) => {
            started.resolve();
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => {
                aborted.resolve();
                resolve();
              });
            });
            return "cancelled";
          },
        },
      ],
    });
    active.push(served);

    // Initialize
    const initRes = await post(served, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";
    expect(sessionId).toMatch(/^yuki-host-tools-/u);
    expect(await initRes.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "yuki", version: "1.0.0" },
        instructions: "Use these host tools.",
      },
    });

    // Notification -> 202
    const notif = await post(
      served,
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      { "mcp-session-id": sessionId },
    );
    expect(notif.status).toBe(202);

    // tools/list
    const listRes = await post(
      served,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { "mcp-session-id": sessionId },
    );
    expect(await listRes.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      result: {
        tools: [
          { name: "text_tool", annotations: { readOnlyHint: true } },
          { name: "image_tool" },
          { name: "fail_tool" },
          { name: "slow_tool" },
        ],
      },
    });

    // tools/call text, image, thrown error
    const textCall = await post(served, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "text_tool", arguments: { who: "yuki" } },
    });
    expect(await textCall.json()).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { content: [{ type: "text", text: "hi:yuki" }] },
    });

    const imgCall = await post(served, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "image_tool", arguments: {} },
    });
    expect(await imgCall.json()).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: {
        content: [
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          { type: "text", text: "caption" },
        ],
      },
    });

    const errCall = await post(served, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "fail_tool", arguments: {} },
    });
    expect(await errCall.json()).toEqual({
      jsonrpc: "2.0",
      id: 5,
      result: { content: [{ type: "text", text: "boom" }], isError: true },
    });

    // Cancellation via notifications/cancelled
    const slowPromise = post(
      served,
      {
        jsonrpc: "2.0",
        id: "req-slow",
        method: "tools/call",
        params: { name: "slow_tool", arguments: {} },
      },
      { "mcp-session-id": sessionId },
    );
    await started.promise;
    const cancelRes = await post(
      served,
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: "req-slow" },
      },
      { "mcp-session-id": sessionId },
    );
    expect(cancelRes.status).toBe(202);
    await aborted.promise;
    await slowPromise;

    // SSE stream receives notifications/tools/list_changed on setTools
    const sseController = new AbortController();
    const sseRes = await fetch(served.server.url, {
      method: "GET",
      headers: {
        ...served.server.headers,
        accept: "text/event-stream",
        "mcp-session-id": sessionId,
      },
      signal: sseController.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();
    served.setTools([
      {
        name: "next_tool",
        inputSchema: { type: "object", properties: {} },
        handler: () => "next",
      },
    ]);
    const chunk = await reader?.read();
    const rawValue: unknown = chunk?.value;
    const sseText =
      rawValue instanceof Uint8Array ? new TextDecoder().decode(rawValue) : "";
    expect(sseText).toContain("notifications/tools/list_changed");
    sseController.abort();

    // Idempotent close
    await served.close();
    await served.close();
  });
});
