import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ConversationResults,
  ProjectResults,
  TaskResults,
} from "@yuki/client-contracts";
import { assert, describe, expect, it } from "vitest";
import { PERSONAL, projectScope } from "../src/memory";
import { HostPluginManager } from "../src/plugins";
import {
  MEMORY_LOG_PLUGIN_ID,
  MemoryLogStore,
} from "../src/plugins/memory-log";
import { buildMemoryLogTools } from "../src/plugins/memory-log/tools";
import { registryOf, runtimeOf, World } from "./world";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("HostPluginManager", () => {
  it("enforces declared capabilities and cleans up disposers on disable", async () => {
    const dir = tempDir("yuki-plugin-mgr-");
    try {
      const manager = new HostPluginManager({ dataDir: dir, warn: () => {} });
      let disposed = 0;
      let deactivated = 0;

      manager.register({
        manifest: {
          id: "test.no-mcp",
          name: "No MCP",
          version: "1.0.0",
          description: "Missing mcp capability",
          capabilities: ["storage:own"],
        },
        activate(ctx) {
          ctx.registerSessionTools(() => []);
        },
      });
      await expect(manager.enable("test.no-mcp")).rejects.toThrow(
        /lacks required capability: mcp:tools/u,
      );
      expect(manager.isEnabled("test.no-mcp")).toBe(false);

      manager.register({
        manifest: {
          id: "test.good",
          name: "Good",
          version: "1.0.0",
          description: "Valid plugin",
          capabilities: ["mcp:tools", "prompt:note"],
        },
        activate(ctx) {
          ctx.track(() => {
            disposed += 1;
          });
          ctx.registerSessionTools(() => [
            {
              name: "ping",
              description: "ping",
              inputSchema: { type: "object", properties: {} },
              handler: () => "pong",
            },
          ]);
          ctx.registerPromptNote(() => "hello-note");
        },
        deactivate() {
          deactivated += 1;
        },
      });

      await manager.enable("test.good");
      expect(manager.isEnabled("test.good")).toBe(true);
      expect(
        manager.sessionTools({ agentId: "a1", conversationId: "c1" }),
      ).toHaveLength(1);
      expect(
        await manager.promptNotes(
          { scopes: [PERSONAL], writeScope: PERSONAL, role: "global_leader" },
          "q",
        ),
      ).toEqual(["hello-note"]);

      await manager.disable("test.good");
      expect(manager.isEnabled("test.good")).toBe(false);
      expect(disposed).toBe(1);
      expect(deactivated).toBe(1);
      expect(
        manager.sessionTools({ agentId: "a1", conversationId: "c1" }),
      ).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MemoryLogStore (L2 + L1 + L0 + readOnly SQL)", () => {
  it("redacts secrets, searches English/Chinese via dual FTS5, and maintains L1 pointers & L0 superseding", () => {
    const dir = tempDir("yuki-mem-store-");
    const store = new MemoryLogStore(join(dir, "memory-log.db"));
    try {
      expect(store.selfTest()).toBe(true);

      const now = 1_700_000_000_000;
      store.upsertSession({
        id: "conv:leak",
        scope: "project-alpha",
        projectId: "alpha",
        conversationId: "leak",
        title: "内存泄漏排查",
        startedAt: now,
      });
      store.upsertSession({
        id: "conv:other",
        scope: "project-beta",
        projectId: "beta",
        conversationId: "other",
        title: "Beta secrets",
        startedAt: now,
      });

      const e1 = store.appendEvent({
        sessionId: "conv:leak",
        ts: now + 1,
        role: "user",
        kind: "user_msg",
        content:
          "帮我排查内存泄漏，密钥是 sk-live-secret1234567890abcd 不要泄露",
      });
      const e2 = store.appendEvent({
        sessionId: "conv:leak",
        ts: now + 2,
        role: "tool",
        kind: "tool_call",
        toolName: "run_command",
        content:
          "run_command: cargo test --release --test leak_repro -- --nocapture",
      });
      const e3 = store.appendEvent({
        sessionId: "conv:leak",
        ts: now + 3,
        role: "assistant",
        kind: "assistant_msg",
        content: "已定位原因并修复缓存未释放的问题。",
      });
      store.appendEvent({
        sessionId: "conv:other",
        ts: now + 4,
        role: "user",
        kind: "user_msg",
        content: "Beta exclusive command: pnpm deploy:beta",
      });
      assert.isNotNull(e1);
      assert.isNotNull(e2);
      assert.isNotNull(e3);

      // Secret redaction check
      const rawWindow = store.readWindow(["project-alpha"], "conv:leak", 1, 10);
      assert.isNotNull(rawWindow);
      expect(rawWindow.events[0]?.content).toContain("[REDACTED_KEY]");
      expect(rawWindow.events[0]?.content).not.toContain(
        "sk-live-secret1234567890abcd",
      );
      expect(rawWindow.events[0]?.redacted).toBe(true);

      // English code/command FTS5 search
      const cmdHits = store.search(["project-alpha"], "leak_repro");
      expect(cmdHits).toHaveLength(1);
      expect(cmdHits[0]?.eventId).toBe(e2);
      expect(cmdHits[0]?.toolName).toBe("run_command");

      // Chinese trigram (>=3 chars) and short Chinese (2 chars) search
      const zhHits = store.search(["project-alpha"], "内存泄漏");
      expect(zhHits.some((h) => h.eventId === e1)).toBe(true);
      const shortZhHits = store.search(["project-alpha"], "内存");
      expect(shortZhHits.some((h) => h.eventId === e1)).toBe(true);

      // Cross-project scope isolation
      expect(store.search(["project-alpha"], "deploy:beta")).toHaveLength(0);
      expect(
        store.readWindow(["project-alpha"], "conv:other", 1, 10),
      ).toBeNull();

      // L1 deterministic directory index with seq pointers
      const index = store.rebuildSessionIndex("conv:leak");
      assert.isNotNull(index);
      expect(index.startSeq).toBe(1);
      expect(index.endSeq).toBe(3);
      expect(index.toolsUsed).toEqual(["run_command"]);
      expect(index.source).toBe("auto");

      // Optional LLM refinement preserves seq pointers
      expect(
        store.refineSessionIndex(
          "conv:leak",
          "Fixed memory leak; repro uses cargo test --release --test leak_repro",
          ["leak_repro", "memory_leak"],
        ),
      ).toBe(true);
      const refinedList = store.listSessionIndex(["project-alpha"]);
      expect(refinedList[0]?.source).toBe("llm");
      expect(refinedList[0]?.startSeq).toBe(1);
      expect(refinedList[0]?.endSeq).toBe(3);

      // L0 hot cache: write, supersede, TTL expiry, hit count, invalidation
      const first = store.setHotCache("project-alpha", {
        key: "repro_cmd",
        value: "cargo test leak",
        sourceEventIds: [e2],
        now: 1000,
      });
      const second = store.setHotCache("project-alpha", {
        key: "repro_cmd",
        value: "cargo test --release --test leak_repro",
        sourceEventIds: [e2],
        now: 2000,
      });
      const all = store.listHotCache(["project-alpha"], {
        includeInactive: true,
        now: 2500,
      });
      const prev = all.find((x) => x.id === first.id);
      expect(prev?.status).toBe("superseded");
      expect(prev?.supersededBy).toBe(second.id);

      const expired = store.setHotCache("project-alpha", {
        key: "temp_note",
        value: "expires soon",
        expiresAt: 1500,
        now: 1000,
      });
      const activeOnly = store.listHotCache(["project-alpha"], { now: 2500 });
      expect(activeOnly.map((e) => e.id)).toEqual([second.id]);
      expect(activeOnly.some((e) => e.id === expired.id)).toBe(false);

      const note = store.formatPromptNote(["project-alpha"]);
      expect(note).toContain("repro_cmd");
      expect(note).toContain("conv:leak [seq 1..3]");
      const afterHit = store.listHotCache(["project-alpha"], { now: 2500 });
      expect(afterHit[0]?.hitCount).toBe(1);

      // Cross-scope invalidate must fail; same-scope invalidate succeeds
      expect(store.invalidateHotCache(["project-beta"], second.id)).toBe(false);
      expect(store.invalidateHotCache(["project-alpha"], second.id)).toBe(true);
      expect(store.listHotCache(["project-alpha"], { now: 2500 })).toHaveLength(
        0,
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces strict read-only and scope-filtered SQL views via setAuthorizer", () => {
    const dir = tempDir("yuki-mem-sql-");
    const store = new MemoryLogStore(join(dir, "memory-log.db"));
    try {
      const now = 1_700_000_000_000;
      store.upsertSession({
        id: "conv:a",
        scope: "project-a",
        title: "Project A",
        startedAt: now,
      });
      store.upsertSession({
        id: "conv:b",
        scope: "project-b",
        title: "Project B",
        startedAt: now,
      });
      store.appendEvent({
        sessionId: "conv:a",
        ts: now + 1,
        role: "user",
        kind: "user_msg",
        content: "alpha-value-42",
      });
      store.appendEvent({
        sessionId: "conv:b",
        ts: now + 2,
        role: "user",
        kind: "user_msg",
        content: "beta-secret-99",
      });

      const ok = store.queryReadOnly(
        ["project-a"],
        "SELECT session_id, content FROM v_events ORDER BY seq",
      );
      expect(ok.rows).toEqual([
        { session_id: "conv:a", content: "alpha-value-42" },
      ]);
      expect(ok.truncated).toBe(false);

      // Direct base table access must be denied by SQLite authorizer
      expect(() =>
        store.queryReadOnly(["project-a"], "SELECT * FROM events"),
      ).toThrow(/prohibited|not authorized/u);
      expect(() =>
        store.queryReadOnly(["project-a"], "SELECT * FROM main.events"),
      ).toThrow(/prohibited|not authorized/u);
      expect(() =>
        store.queryReadOnly(["project-a"], "SELECT * FROM sessions"),
      ).toThrow(/prohibited|not authorized/u);
      // Writes, pragmas, attaches, and multi-statements must be denied
      expect(() =>
        store.queryReadOnly(["project-a"], "DELETE FROM v_events"),
      ).toThrow();
      expect(() =>
        store.queryReadOnly(["project-a"], "PRAGMA table_info(events)"),
      ).toThrow();
      expect(() =>
        store.queryReadOnly(
          ["project-a"],
          "SELECT 1 FROM v_events; SELECT 2 FROM v_events",
        ),
      ).toThrow(/single SELECT/u);

      // Verify MCP tool wrapper enforces the same scope isolation
      const tools = buildMemoryLogTools({
        store: () => store,
        sync: () => {},
        scope: {
          scopes: ["project-a"],
          writeScope: "project-a",
          role: "task_worker",
        },
      });
      const queryTool = tools.find((t) => t.name === "memory_query");
      assert.isDefined(queryTool);
      const blocked = queryTool.handler(
        { sql: "SELECT * FROM events" },
        { signal: new AbortController().signal },
      );
      expect(typeof blocked).toBe("object");
      expect((blocked as { isError?: boolean }).isError).toBe(true);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Yuki Host SQLite Memory Log Plugin integration", () => {
  it("enables sqlite without model or key, syncs chats & tasks, enforces scopes, and mounts MCP tools", async () => {
    const prompts: string[] = [];
    const runtime = runtimeOf("claude", (turn) => {
      prompts.push(turn.input);
      turn.say("acknowledged");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const { agent, conversation: home } = await world.freeChat(
        "Ada",
        "claude",
      );
      await world.call("conversations", "setGlobalLeader", {
        conversationId: home.id,
      });

      expect(world.ops()).toContain("conversations.searchMemory");
      expect(world.ops()).toContain("conversations.listMemoryCache");
      expect(world.ops()).toContain("conversations.setMemoryCache");
      expect(world.ops()).toContain("conversations.invalidateMemoryCache");

      // Test & enable sqlite without configuring any model or API key
      expect(
        await world.call("conversations", "testMemory", { provider: "sqlite" }),
      ).toEqual({ ok: true });
      const { memory } = await world.call<ConversationResults["setMemory"]>(
        "conversations",
        "setMemory",
        { provider: "sqlite", enabled: true },
      );
      expect(memory.enabled).toBe(true);
      expect(memory.provider).toBe("sqlite");
      expect(world.host.product.plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)).toBe(
        true,
      );

      // Create two projects and run chats in each
      const { project: projA } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: world.dataDir },
      );
      const dirB = tempDir("yuki-proj-b-");
      const { project: projB } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: dirB },
      );

      try {
        const chatA = (await world.workerChat(projA.id, agent.id)).id;
        const chatB = (await world.workerChat(projB.id, agent.id)).id;

        const sendAndWait = async (conversationId: string, text: string) => {
          const sent = await world.send({ conversationId, text });
          const [reply] = sent.replies;
          assert.isDefined(reply);
          await world.settled(conversationId, reply.id, "done");
        };

        await sendAndWait(home.id, "我偏好用中文简短回复");
        await sendAndWait(
          chatA,
          "复现内存泄漏的命令是 cargo test --release --test alpha_repro",
        );
        await sendAndWait(chatB, "项目B专用部署命令 deploy-beta-only-999");

        // Project A search finds alpha_repro, never sees Project B or personal chat
        const searchA = await world.call<ConversationResults["searchMemory"]>(
          "conversations",
          "searchMemory",
          { conversationId: chatA, query: "alpha_repro" },
        );
        expect(searchA.hits.length).toBeGreaterThan(0);
        expect(searchA.hits[0]?.scope).toBe(projectScope(projA.id));

        const leakCheckB = await world.call<
          ConversationResults["searchMemory"]
        >("conversations", "searchMemory", {
          conversationId: chatA,
          query: "deploy-beta-only-999",
        });
        expect(leakCheckB.hits).toHaveLength(0);

        const leakCheckPersonal = await world.call<
          ConversationResults["searchMemory"]
        >("conversations", "searchMemory", {
          conversationId: chatA,
          query: "偏好用中文",
        });
        expect(leakCheckPersonal.hits).toHaveLength(0);

        // Global Leader search can search personal + active projects
        const leaderSearch = await world.call<
          ConversationResults["searchMemory"]
        >("conversations", "searchMemory", {
          conversationId: home.id,
          query: "alpha_repro",
        });
        expect(leaderSearch.hits.length).toBeGreaterThan(0);

        // Set L0 hot cache on Project A and verify it is injected into Project A's next prompt
        const { entry } = await world.call<
          ConversationResults["setMemoryCache"]
        >("conversations", "setMemoryCache", {
          conversationId: chatA,
          key: "merge_strategy",
          value: "Always squash merge PRs in Project A",
          sourceEventIds: [searchA.hits[0]?.eventId ?? 1],
        });
        const cached = await world.call<ConversationResults["listMemoryCache"]>(
          "conversations",
          "listMemoryCache",
          { conversationId: chatA },
        );
        expect(cached.entries.some((e) => e.id === entry.id)).toBe(true);

        // Starting a fresh turn on a new session in Project A injects L0 hot cache zero-hop
        await world.call("conversations", "resetContext", {
          conversationId: chatA,
          scope: "project",
        });
        await sendAndWait(chatA, "如何合并 PR？");
        expect(
          prompts.some((p) =>
            p.includes("Always squash merge PRs in Project A"),
          ),
        ).toBe(true);

        // Create a task in Project A and verify task activity syncs into Project A's L2 log
        const created = await world.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: projA.id,
            tasks: [
              {
                title: "Check memory scope",
                description: "Unique marker task-worker-alpha-scope-777",
                assignee: agent.id,
                status: "backlog",
              },
            ],
          },
        );
        const task = created.tasks[0];
        assert.isDefined(task);
        const taskHitsA = await world.call<ConversationResults["searchMemory"]>(
          "conversations",
          "searchMemory",
          { conversationId: chatA, query: "task-worker-alpha-scope-777" },
        );
        expect(
          taskHitsA.hits.some((h) => h.sessionId === `task:${task.id}`),
        ).toBe(true);
        const taskHitsB = await world.call<ConversationResults["searchMemory"]>(
          "conversations",
          "searchMemory",
          { conversationId: chatB, query: "task-worker-alpha-scope-777" },
        );
        expect(taskHitsB.hits).toHaveLength(0);

        // Verify per-session MCP server mounts cleanly for Project A and Global Leader
        const chatServer =
          await world.host.product.tasks.serveConversationTools(
            agent.id,
            chatA,
          );
        assert.isDefined(chatServer);
        await chatServer.close();
        const leaderServer =
          await world.host.product.tasks.serveConversationTools(
            agent.id,
            home.id,
          );
        assert.isDefined(leaderServer);
        await leaderServer.close();

        // Invalidate cache and verify removal
        const inv = await world.call<
          ConversationResults["invalidateMemoryCache"]
        >("conversations", "invalidateMemoryCache", {
          conversationId: chatA,
          id: entry.id,
        });
        expect(inv.invalidated).toBe(true);

        // Read memory panel shows L1 session directory
        const inspected = await world.call<ConversationResults["readMemory"]>(
          "conversations",
          "readMemory",
          { conversationId: chatA, page: 1 },
        );
        expect(inspected.provider).toBe("sqlite");
        expect(inspected.text).toContain("L1 Session Directory");

        // Archiving chatB hides its records from Leader search
        await world.call("conversations", "update", {
          conversationId: chatB,
          archived: true,
        });
        const archivedSearch = await world.call<
          ConversationResults["searchMemory"]
        >("conversations", "searchMemory", {
          conversationId: home.id,
          query: "deploy-beta-only-999",
        });
        expect(archivedSearch.hits).toHaveLength(0);

        // Disabling memory deactivates the plugin cleanly
        await world.call("conversations", "setMemory", { enabled: false });
        expect(world.host.product.plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)).toBe(
          false,
        );
      } finally {
        rmSync(dirB, { recursive: true, force: true });
      }
    } finally {
      await world.stop();
    }
  });
});
