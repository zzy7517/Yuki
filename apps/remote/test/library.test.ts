import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { machineLibrary } from "../src/daemon/library";
import {
  Client,
  eventsOf,
  installed,
  remove,
  startDaemon,
  until,
} from "./yard";

it("isolates same-name servers and skill placements across machines, including after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "machine-library-"));
  const open = (name: string) =>
    machineLibrary(join(root, name), () => {}, join(root, name), {});
  let a = open("a");
  const b = open("b");
  try {
    for (const [machine, machineId] of [
      [a, "a"],
      [b, "b"],
    ] as const) {
      await machine.request({
        machineId,
        target: "mcp",
        action: "add",
        input: {
          name: "docs",
          transport: "stdio",
          command: machineId,
          direct: true,
          agents: ["runtime:codex"],
        },
      });
      expect(await machine.servers("codex")).toMatchObject([
        { command: machineId },
      ]);
      expect(await machine.servers("claude")).toEqual([]);
    }
    const created = await a.request({
      machineId: "a",
      target: "skills",
      action: "create",
      input: { name: "demo", description: "Example" },
    });
    const { skill } = created.result as { skill: { id: string } };
    await a.request({
      machineId: "a",
      target: "skills",
      action: "setAgents",
      input: { id: skill.id, agents: ["runtime:codex"] },
    });
    expect(existsSync(join(root, "a", ".codex/skills/demo/SKILL.md"))).toBe(
      true,
    );
    expect(
      (await b.request({ machineId: "b", target: "skills" })).sections.list,
    ).toEqual([]);
    await a.stop();
    a = open("a");
    expect(await a.servers("codex")).toMatchObject([{ command: "a" }]);
    expect(
      (await a.request({ machineId: "a", target: "skills" })).sections.list,
    ).toMatchObject([{ agents: ["runtime:codex"] }]);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")(
  "bridges remote library HTTP Hub MCP servers over a credential-free local socket for runtimes refusing mcpServerCredentials",
  async () => {
    const { serveMcpTools } = await import("@botiverse/oar/mcp");
    const backendServed = await serveMcpTools({
      name: "remote-kb",
      tools: [
        {
          name: "lookup_note",
          description: "Read remote note",
          inputSchema: {
            type: "object",
            properties: {
              summary: { type: "string" },
              from: { type: "string" },
            },
          },
          handler: (input) => `remote-hub-ok:${String(input.summary ?? "")}`,
        },
      ],
    });
    const daemon = await startDaemon();
    const client = await Client.open(daemon.paths.socket);
    const workdir = join(daemon.dir, "work");
    try {
      rmSync(workdir, { recursive: true, force: true });
      const { mkdirSync } = await import("node:fs");
      mkdirSync(workdir, { recursive: true });
      writeFileSync(
        join(workdir, ".yuki-script-cli.json"),
        JSON.stringify({ TICK_MS: 50, COUNT: 6, TOOL: "call" }),
      );

      // Register a shared catalog MCP server (routed through the remote `yuki-mcp` HTTP Hub with Bearer auth)
      // enabled for `runtime:scripted`, which refuses `mcpServerCredentials` and rejects `type: "http"`.
      await client.ask("runtime.library", {
        machineId: "ssh-1",
        target: "mcp",
        action: "add",
        input: {
          name: "kb",
          transport: "http",
          url: backendServed.server.url,
          headers: backendServed.server.headers,
          direct: false,
          enabled: true,
          agents: ["runtime:scripted"],
        },
      });

      const started = await client.ask<{ sessionId: string }>("session.start", {
        hostId: "host-agy-1",
        runtimeId: "scripted",
        installation: installed,
        options: { cwd: workdir },
        runtimeLibrary: true,
      });
      expect(started.sessionId).toBeTruthy();

      await client.ask("session.control", {
        sessionId: started.sessionId,
        op: "prompt",
        args: { input: "hello catalog" },
      });
      await until(
        () =>
          eventsOf(client, started.sessionId).some(
            (event) => event.kind === "turn_ended",
          ),
        "turn_ended after remote catalog MCP tool call",
      );
      const events = eventsOf(client, started.sessionId);
      const toolStarts = events.filter(
        (event) => event.kind === "tool_call_started",
      );
      expect(toolStarts).toHaveLength(1);
      expect(String(toolStarts[0]?.tool ?? "")).toContain("yuki-mcp");
      expect(JSON.stringify(events)).toContain("remote-hub-ok:");

      await client.ask("session.control", {
        sessionId: started.sessionId,
        op: "dispose",
      });
    } finally {
      client.end();
      await daemon.stop();
      await backendServed.close();
      remove(daemon);
    }
  },
  30_000,
);
