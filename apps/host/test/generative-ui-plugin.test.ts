import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isShowWidgetTool,
  type AgentMessage,
  type HostPluginView,
} from "@yuki/client-contracts";
import { assert, describe, expect, it } from "vitest";
import { replyOf } from "../src/conversations/reply";
import {
  GENERATIVE_UI_PLUGIN_ID,
  GENERATIVE_UI_TOOL_INSTRUCTIONS,
  GenerativeUiPlugin,
  HostPluginManager,
  MAX_WIDGET_CODE_CHARS,
  WIDGET_GUIDE_TOPICS,
} from "../src/plugins";
import { MEMORY_LOG_PLUGIN_ID } from "../src/plugins/memory-log";
import { registryOf, runtimeOf, World } from "./world";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("HostPluginManager generalizations", () => {
  it("aggregates sessionToolBundle instructions, skips duplicate tool names, and isolates events:listen", async () => {
    const dir = tempDir("yuki-plugin-gen-");
    try {
      const warnings: string[] = [];
      const manager = new HostPluginManager({
        dataDir: dir,
        warn: (line) => warnings.push(line),
      });

      const observed: string[] = [];
      let changes = 0;
      const offChange = manager.onChange(() => {
        changes += 1;
      });

      manager.register({
        manifest: {
          id: "test.no-events",
          name: "No Events",
          version: "1.0.0",
          description: "Lacks events:listen",
          capabilities: [],
        },
        activate(ctx) {
          ctx.onEvent(() => {});
        },
      });
      await expect(manager.enable("test.no-events")).rejects.toThrow(
        /lacks required capability: events:listen/u,
      );

      manager.register({
        manifest: {
          id: "test.alpha",
          name: "Alpha",
          version: "1.0.0",
          description: "First plugin",
          capabilities: ["mcp:tools", "events:listen"],
        },
        activate(ctx) {
          ctx.registerSessionTools(
            () => [
              {
                name: "shared_tool",
                description: "from alpha",
                inputSchema: { type: "object", properties: {} },
                handler: () => "alpha",
              },
            ],
            { instructions: "Alpha instructions" },
          );
          ctx.onEvent((event) => {
            if (event.type === "task.activity") {
              observed.push(`${event.taskId}:${event.kind}`);
            }
          });
        },
      });

      manager.register({
        manifest: {
          id: "test.beta",
          name: "Beta",
          version: "1.0.0",
          description:
            "Second plugin with colliding tool and throwing event listener",
          capabilities: ["mcp:tools", "events:listen"],
          toggleable: false,
          managedBy: "memory",
        },
        activate(ctx) {
          ctx.registerSessionTools(
            () => [
              {
                name: "shared_tool",
                description: "duplicate from beta",
                inputSchema: { type: "object", properties: {} },
                handler: () => "beta",
              },
              {
                name: "beta_only",
                description: "unique from beta",
                inputSchema: { type: "object", properties: {} },
                handler: () => "beta-only",
              },
            ],
            { instructions: "Beta instructions" },
          );
          ctx.onEvent(() => {
            throw new Error("listener-boom");
          });
        },
      });

      await manager.enable("test.alpha");
      await manager.enable("test.beta");

      const bundle = manager.sessionToolBundle({
        agentId: "a1",
        conversationId: "c1",
      });
      expect(bundle.tools.map((t) => t.name)).toEqual([
        "shared_tool",
        "beta_only",
      ]);
      expect(bundle.instructions).toEqual([
        "Alpha instructions",
        "Beta instructions",
      ]);
      expect(warnings.some((w) => w.includes("duplicate session tool"))).toBe(
        true,
      );

      manager.emitEvent({
        type: "task.activity",
        taskId: "t1",
        kind: "created",
      });
      expect(observed).toEqual(["t1:created"]);
      expect(warnings.some((w) => w.includes("listener-boom"))).toBe(true);

      const betaStatus = manager.get("test.beta");
      expect(betaStatus?.toggleable).toBe(false);
      expect(betaStatus?.managedBy).toBe("memory");
      expect(changes).toBeGreaterThan(0);

      await manager.disable("test.alpha");
      manager.emitEvent({
        type: "task.activity",
        taskId: "t2",
        kind: "updated",
      });
      expect(observed).toEqual(["t1:created"]);
      offChange();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GenerativeUiPlugin", () => {
  it("validates show_widget inputs, serves progressive widget guides, and respects deactivate()", async () => {
    const dir = tempDir("yuki-genui-");
    try {
      const manager = new HostPluginManager({ dataDir: dir, warn: () => {} });
      const plugin = new GenerativeUiPlugin();
      manager.register(plugin);
      await manager.enable(GENERATIVE_UI_PLUGIN_ID);

      const bundle = manager.sessionToolBundle({
        agentId: "a1",
        conversationId: "c1",
      });
      expect(bundle.tools.map((t) => t.name)).toEqual([
        "show_widget",
        "read_widget_guide",
      ]);
      expect(bundle.instructions).toEqual([GENERATIVE_UI_TOOL_INSTRUCTIONS]);

      const showWidget = bundle.tools.find((t) => t.name === "show_widget");
      const readGuide = bundle.tools.find(
        (t) => t.name === "read_widget_guide",
      );
      assert.isDefined(showWidget);
      assert.isDefined(readGuide);

      const signal = new AbortController().signal;

      // Empty title & code fail with actionable errors
      const noTitle = showWidget.handler(
        { title: "   ", widget_code: "<div>hi</div>" },
        { signal },
      );
      expect((noTitle as { isError?: boolean }).isError).toBe(true);

      const noCode = showWidget.handler(
        { title: "Chart", widget_code: "" },
        { signal },
      );
      expect((noCode as { isError?: boolean }).isError).toBe(true);

      const tooBig = showWidget.handler(
        { title: "Huge", widget_code: "x".repeat(MAX_WIDGET_CODE_CHARS + 1) },
        { signal },
      );
      expect((tooBig as { isError?: boolean }).isError).toBe(true);

      // Valid widget renders
      const ok = showWidget.handler(
        {
          title: "Latency Calculator",
          widget_code:
            "<div><button onclick=\"window.sendPrompt('Use p99')\">Pick</button></div>",
        },
        { signal },
      );
      expect(typeof ok).toBe("string");
      expect(String(ok)).toContain("Latency Calculator");

      // Progressive disclosure topics
      for (const topic of WIDGET_GUIDE_TOPICS) {
        const text = readGuide.handler({ topic }, { signal });
        expect(typeof text).toBe("string");
        expect(String(text).length).toBeGreaterThan(40);
      }
      const badTopic = readGuide.handler(
        { topic: "unknown-topic" },
        { signal },
      );
      expect((badTopic as { isError?: boolean }).isError).toBe(true);

      // Deactivate blocks stale tool handles
      await manager.disable(GENERATIVE_UI_PLUGIN_ID);
      const afterDisable = showWidget.handler(
        { title: "Late", widget_code: "<div>late</div>" },
        { signal },
      );
      expect((afterDisable as { isError?: boolean }).isError).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches both bare and MCP-prefixed show_widget names in replyOf", () => {
    expect(isShowWidgetTool("show_widget")).toBe(true);
    expect(isShowWidgetTool("mcp__yuki__show_widget")).toBe(true);
    expect(isShowWidgetTool("yuki__show_widget")).toBe(true);
    expect(isShowWidgetTool("write_artifact")).toBe(false);

    const zeroUsage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    };
    const rows: AgentMessage[] = [
      { role: "user", content: "draw chart", timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "mcp__yuki__show_widget",
            arguments: {
              title: "Throughput",
              widget_code: "<svg viewBox='0 0 100 40'></svg>",
            },
          },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage: zeroUsage,
        stopReason: "toolUse",
        timestamp: 2,
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "mcp__yuki__show_widget",
        content: [{ type: "text", text: "Rendered inline interactive widget" }],
        isError: false,
        timestamp: 3,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Here is the interactive chart." }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude",
        usage: zeroUsage,
        stopReason: "stop",
        timestamp: 4,
      },
    ];

    const reply = replyOf(rows);
    expect(reply.activity).toHaveLength(1);
    expect(reply.activity[0]?.details).toEqual({
      title: "Throughput",
      widget_code: "<svg viewBox='0 0 100 40'></svg>",
    });
  });
});

describe("Host plugins wire & World integration", () => {
  it("lists built-in plugins, persists generative-ui toggle, refuses managed plugins, keeps generative-ui active when memory stops, and mounts MCP tools onto sessions", async () => {
    const runtime = runtimeOf("claude", (turn) => {
      turn.say("ok");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { agent, conversation } = await world.freeChat("Ada", "claude");
      const listed = (await world.call("plugins", "list", {})) as {
        plugins: HostPluginView[];
      };

      const genUi = listed.plugins.find(
        (p) => p.id === GENERATIVE_UI_PLUGIN_ID,
      );
      const memLog = listed.plugins.find((p) => p.id === MEMORY_LOG_PLUGIN_ID);
      assert.isDefined(genUi);
      assert.isDefined(memLog);
      expect(genUi.enabled).toBe(true);
      expect(genUi.toggleable).toBe(true);
      expect(memLog.toggleable).toBe(false);
      expect(memLog.managedBy).toBe("memory");

      // Session tools include Generative UI by default even when memory is off
      const initialTools = world.host.product.plugins.sessionToolBundle({
        agentId: agent.id,
        conversationId: conversation.id,
      });
      expect(initialTools.tools.map((t) => t.name)).toEqual([
        "show_widget",
        "read_widget_guide",
      ]);

      // Managed plugin cannot be toggled via plugins.setEnabled
      await expect(
        world.call("plugins", "setEnabled", {
          pluginId: MEMORY_LOG_PLUGIN_ID,
          enabled: true,
        }),
      ).rejects.toThrow(/managed/i);

      // Stopping memory must not disable generative-ui
      await world.call("conversations", "setMemory", {
        enabled: true,
        provider: "sqlite",
      });
      await world.call("conversations", "setMemory", {
        enabled: false,
      });
      expect(
        world.host.product.plugins.isEnabled(GENERATIVE_UI_PLUGIN_ID),
      ).toBe(true);

      // Disable and re-enable generative-ui via wire op
      const disabledRes = (await world.call("plugins", "setEnabled", {
        pluginId: GENERATIVE_UI_PLUGIN_ID,
        enabled: false,
      })) as { plugin: HostPluginView };
      expect(disabledRes.plugin.enabled).toBe(false);
      expect(
        world.host.product.plugins.isEnabled(GENERATIVE_UI_PLUGIN_ID),
      ).toBe(false);
      expect(
        world.host.product.plugins.sessionTools({
          agentId: agent.id,
          conversationId: conversation.id,
        }),
      ).toHaveLength(0);

      const enabledRes = (await world.call("plugins", "setEnabled", {
        pluginId: GENERATIVE_UI_PLUGIN_ID,
        enabled: true,
      })) as { plugin: HostPluginView };
      expect(enabledRes.plugin.enabled).toBe(true);
      expect(
        world.host.product.plugins.isEnabled(GENERATIVE_UI_PLUGIN_ID),
      ).toBe(true);
      expect(
        world.host.product.plugins
          .sessionTools({
            agentId: agent.id,
            conversationId: conversation.id,
          })
          .map((t) => t.name),
      ).toEqual(["show_widget", "read_widget_guide"]);
    } finally {
      await world.stop();
    }
  });
});
