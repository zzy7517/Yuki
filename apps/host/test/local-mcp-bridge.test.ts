/*
 * Credential-free local stdio MCP bridge: forwards MCP JSON-RPC from a plain
 * stdio shim (`local-shim.mjs`) to `serveMcpTools` over a private Unix socket
 * or named pipe without exposing Bearer headers, env vars, or tokens in args.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { serveMcpTools } from "@botiverse/oar/mcp";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeLocalTools } from "../src/mcp/local-bridge";

/** Run one stdio shim process, send JSON-RPC lines, close stdin, and read all JSON replies. */
async function callShim(
  command: string,
  args: readonly string[],
  lines: readonly object[],
): Promise<Record<string, unknown>[]> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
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
      if (code !== 0) {
        reject(new Error(`shim exited ${String(code)}: ${stderr}`));
        return;
      }
      const parsed = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      resolve(parsed);
    });
    for (const line of lines) {
      child.stdin.write(`${JSON.stringify(line)}\n`);
    }
    child.stdin.end();
  });
}

describe("local stdio MCP bridge", () => {
  let closeBridge: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await closeBridge?.();
    closeBridge = undefined;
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
    expect(token).toMatch(/^Bearer /);

    const bridged = await bridgeLocalTools(served, () => undefined);
    closeBridge = bridged.close;

    // No headers, no env, and no secret in args.
    expect(bridged.server.name).toBe("yuki");
    expect("type" in bridged.server).toBe(false);
    expect(bridged.server.env).toBeUndefined();
    expect(bridged.server.args?.join(" ") ?? "").not.toContain(
      token.slice("Bearer ".length),
    );

    const endpoint = bridged.server.args?.[1];
    expect(endpoint).toBeDefined();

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
    closeBridge = undefined;
    if (process.platform !== "win32" && endpoint !== undefined) {
      expect(existsSync(dirname(endpoint))).toBe(false);
    }
  });
});
