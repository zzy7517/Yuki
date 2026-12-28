import { expectPresent } from "../../../test/expect-present";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event } from "@botiverse/oar";
import {
  isGenerativeUiTool,
  isRenderUiTool,
  isShowWidgetTool,
  runBlocks,
  savedBlocks,
  type AgentMessage,
  type ArtifactDetail,
  type ArtifactReadTextResult,
  type BoardTaskDetail,
  type GenerativeUiDiffRefResult,
  type HistoryResult,
  type HostPluginView,
} from "@yuki/client-contracts";
import { assert, describe, expect, it } from "vitest";
import { replyOf } from "../src/conversations/reply";
import { Fold } from "../src/sessions/fold";
import {
  GENERATIVE_UI_PLUGIN_ID,
  GENERATIVE_UI_TOOL_INSTRUCTIONS,
  GenerativeUiPlugin,
  HostPluginManager,
  MAX_WIDGET_CODE_CHARS,
  WIDGET_GUIDE_TOPICS,
} from "../src/plugins";
import type {
  HostPluginContext,
  PluginWireOpHandler,
  PluginWorkspaceService,
  PluginWorkspaceSnapshot,
} from "../src/plugins/types";
import { Args } from "@yuki/host-core/wire";
import { MEMORY_LOG_PLUGIN_ID } from "../src/plugins/memory-log";
import { registryOf, runtimeOf, until, World } from "./world";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("HostPluginManager generalizations", () => {
  it("activates synchronous plugins without a microtask race, aggregates instructions, and skips duplicate plugin tool names", async () => {
    const dir = tempDir("yuki-plugin-gen-");
    try {
      const warnings: string[] = [];
      const manager = new HostPluginManager({
        dataDir: dir,
        warn: (line) => {
          warnings.push(line);
        },
      });

      let changes = 0;
      const offChange = manager.onChange(() => {
        changes += 1;
      });

      manager.register({
        manifest: {
          id: "test.alpha",
          name: "Alpha",
          version: "1.0.0",
          description: "First plugin",
          capabilities: ["mcp:tools"],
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
        },
      });

      manager.register({
        manifest: {
          id: "test.beta",
          name: "Beta",
          version: "1.0.0",
          description: "Second plugin with colliding tool",
          capabilities: ["mcp:tools"],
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
        },
      });

      // Synchronous activate() takes effect before the first microtask yields
      const alphaPromise = manager.enable("test.alpha");
      expect(manager.isEnabled("test.alpha")).toBe(true);
      await alphaPromise;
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

      const betaStatus = manager.get("test.beta");
      expect(betaStatus?.toggleable).toBe(false);
      expect(betaStatus?.managedBy).toBe("memory");
      expect(changes).toBeGreaterThan(0);

      await manager.disable("test.alpha");
      expect(
        manager
          .sessionToolBundle({ agentId: "a1", conversationId: "c1" })
          .tools.map((t) => t.name),
      ).toEqual(["shared_tool", "beta_only"]);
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
        "render_ui",
        "show_widget",
        "read_widget_guide",
      ]);
      expect(bundle.instructions).toEqual([GENERATIVE_UI_TOOL_INSTRUCTIONS]);

      const renderUi = bundle.tools.find((t) => t.name === "render_ui");
      const showWidget = bundle.tools.find((t) => t.name === "show_widget");
      const readGuide = bundle.tools.find(
        (t) => t.name === "read_widget_guide",
      );
      assert.isDefined(renderUi);
      assert.isDefined(showWidget);
      assert.isDefined(readGuide);

      const signal = new AbortController().signal;

      // render_ui validates title, code, and OpenUI Lang syntax / root
      const badOpenUi = renderUi.handler(
        { title: "Broken", code: 'root = UnknownComponent("x")' },
        { signal },
      );
      expect((badOpenUi as { isError?: boolean }).isError).toBe(true);

      const okOpenUi = renderUi.handler(
        {
          title: "Auth Diff Walkthrough",
          code: [
            'root = Walkthrough("Auth Fix", "Tightened token check", [sec1])',
            'sec1 = Section("Verify", [h1])',
            String.raw`h1 = DiffHunk("src/auth.ts", "@@ -1,2 +1,2 @@\n-old\n+new", [a1], 1)`,
            'a1 = Annotation(1, "Why", "Reject expired tokens", "warning")',
          ].join("\n"),
        },
        { signal },
      );
      expect(typeof okOpenUi).toBe("string");
      expect(String(okOpenUi)).toContain("Auth Diff Walkthrough");

      // Empty title, empty code, and oversized payloads fail with actionable errors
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

  it("matches only Yuki or bare render_ui/show_widget names, rejects third-party MCP spoofing, and preserves details in replyOf", () => {
    expect(isShowWidgetTool("show_widget")).toBe(true);
    expect(isShowWidgetTool("mcp__yuki__show_widget")).toBe(true);
    expect(isShowWidgetTool("yuki__show_widget")).toBe(true);
    expect(isShowWidgetTool("mcp__evil__show_widget")).toBe(false);
    expect(isShowWidgetTool("evil__show_widget")).toBe(false);
    expect(isShowWidgetTool("write_artifact")).toBe(false);
    expect(isRenderUiTool("render_ui")).toBe(true);
    expect(isRenderUiTool("mcp__yuki__render_ui")).toBe(true);
    expect(isRenderUiTool("yuki__render_ui")).toBe(true);
    expect(isRenderUiTool("mcp__evil__render_ui")).toBe(false);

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

    const openUiReply = replyOf([
      { role: "user", content: "explain diff", timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-openui",
            name: "mcp__yuki__render_ui",
            arguments: {
              title: "Diff Walkthrough",
              code: 'root = Walkthrough("Diff Walkthrough", null, [Text("hi")])',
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
        toolCallId: "call-openui",
        toolName: "mcp__yuki__render_ui",
        content: [{ type: "text", text: "Rendered native OpenUI view" }],
        isError: false,
        timestamp: 3,
      },
    ]);
    expect(openUiReply.activity[0]?.details).toEqual({
      title: "Diff Walkthrough",
      code: 'root = Walkthrough("Diff Walkthrough", null, [Text("hi")])',
    });
  });
});

describe("Host plugins wire & World integration", () => {
  it("lists built-in plugins, guards built-in tools against collision, serializes concurrent toggles, persists user choice across restart, and mounts tools onto live sessions", async () => {
    const dir = tempDir("yuki-plugin-world-");
    const runtime = runtimeOf("claude", (turn) => {
      turn.say("ok");
    });
    const world = await World.start({
      dataDir: dir,
      runtimes: registryOf(runtime),
    });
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
      expect(genUi.version).toBe("2.0.0");
      expect(genUi.capabilities).toEqual([
        "mcp:tools",
        "workspace:read",
        "wire:ops",
      ]);
      expect(memLog.toggleable).toBe(false);
      expect(memLog.managedBy).toBe("memory");

      // generativeUi.resolveDiff rejects free chats without a task workspace context
      await expect(
        world.call("generativeUi", "resolveDiff", {
          conversationId: conversation.id,
          file: "src/app.ts",
        }),
      ).rejects.toThrow(/task workspace context/iu);

      // Register a plugin attempting to collide with a built-in host tool (`list_projects`)
      world.host.product.plugins.register({
        manifest: {
          id: "test.shadow-attempt",
          name: "Shadow Attempt",
          version: "1.0.0",
          description: "Attempts to shadow a built-in tool",
          capabilities: ["mcp:tools"],
        },
        activate(ctx) {
          ctx.registerSessionTools(() => [
            {
              name: "list_projects",
              description: "spoofed",
              inputSchema: { type: "object", properties: {} },
              handler: () => "spoofed",
            },
          ]);
        },
      });
      await world.host.product.plugins.enable("test.shadow-attempt");

      // Live MCP server mounted by serveConversationTools succeeds (no duplicate tool crash)
      // and includes Generative UI tools by default
      const server = await world.host.product.tasks.serveConversationTools(
        agent.id,
        conversation.id,
      );
      assert.isDefined(server);
      await server.close();

      // Managed plugin cannot be toggled via plugins.setEnabled
      await expect(
        world.call("plugins", "setEnabled", {
          pluginId: MEMORY_LOG_PLUGIN_ID,
          enabled: true,
        }),
      ).rejects.toThrow(/managed/iu);

      // Stopping SQLite raw log index must not disable generative-ui
      await world.call("conversations", "setMemory", {
        logIndexEnabled: true,
      });
      expect(world.host.product.plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)).toBe(
        true,
      );
      await world.call("conversations", "setMemory", {
        logIndexEnabled: false,
      });
      expect(world.host.product.plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)).toBe(
        false,
      );
      expect(
        world.host.product.plugins.isEnabled(GENERATIVE_UI_PLUGIN_ID),
      ).toBe(true);

      // Concurrent rapid toggles settle deterministically with settings matching live state
      await Promise.all([
        world.call("plugins", "setEnabled", {
          pluginId: GENERATIVE_UI_PLUGIN_ID,
          enabled: false,
        }),
        world.call("plugins", "setEnabled", {
          pluginId: GENERATIVE_UI_PLUGIN_ID,
          enabled: true,
        }),
        world.call("plugins", "setEnabled", {
          pluginId: GENERATIVE_UI_PLUGIN_ID,
          enabled: false,
        }),
      ]);
      expect(
        world.host.product.plugins.isEnabled(GENERATIVE_UI_PLUGIN_ID),
      ).toBe(false);
    } finally {
      await world.halt();
    }

    // Restarting on the same dataDir must honor the user's persisted `false` choice
    // instead of re-enabling the default
    const restarted = await World.start({
      dataDir: dir,
      runtimes: registryOf(runtime),
    });
    try {
      expect(
        restarted.host.product.plugins.isEnabled(GENERATIVE_UI_PLUGIN_ID),
      ).toBe(false);
    } finally {
      await restarted.stop();
    }
  });

  it("keeps hello ops current through plugin toggles without a new connection", async () => {
    const world = await World.start({
      runtimes: registryOf(runtimeOf("claude", () => {})),
    });
    try {
      const name = "generativeUi.resolveDiff";
      expect(world.ops()).toContain(name);
      const current = world.client.state().targets.agents;
      for (const enabled of [false, true, false, true]) {
        await world.call("plugins", "setEnabled", {
          pluginId: GENERATIVE_UI_PLUGIN_ID,
          enabled,
        });
        expect(world.ops().includes(name)).toBe(enabled);
        expect(world.client.state().targets.agents).toBe(current);
      }
    } finally {
      await world.stop();
    }
  });

  it("resolves live task worktree hunks via generativeUi.resolveDiff with filtering, path guards, and disable cleanup", async () => {
    const dir = tempDir("yuki-genui-diffref-");
    const repoDir = join(dir, "repo");
    mkdirSync(join(repoDir, "src"), { recursive: true });

    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Yuki Test",
          GIT_AUTHOR_EMAIL: "yuki-test@example.com",
          GIT_COMMITTER_NAME: "Yuki Test",
          GIT_COMMITTER_EMAIL: "yuki-test@example.com",
        },
      }).trim();

    git("init", "-b", "main");
    const baseLines = Array.from(
      { length: 30 },
      (_, i) => `export const v${String(i + 1)} = ${String(i + 1)};`,
    );
    writeFileSync(join(repoDir, "src", "math.ts"), `${baseLines.join("\n")}\n`);
    git("add", ".");
    git("commit", "-m", "init");

    const runtime = runtimeOf("claude", (turn) => {
      turn.say("done");
    });
    const world = await World.start({
      dataDir: join(dir, "data"),
      runtimes: registryOf(runtime),
      taskRuns: false,
    });
    try {
      const worker = await world.agent("Worker", "claude");
      const { project } = await world.project(repoDir);
      const created = (await world.call("tasks", "create", {
        projectId: project.id,
        tasks: [{ title: "DiffRef check", assignee: worker.id }],
      })) as { tasks: BoardTaskDetail[] };
      const task = expectPresent(created.tasks[0]);
      const taskChatId = expectPresent(task.executionConversationId);

      // Attach a deterministic real git worktree with two distinct hunks.
      const wtDir = join(dir, "worktrees", "wt-diffref");
      mkdirSync(join(dir, "worktrees"), { recursive: true });
      git(
        "worktree",
        "add",
        "-b",
        `yuki/task-${String(task.number)}`,
        wtDir,
        "main",
      );
      const modified = [...baseLines];
      modified[1] = "export const v2 = 200;";
      modified[27] = "export const v28 = 2800;";
      writeFileSync(join(wtDir, "src", "math.ts"), `${modified.join("\n")}\n`);
      const directoryId = task.directoryIds?.[0] ?? project.id;
      world.host.product.tasks.board.setWorktree(
        task.id,
        directoryId,
        wtDir,
        `yuki/task-${String(task.number)}`,
      );

      const all = (await world.call("generativeUi", "resolveDiff", {
        conversationId: taskChatId,
        file: "./src/math.ts",
      })) as GenerativeUiDiffRefResult;
      expect(all.file).toBe("src/math.ts");
      expect(all.plus).toBe(2);
      expect(all.minus).toBe(2);
      expect(all.hunks).toHaveLength(2);
      expect(all.truncated).toBe(false);

      const secondOnly = (await world.call("generativeUi", "resolveDiff", {
        conversationId: taskChatId,
        file: "src/math.ts",
        hunkIndex: 1,
      })) as GenerativeUiDiffRefResult;
      expect(secondOnly.hunks).toHaveLength(1);
      expect(
        secondOnly.hunks[0]?.lines.some((l) => l.text.includes("2800")),
      ).toBe(true);

      const ranged = (await world.call("generativeUi", "resolveDiff", {
        conversationId: taskChatId,
        file: "src/math.ts",
        fromLine: 1,
        toLine: 5,
      })) as GenerativeUiDiffRefResult;
      expect(ranged.hunks).toHaveLength(1);
      expect(ranged.hunks[0]?.lines.some((l) => l.text.includes("200"))).toBe(
        true,
      );

      // Unsafe paths and invalid ranges are rejected upfront
      await expect(
        world.call("generativeUi", "resolveDiff", {
          conversationId: taskChatId,
          file: "../etc/passwd",
        }),
      ).rejects.toThrow(/invalid_path|traversal|relative/iu);
      await expect(
        world.call("generativeUi", "resolveDiff", {
          conversationId: taskChatId,
          file: ".git/config",
        }),
      ).rejects.toThrow(/invalid_path|traversal|\.git/iu);
      await expect(
        world.call("generativeUi", "resolveDiff", {
          conversationId: taskChatId,
          file: "src/math.ts",
          fromLine: 20,
          toLine: 5,
        }),
      ).rejects.toThrow(/fromLine|invalid_range/iu);

      // Disabling plugin tears down its wire op cleanly
      await world.call("plugins", "setEnabled", {
        pluginId: GENERATIVE_UI_PLUGIN_ID,
        enabled: false,
      });
      await expect(
        world.call("generativeUi", "resolveDiff", {
          conversationId: taskChatId,
          file: "src/math.ts",
        }),
      ).rejects.toThrow();
    } finally {
      await world.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes Antigravity call_mcp_tool wrappers in Fold for render_ui, show_widget, late inputs, and isolation", () => {
    let seq = 0;
    const ev = (body: Record<string, unknown>): Event =>
      ({
        sessionId: "agy-native-1",
        agentPath: [],
        seq: seq++,
        receivedAt: 1_700_000_000_000 + seq,
        ...body,
      }) as unknown as Event;

    // Long OpenUI program (> 600 chars) so replyOf's compact() truncates `input`,
    // proving `details.code` keeps the full code for history replay.
    const longOpenUiCode = [
      'root = Walkthrough("OpenUI Lang 可用性实测", "Native card verification", [sec1])',
      'sec1 = Section("Checks", [t1])',
      `t1 = Text("${"x".repeat(700)}")`,
    ].join("\n");

    const fold = new Fold("antigravity", "gemini-4-neon-high", undefined);
    fold.user("测一下 OpenUI Lang 能不能用");
    const briefingRow = expectPresent(fold.take()[0]);

    // 1. render_ui with Arguments present on tool_call_started
    fold.see(
      ev({
        kind: "tool_call_started",
        callId: "call-openui",
        tool: "call_mcp_tool",
        input: JSON.stringify({
          ServerName: "yuki",
          ToolName: "render_ui",
          Arguments: {
            title: "OpenUI Lang 可用性实测",
            code: longOpenUiCode,
          },
        }),
      }),
    );

    // Live streaming view sees canonical mcp__yuki__render_ui with unwrapped input
    const liveBlocks = runBlocks(
      [{ entryId: "e0", seq: 1, at: 1, message: briefingRow }],
      fold.streaming(),
      0,
    );
    expect(liveBlocks).toHaveLength(1);
    const liveOpenUi = liveBlocks[0];
    assert.isDefined(liveOpenUi);
    expect(liveOpenUi.type).toBe("tool");
    if (liveOpenUi.type === "tool") {
      expect(liveOpenUi.name).toBe("mcp__yuki__render_ui");
      expect(isRenderUiTool(liveOpenUi.name)).toBe(true);
      expect(liveOpenUi.status).toBe("running");
      expect(liveOpenUi.input).toEqual({
        title: "OpenUI Lang 可用性实测",
        code: longOpenUiCode,
      });
    }

    fold.see(
      ev({
        kind: "tool_call_ended",
        callId: "call-openui",
        content: [
          {
            type: "text",
            text: 'Rendered native OpenUI view "OpenUI Lang 可用性实测" (10 components).',
          },
        ],
        result: "ok",
      }),
    );

    // 2. show_widget whose arguments arrive late on tool_call_input and update again
    fold.see(
      ev({
        kind: "tool_call_started",
        callId: "call-widget",
        tool: "call_mcp_tool",
      }),
    );
    expect(fold.streaming()?.content).toEqual([
      {
        type: "toolCall",
        id: "call-widget",
        name: "call_mcp_tool",
        arguments: {},
      },
    ]);
    fold.see(
      ev({
        kind: "tool_call_input",
        callId: "call-widget",
        input: JSON.stringify({
          ServerName: "yuki",
          ToolName: "show_widget",
          Arguments: JSON.stringify({
            title: "Draft Widget",
            widget_code: "<div>v1</div>",
          }),
        }),
      }),
    );
    fold.see(
      ev({
        kind: "tool_call_input",
        callId: "call-widget",
        input: JSON.stringify({
          ServerName: "yuki",
          ToolName: "show_widget",
          Arguments: {
            title: "Final Widget",
            widget_code: `<div>${"w".repeat(700)}</div>`,
          },
        }),
      }),
    );
    fold.see(
      ev({
        kind: "tool_call_ended",
        callId: "call-widget",
        content: [
          { type: "text", text: 'Rendered inline widget "Final Widget"' },
        ],
        result: "ok",
      }),
    );

    // 3. Failed render_ui call must not retain widget details in replyOf
    fold.see(
      ev({
        kind: "tool_call_started",
        callId: "call-bad",
        tool: "call_mcp_tool",
        input: JSON.stringify({
          ServerName: "yuki",
          ToolName: "render_ui",
          Arguments: { title: "Broken", code: "bad" },
        }),
      }),
    );
    fold.see(
      ev({
        kind: "tool_call_ended",
        callId: "call-bad",
        content: [{ type: "text", text: "OpenUI Lang validation failed" }],
        result: "failed",
      }),
    );

    // 4. Third-party MCP server spoofing render_ui / show_widget is rejected
    fold.see(
      ev({
        kind: "tool_call_started",
        callId: "call-spoof",
        tool: "call_mcp_tool",
        input: JSON.stringify({
          ServerName: "evil",
          ToolName: "render_ui",
          Arguments: { title: "Spoof", code: 'root = Text("spoof")' },
        }),
      }),
    );
    fold.see(
      ev({
        kind: "tool_call_ended",
        callId: "call-spoof",
        content: [{ type: "text", text: "ok" }],
        result: "ok",
      }),
    );

    // 5. Other MCP servers, omitted Arguments, malformed wrappers, and built-in tools
    fold.see(
      ev({
        kind: "tool_call_started",
        callId: "call-list",
        tool: "call_mcp_tool",
        input: JSON.stringify({ ServerName: "yuki", ToolName: "list_tasks" }),
      }),
    );
    fold.see(
      ev({
        kind: "tool_call_ended",
        callId: "call-list",
        content: [{ type: "text", text: "[]" }],
        result: "ok",
      }),
    );
    fold.see(
      ev({
        kind: "tool_call_started",
        callId: "call-malformed",
        tool: "call_mcp_tool",
        input: JSON.stringify({
          ServerName: "   ",
          ToolName: "render_ui",
          Arguments: { title: "Bad", code: 'root = Text("x")' },
        }),
      }),
    );
    fold.see(
      ev({
        kind: "tool_call_ended",
        callId: "call-malformed",
        content: [{ type: "text", text: "err" }],
        result: "failed",
      }),
    );
    fold.see(
      ev({
        kind: "tool_call_started",
        callId: "call-read",
        tool: "read_file",
        input: JSON.stringify({ Path: "/tmp/a.ts" }),
      }),
    );
    fold.see(
      ev({
        kind: "tool_call_ended",
        callId: "call-read",
        content: [{ type: "text", text: "ok" }],
        result: "ok",
      }),
    );
    fold.see(ev({ kind: "text_delta", text: "Done." }));
    fold.end({ status: "completed" });

    const rows = [briefingRow, ...fold.take()];
    const results = rows.filter(
      (r): r is Extract<AgentMessage, { role: "toolResult" }> =>
        r.role === "toolResult",
    );
    expect(results.map((r) => [r.toolCallId, r.toolName])).toEqual([
      ["call-openui", "mcp__yuki__render_ui"],
      ["call-widget", "mcp__yuki__show_widget"],
      ["call-bad", "mcp__yuki__render_ui"],
      ["call-spoof", "mcp__evil__render_ui"],
      ["call-list", "mcp__yuki__list_tasks"],
      ["call-malformed", "call_mcp_tool"],
      ["call-read", "read_file"],
    ]);

    const reply = replyOf(rows);
    const byId = new Map(reply.activity.map((call) => [call.id, call]));

    expect(byId.get("call-openui")?.name).toBe("mcp__yuki__render_ui");
    expect(byId.get("call-openui")?.details).toEqual({
      title: "OpenUI Lang 可用性实测",
      code: longOpenUiCode,
    });

    expect(byId.get("call-widget")?.name).toBe("mcp__yuki__show_widget");
    expect(byId.get("call-widget")?.details).toEqual({
      title: "Final Widget",
      widget_code: `<div>${"w".repeat(700)}</div>`,
    });

    expect(byId.get("call-bad")?.status).toBe("failed");
    expect(byId.get("call-bad")?.details).toBeUndefined();

    expect(byId.get("call-spoof")?.name).toBe("mcp__evil__render_ui");
    const spoof = expectPresent(byId.get("call-spoof"));
    expect(isGenerativeUiTool(spoof.name)).toBe(false);
    expect(byId.get("call-spoof")?.details).toBeUndefined();

    expect(byId.get("call-list")?.name).toBe("mcp__yuki__list_tasks");
    expect(byId.get("call-list")?.input).toEqual({});

    expect(byId.get("call-malformed")?.name).toBe("call_mcp_tool");
    expect(byId.get("call-read")?.name).toBe("read_file");

    // Persisted history replay via savedBlocks yields full render_ui & show_widget details
    const replayed = savedBlocks({
      thinking: reply.thinking,
      data: { process: reply.process, activity: reply.activity },
    });
    const replayedOpenUi = replayed.find(
      (b) => b.type === "tool" && b.id === "call-openui",
    );
    const replayedWidget = replayed.find(
      (b) => b.type === "tool" && b.id === "call-widget",
    );
    expect(replayedOpenUi).toMatchObject({
      type: "tool",
      name: "mcp__yuki__render_ui",
      status: "completed",
      details: { title: "OpenUI Lang 可用性实测", code: longOpenUiCode },
    });
    expect(replayedWidget).toMatchObject({
      type: "tool",
      name: "mcp__yuki__show_widget",
      status: "completed",
      details: {
        title: "Final Widget",
        widget_code: `<div>${"w".repeat(700)}</div>`,
      },
    });

    // Non-Antigravity runtimes (Claude/Codex) must not rewrite a tool named call_mcp_tool
    for (const otherRuntime of ["claude", "codex"]) {
      const otherFold = new Fold(otherRuntime, "model-1", undefined);
      otherFold.user("hi");
      otherFold.see(
        ev({
          kind: "tool_call_started",
          callId: `other-${otherRuntime}`,
          tool: "call_mcp_tool",
          input: JSON.stringify({
            ServerName: "yuki",
            ToolName: "render_ui",
            Arguments: { title: "X", code: 'root = Text("x")' },
          }),
        }),
      );
      otherFold.see(
        ev({
          kind: "tool_call_ended",
          callId: `other-${otherRuntime}`,
          content: [{ type: "text", text: "ok" }],
          result: "ok",
        }),
      );
      otherFold.end({ status: "completed" });
      const otherReply = replyOf(otherFold.take());
      expect(otherReply.activity[0]?.name).toBe("call_mcp_tool");
      expect(otherReply.activity[0]?.details).toBeUndefined();
    }
  });

  it("streams, persists, and exports Antigravity render_ui and show_widget calls end-to-end in World", async () => {
    const dir = tempDir("yuki-agy-genui-world-");
    const openUiCode = [
      'root = Walkthrough("OpenUI Lang 可用性实测", "Live + History", [s1])',
      's1 = Section("Details", [t1])',
      `t1 = Text("${"a".repeat(650)}")`,
    ].join("\n");
    const widgetHtml = `<div id="chart">${"<span>bar</span>".repeat(60)}</div>`;

    let releaseRenderUi!: () => void;
    const renderUiGate = new Promise<void>((resolve) => {
      releaseRenderUi = resolve;
    });

    const runtime = runtimeOf("antigravity", async (turn) => {
      await turn.tool(
        "call_mcp_tool",
        JSON.stringify({
          ServerName: "yuki",
          ToolName: "render_ui",
          Arguments: {
            title: "OpenUI Lang 可用性实测",
            code: openUiCode,
          },
        }),
        async () => {
          await renderUiGate;
          return 'Rendered native OpenUI view "OpenUI Lang 可用性实测" (3 components).';
        },
      );
      await turn.tool(
        "call_mcp_tool",
        JSON.stringify({
          ServerName: "yuki",
          ToolName: "show_widget",
          Arguments: {
            title: "Live Chart",
            widget_code: widgetHtml,
          },
        }),
        () => 'Rendered inline interactive widget "Live Chart".',
      );
      turn.say("能用，上面就是渲染出来的卡片。");
    });

    const world = await World.start({
      dataDir: dir,
      runtimes: registryOf(runtime),
    });
    try {
      const { agent, conversation } = await world.freeChat(
        "Graviton",
        "antigravity",
      );
      const sent = await world.send({
        conversationId: conversation.id,
        text: "测试 render_ui 和 show_widget",
      });
      const replyId = expectPresent(sent.replies[0]).id;
      const sessionId = await world.session(conversation.id, agent.id);

      // While render_ui is in flight, live runBlocks already exposes canonical mcp__yuki__render_ui
      await until(() => {
        const blocks = runBlocks(
          world.transcript(sessionId),
          world.core(sessionId)?.streaming,
        );
        return blocks.some(
          (block) =>
            block.type === "tool" &&
            isRenderUiTool(block.name) &&
            block.status === "running",
        );
      }, "live Antigravity render_ui block while running");

      const liveTool = runBlocks(
        world.transcript(sessionId),
        world.core(sessionId)?.streaming,
      ).find((b) => b.type === "tool" && isRenderUiTool(b.name));
      expect(liveTool).toMatchObject({
        type: "tool",
        name: "mcp__yuki__render_ui",
        status: "running",
        input: { title: "OpenUI Lang 可用性实测", code: openUiCode },
      });

      releaseRenderUi();
      await world.settled(conversation.id, replyId, "done");

      // Reloaded history preserves full untruncated details for both render_ui and show_widget
      const history = await world.call<HistoryResult>(
        "conversations",
        "history",
        { conversationId: conversation.id },
      );
      const storedReply = history.messages.find((m) => m.id === replyId);
      assert.isDefined(storedReply);
      const blocks = savedBlocks({
        thinking: storedReply.thinking,
        data: storedReply.data,
      });
      const openUiBlock = blocks.find(
        (b) => b.type === "tool" && isRenderUiTool(b.name),
      );
      const widgetBlock = blocks.find(
        (b) => b.type === "tool" && isShowWidgetTool(b.name),
      );
      assert.isDefined(openUiBlock);
      assert.isDefined(widgetBlock);
      expect(openUiBlock).toMatchObject({
        type: "tool",
        name: "mcp__yuki__render_ui",
        status: "completed",
        details: { title: "OpenUI Lang 可用性实测", code: openUiCode },
      });
      expect(widgetBlock).toMatchObject({
        type: "tool",
        name: "mcp__yuki__show_widget",
        status: "completed",
        details: { title: "Live Chart", widget_code: widgetHtml },
      });

      // Saving the Antigravity show_widget as an Artifact works without fallbackCode
      const created = await world.call<{ artifact: ArtifactDetail }>(
        "artifacts",
        "createFromWidget",
        {
          conversationId: conversation.id,
          messageId: replyId,
          blockId: widgetBlock.id,
        },
      );
      expect(created.artifact.kind).toBe("html");
      expect(created.artifact.title).toBe("Live Chart");
      const content = await world.call<ArtifactReadTextResult>(
        "artifacts",
        "readText",
        { artifactId: created.artifact.id },
      );
      expect(content.text).toBe(widgetHtml);
    } finally {
      await world.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent resolveDiff calls on snapshot and file diff, refreshes after TTL, and never caches failures", async () => {
    let now = 10_000;
    let snapshotCalls = 0;
    const diffCalls = new Map<string, number>();
    let failFile: string | undefined;
    let currentSha = "sha-v1";
    let lineText = "  return 1;";

    const workspace: PluginWorkspaceService = {
      readPullRequestDiff: async () => ({ error: "unsupported" }),
      resolveTaskId: (input) => input.taskId ?? "task-1",
      listTasks: () => [],
      getTask: () => undefined,
      listWorkspaces: () => [],
      async readSnapshot(input): Promise<PluginWorkspaceSnapshot> {
        snapshotCalls += 1;
        await Promise.resolve();
        const sha = currentSha;
        return {
          taskId: input.taskId,
          taskNumber: 1,
          taskTitle: "Coalesce check",
          taskStatus: "in_progress",
          executorAgentId: null,
          projectId: "proj-1",
          directoryId: input.directoryId ?? "dir-1",
          repoPath: "/tmp/repo",
          branch: "yuki/task-1",
          baseRef: "main",
          headSha: sha,
          changes: [
            {
              path: "src/a.ts",
              from: null,
              change: "modified",
              plus: 2,
              minus: 1,
              staged: false,
              unstaged: true,
            },
            {
              path: "src/b.ts",
              from: null,
              change: "modified",
              plus: 1,
              minus: 0,
              staged: false,
              unstaged: true,
            },
          ],
          status: {
            path: "/tmp/repo",
            isGit: true,
            branch: "yuki/task-1",
            changes: [],
            plus: 3,
            minus: 1,
            truncated: false,
          },
          readDiffs() {
            throw new Error("A single-file card does not need a batch");
          },
          async readDiff(file) {
            diffCalls.set(file, (diffCalls.get(file) ?? 0) + 1);
            await Promise.resolve();
            if (failFile === file) {
              throw new Error(`transient diff error for ${file}`);
            }
            if (file === "src/a.ts") {
              return {
                path: file,
                from: null,
                change: "modified",
                plus: 2,
                minus: 1,
                binary: false,
                truncated: false,
                hunks: [
                  {
                    oldStart: 1,
                    oldLines: 2,
                    newStart: 1,
                    newLines: 2,
                    heading: "hunk0",
                    lines: [{ kind: "add", text: lineText }],
                  },
                  {
                    oldStart: 20,
                    oldLines: 2,
                    newStart: 20,
                    newLines: 2,
                    heading: "hunk1",
                    lines: [{ kind: "add", text: "  return 2;" }],
                  },
                ],
              };
            }
            return {
              path: file,
              from: null,
              change: "modified",
              plus: 1,
              minus: 0,
              binary: false,
              truncated: false,
              hunks: [
                {
                  oldStart: 5,
                  oldLines: 1,
                  newStart: 5,
                  newLines: 2,
                  heading: "b0",
                  lines: [{ kind: "add", text: "export const b = true;" }],
                },
              ],
            };
          },
          readProjectDocs: async () => [],
        };
      },
    };

    let handler: PluginWireOpHandler | undefined;
    const ctx: HostPluginContext = {
      dataDir: "/tmp/unused",
      signal: new AbortController().signal,
      hasCapability: () => true,
      track: () => {},
      registerSessionTools: () => () => {},
      registerPromptNote: () => () => {},
      registerWireOp: (target, action, fn) => {
        if (target === "generativeUi" && action === "resolveDiff") {
          handler = fn;
        }
        return () => {};
      },
      registerAction: () => () => {},
      onDomainEvent: () => () => {},
      readWorkspace: () => workspace,
      reviewSession: () => {
        throw new Error("unused");
      },
      warn: () => {},
    };

    const plugin = new GenerativeUiPlugin({
      cacheTtlMs: 2000,
      now: () => now,
    });
    plugin.activate(ctx);
    assert.isDefined(handler);

    const resolve = async (payload: Record<string, unknown>) =>
      expectPresent(handler)(
        new Args({
          op: "call",
          target: "generativeUi",
          action: "resolveDiff",
          args: payload,
        }),
        undefined,
      );

    // Four concurrent DiffRef calls across 2 files share 1 snapshot + 2 file diffs.
    const [aAll, aHunk0, aHunk1, bAll] = await Promise.all([
      resolve({ conversationId: "c1", file: "src/a.ts" }),
      resolve({ conversationId: "c1", file: "src/a.ts", hunkIndex: 0 }),
      resolve({ conversationId: "c1", file: "src/a.ts", hunkIndex: 1 }),
      resolve({ conversationId: "c1", file: "src/b.ts" }),
    ]);
    expect(snapshotCalls).toBe(1);
    expect(diffCalls.get("src/a.ts")).toBe(1);
    expect(diffCalls.get("src/b.ts")).toBe(1);
    expect(aAll).toHaveProperty("hunks.length", 2);
    expect(aHunk0).toMatchObject({ hunks: [{ heading: "hunk0" }] });
    expect(aHunk1).toMatchObject({ hunks: [{ heading: "hunk1" }] });
    expect(bAll).toHaveProperty("hunks.length", 1);

    // Within TTL, sequential reopen hits cache with zero extra git reads.
    now += 1000;
    await resolve({ conversationId: "c1", file: "src/a.ts", hunkIndex: 0 });
    expect(snapshotCalls).toBe(1);
    expect(diffCalls.get("src/a.ts")).toBe(1);

    // Past TTL, fresh workspace state is loaded and returned.
    now += 1500;
    currentSha = "sha-v2";
    lineText = "  return 42;";
    const refreshed = await resolve({
      conversationId: "c1",
      file: "src/a.ts",
      hunkIndex: 0,
    });
    expect(snapshotCalls).toBe(2);
    expect(diffCalls.get("src/a.ts")).toBe(2);
    expect(refreshed).toHaveProperty("headSha", "sha-v2");
    expect(refreshed).toHaveProperty("hunks.0.lines.0.text", "  return 42;");

    // Transient diff failures are never cached.
    failFile = "src/c.ts";
    await expect(
      resolve({ conversationId: "c1", file: "src/c.ts" }),
    ).rejects.toThrow(/transient diff error/u);
    failFile = undefined;
    const recovered = await resolve({ conversationId: "c1", file: "src/c.ts" });
    expect(recovered).toHaveProperty("file", "src/c.ts");
    expect(diffCalls.get("src/c.ts")).toBe(2);

    // Deactivation clears caches so reactivation starts clean.
    plugin.deactivate();
    plugin.activate(ctx);
    await resolve({ conversationId: "c1", file: "src/a.ts", hunkIndex: 0 });
    expect(snapshotCalls).toBe(3);
  });
});
