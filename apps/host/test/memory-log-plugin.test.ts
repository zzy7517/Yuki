import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ConversationResults,
  ProjectResults,
  TaskResults,
} from "@yuki/client-contracts";
import { assert, describe, expect, it, vi } from "vitest";
import { PERSONAL, projectScope } from "../src/memory";
import { HostPluginManager } from "../src/plugins";
import {
  MEMORY_LOG_PLUGIN_ID,
  MemoryLogPlugin,
  MemoryLogStore,
} from "../src/plugins/memory-log";
import { redactEventText } from "../src/plugins/memory-log/redact";
import { buildMemoryLogTools } from "../src/plugins/memory-log/tools";
import { registryOf, runtimeOf, until, World } from "./world";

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

  it("serializes concurrent enable/disable per plugin and isolates provider failures", async () => {
    const dir = tempDir("yuki-plugin-lock-");
    try {
      const warnings: string[] = [];
      const manager = new HostPluginManager({
        dataDir: dir,
        warn: (line) => warnings.push(line),
      });
      let activateCount = 0;
      let deactivateCount = 0;
      const gate = Promise.withResolvers<void>();

      manager.register({
        manifest: {
          id: "test.slow",
          name: "Slow",
          version: "1.0.0",
          description: "Slow async lifecycle plugin",
          capabilities: ["mcp:tools"],
        },
        async activate() {
          activateCount += 1;
          await gate.promise;
        },
        deactivate() {
          deactivateCount += 1;
        },
      });

      const firstEnable = manager.enable("test.slow");
      const secondEnable = manager.enable("test.slow");
      const disableAfter = manager.disable("test.slow");
      gate.resolve();
      await Promise.all([firstEnable, secondEnable, disableAfter]);

      expect(activateCount).toBe(1);
      expect(deactivateCount).toBe(1);
      expect(manager.isEnabled("test.slow")).toBe(false);

      manager.register({
        manifest: {
          id: "test.bad",
          name: "Bad",
          version: "1.0.0",
          description: "Throws in providers",
          capabilities: ["mcp:tools", "prompt:note"],
        },
        activate(ctx) {
          ctx.registerSessionTools(() => {
            throw new Error("boom-tools");
          });
          ctx.registerPromptNote(() => {
            throw new Error("boom-note");
          });
        },
      });
      manager.register({
        manifest: {
          id: "test.ok",
          name: "Ok",
          version: "1.0.0",
          description: "Healthy plugin",
          capabilities: ["mcp:tools", "prompt:note"],
        },
        activate(ctx) {
          ctx.registerSessionTools(() => [
            {
              name: "healthy_tool",
              description: "ok",
              inputSchema: { type: "object", properties: {} },
              handler: () => "ok",
            },
          ]);
          ctx.registerPromptNote(() => "healthy-note");
        },
      });

      await manager.enable("test.bad");
      await manager.enable("test.ok");

      const tools = manager.sessionTools({
        agentId: "a1",
        conversationId: "c1",
      });
      expect(tools.map((t) => t.name)).toEqual(["healthy_tool"]);
      const notes = await manager.promptNotes(
        { scopes: [PERSONAL], writeScope: PERSONAL, role: "global_leader" },
        "q",
      );
      expect(notes).toEqual(["healthy-note"]);
      expect(warnings.some((w) => w.includes("boom-tools"))).toBe(true);
      expect(warnings.some((w) => w.includes("boom-note"))).toBe(true);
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
      // Recursive CTEs and printf() must be denied by SQLite authorizer
      expect(() =>
        store.queryReadOnly(
          ["project-a"],
          "WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM cnt WHERE x < 10) SELECT x FROM cnt",
        ),
      ).toThrow(/prohibited|not authorized/u);
      expect(() =>
        store.queryReadOnly(
          ["project-a"],
          "SELECT printf('%s', content) FROM v_events",
        ),
      ).toThrow(/prohibited|not authorized/u);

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

  it("redacts JSON quoted secrets, unclosed PEMs, URL credentials, AWS/Slack tokens, and counts post-redaction truncation", () => {
    const jsonPayload = JSON.stringify({
      api_key: "super-secret-json-key",
      db_password: "pass with spaces",
      safe_count: 42,
    });
    const jsonRes = redactEventText(jsonPayload);
    expect(jsonRes.redacted).toBe(true);
    expect(jsonRes.text).not.toContain("super-secret-json-key");
    expect(jsonRes.text).not.toContain("pass with spaces");
    expect(JSON.parse(jsonRes.text)).toEqual({
      api_key: "[REDACTED]",
      db_password: "[REDACTED]",
      safe_count: 42,
    });

    const unclosedPem = redactEventText(
      "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretdata",
    );
    expect(unclosedPem.redacted).toBe(true);
    expect(unclosedPem.text).toBe("before\n[REDACTED_PRIVATE_KEY]");
    expect(unclosedPem.text).not.toContain("MIIEpAIBAAKCAQEAsecretdata");

    const urlCreds = redactEventText(
      "connect postgres://admin:s3cr3tPass@db.internal:5432/app and redis://:onlypass@127.0.0.1:6379",
    );
    expect(urlCreds.redacted).toBe(true);
    expect(urlCreds.text).toContain(
      "postgres://admin:[REDACTED]@db.internal:5432/app",
    );
    expect(urlCreds.text).toContain("redis://:[REDACTED]@127.0.0.1:6379");
    expect(urlCreds.text).not.toContain("s3cr3tPass");
    expect(urlCreds.text).not.toContain("onlypass");

    const fakeAwsKey = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
    const fakeSlackToken = [
      "xoxb",
      "1234567890",
      "123456789012",
      "AbCdEfGhIjKlMnOpQrStUvWx",
    ].join("-");
    const cloudTokens = redactEventText(
      `aws ${fakeAwsKey} slack ${fakeSlackToken}`,
    );
    expect(cloudTokens.redacted).toBe(true);
    expect(cloudTokens.text).toContain("[REDACTED_AWS_KEY]");
    expect(cloudTokens.text).toContain("[REDACTED_SLACK_TOKEN]");
    expect(cloudTokens.text).not.toContain(fakeAwsKey);
    expect(cloudTokens.text).not.toContain("123456789012");

    // Truncation count must reflect normalized/redacted text length, not raw CRLF length
    const withCrlf = "a\r\n".repeat(8_500); // raw.length = 25500, normalized text.length = 17000
    const clipped = redactEventText(withCrlf);
    expect(clipped.redacted).toBe(true);
    expect(clipped.text).toContain("[truncated 1000 chars]");
    expect(clipped.text).not.toContain("[truncated 9500 chars]");
  });

  it("restricts cache invalidation to writeScope, validates and upserts topic pointers, escapes LIKE wildcards, and rolls back appendEvent atomically", () => {
    const dir = tempDir("yuki-mem-scope-");
    const dbPath = join(dir, "memory-log.db");
    const store = new MemoryLogStore(dbPath);
    try {
      const now = 1_700_000_000_000;
      store.upsertSession({
        id: "conv:p1",
        scope: "project-1",
        title: "100% done foo_bar",
        startedAt: now,
      });
      store.upsertSession({
        id: "conv:p2",
        scope: "project-1",
        title: "1000 done fooXbar",
        startedAt: now + 1,
      });
      store.upsertSession({
        id: "conv:other",
        scope: "project-2",
        title: "Other project",
        startedAt: now + 2,
      });
      store.appendEvent({
        sessionId: "conv:p1",
        ts: now + 10,
        role: "user",
        kind: "user_msg",
        content: "hello p1",
      });
      store.appendEvent({
        sessionId: "conv:p2",
        ts: now + 11,
        role: "user",
        kind: "user_msg",
        content: "hello p2",
      });

      // listSessions escapes LIKE % and _ wildcards
      expect(
        store.listSessions(["project-1"], { query: "100%" }).map((s) => s.id),
      ).toEqual(["conv:p1"]);
      expect(
        store
          .listSessions(["project-1"], { query: "foo_bar" })
          .map((s) => s.id),
      ).toEqual(["conv:p1"]);

      // memory_cache_invalidate must only invalidate entries in scope.writeScope
      const personalCache = store.setHotCache(PERSONAL, {
        key: "global_pref",
        value: "concise",
      });
      const projCache = store.setHotCache("project-1", {
        key: "proj_pref",
        value: "squash",
      });
      const tools = buildMemoryLogTools({
        store: () => store,
        sync: () => {},
        scope: {
          scopes: [PERSONAL, "project-1"],
          writeScope: "project-1",
          role: "project_chat",
        },
      });
      const invTool = tools.find((t) => t.name === "memory_cache_invalidate");
      assert.isDefined(invTool);
      const crossResult = JSON.parse(
        String(
          invTool.handler(
            { id: personalCache.id },
            { signal: new AbortController().signal },
          ),
        ),
      ) as { invalidated: boolean };
      expect(crossResult.invalidated).toBe(false);
      expect(store.listHotCache([PERSONAL])).toHaveLength(1);

      const ownResult = JSON.parse(
        String(
          invTool.handler(
            { id: projCache.id },
            { signal: new AbortController().signal },
          ),
        ),
      ) as { invalidated: boolean };
      expect(ownResult.invalidated).toBe(true);

      // upsertTopicPointer validates session ownership, endSeq >= startSeq, and true upsert
      expect(() =>
        store.upsertTopicPointer(
          "project-1",
          {
            topic: "cross",
            hint: "should fail",
            sessionId: "conv:other",
            startSeq: 1,
            endSeq: 2,
          },
          ["project-1"],
        ),
      ).toThrow(/outside authorized scope/u);
      expect(() =>
        store.upsertTopicPointer(
          "project-1",
          {
            topic: "bad_range",
            hint: "should fail",
            sessionId: "conv:p1",
            startSeq: 5,
            endSeq: 2,
          },
          ["project-1"],
        ),
      ).toThrow(/Invalid seq range/u);

      const tp1 = store.upsertTopicPointer(
        "project-1",
        {
          topic: "build_cmd",
          hint: "initial hint",
          sessionId: "conv:p1",
          startSeq: 1,
          endSeq: 3,
        },
        ["project-1"],
      );
      const tp2 = store.upsertTopicPointer(
        "project-1",
        {
          topic: "build_cmd",
          hint: "updated hint",
          sessionId: "conv:p1",
          startSeq: 2,
          endSeq: 6,
        },
        ["project-1"],
      );
      expect(tp2.id).toBe(tp1.id);
      expect(tp2.hint).toBe("updated hint");
      expect(tp2.startSeq).toBe(2);
      expect(tp2.endSeq).toBe(6);
      expect(store.listTopicPointers(["project-1"])).toHaveLength(1);

      // appendEvent rolls back atomically on partial failure
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb.exec(
          "CREATE TRIGGER fail_session_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'session update blocked'); END",
        );
        expect(() =>
          store.appendEvent({
            sessionId: "conv:p1",
            ts: now + 99,
            role: "user",
            kind: "user_msg",
            content: "orphan-check-marker-999",
          }),
        ).toThrow(/session update blocked/u);
        rawDb.exec("DROP TRIGGER fail_session_update");
        const count = rawDb
          .prepare(
            "SELECT COUNT(*) AS c FROM events WHERE content LIKE '%orphan-check-marker-999%'",
          )
          .get() as { c: number };
        const ftsCount = rawDb
          .prepare(
            "SELECT COUNT(*) AS c FROM events_fts_u61 WHERE events_fts_u61 MATCH '\"orphan\"'",
          )
          .get() as { c: number };
        expect(count.c).toBe(0);
        expect(ftsCount.c).toBe(0);
      } finally {
        rawDb.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("syncs incrementally with rowid cursors, merges message & tool timestamps, handles delayed messages, fails closed on malformed data, and marks revoked/hard-deleted sessions", () => {
    const dir = tempDir("yuki-mem-sync-");
    const hostPath = join(dir, "host.db");
    const memPath = join(dir, "memory-log.db");
    const hostDb = new DatabaseSync(hostPath);
    const store = new MemoryLogStore(memPath);
    try {
      hostDb.exec(`
        CREATE TABLE project (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0,
          deleted_at INTEGER
        );
        CREATE TABLE conversation (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          task_id TEXT,
          workspace_task_id TEXT,
          name TEXT NOT NULL DEFAULT '',
          main INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          deleted_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          author TEXT NOT NULL,
          text TEXT NOT NULL,
          data TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'done',
          created_at INTEGER NOT NULL
        );
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          purpose TEXT NOT NULL,
          conversation_id TEXT,
          task_id TEXT
        );
        CREATE TABLE session_entry (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          entry_id TEXT NOT NULL,
          message TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE task (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          archived_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE task_activity (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          actor TEXT NOT NULL,
          body TEXT,
          created_at INTEGER NOT NULL
        );
      `);

      hostDb
        .prepare("INSERT INTO project (id, kind, archived) VALUES (?, ?, 0)")
        .run("p1", "project");
      hostDb
        .prepare(
          "INSERT INTO conversation (id, project_id, name, main, created_at, updated_at) VALUES (?, ?, ?, 0, 100, 500)",
        )
        .run("c1", "p1", "Chat 1");
      hostDb
        .prepare(
          "INSERT INTO session (id, purpose, conversation_id) VALUES (?, 'chat', ?)",
        )
        .run("rt1", "c1");

      // Insert user message (ts=1000), delayed inflight assistant message (ts=4000, working),
      // finalized message (ts=4500), malformed data message, and tool_call/tool_result (ts=2000, 3000)
      hostDb
        .prepare(
          "INSERT INTO message (id, conversation_id, seq, kind, author, text, data, status, created_at) VALUES (?, ?, ?, 'message', ?, ?, ?, ?, ?)",
        )
        .run("m1", "c1", 1, "user", "first user question", "{}", "done", 1000);
      hostDb
        .prepare(
          "INSERT INTO message (id, conversation_id, seq, kind, author, text, data, status, created_at) VALUES (?, ?, ?, 'message', ?, ?, ?, ?, ?)",
        )
        .run("m2_delayed", "c1", 2, "agent", "", "{}", "working", 4000);
      hostDb
        .prepare(
          "INSERT INTO message (id, conversation_id, seq, kind, author, text, data, status, created_at) VALUES (?, ?, ?, 'message', ?, ?, ?, ?, ?)",
        )
        .run(
          "m3_bad",
          "c1",
          3,
          "user",
          "corrupted-meta-secret",
          '{"channel":true',
          "done",
          4200,
        );
      hostDb
        .prepare(
          "INSERT INTO message (id, conversation_id, seq, kind, author, text, data, status, created_at) VALUES (?, ?, ?, 'message', ?, ?, ?, ?, ?)",
        )
        .run("m4", "c1", 4, "agent", "final answer", "{}", "done", 5000);

      hostDb
        .prepare(
          "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          "rt1",
          1,
          "e1",
          JSON.stringify({
            role: "assistant",
            content: [
              { type: "toolCall", name: "run_cmd", arguments: { cmd: "ls" } },
            ],
          }),
          2000,
        );
      hostDb
        .prepare(
          "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(
          "rt1",
          2,
          "e2",
          JSON.stringify({
            role: "toolResult",
            toolName: "run_cmd",
            content: [{ type: "text", text: "file.txt" }],
          }),
          3000,
        );

      hostDb
        .prepare(
          "INSERT INTO task (id, project_id, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, 100, 200)",
        )
        .run("t1", "p1", "Task 1", "task desc");
      hostDb
        .prepare(
          "INSERT INTO task_activity (id, task_id, kind, actor, body, created_at) VALUES (?, ?, 'comment', 'user', ?, 300)",
        )
        .run("act1", "t1", "initial task comment");

      let allowConv = true;
      const resolvers = {
        conversationScope: () => (allowConv ? "project-p1" : undefined),
        taskScope: () => "project-p1",
      };

      const first = store.syncFromHost(hostDb, resolvers);
      expect(first.syncedEvents).toBe(6); // m1, tool_call, tool_result, m4, task desc, act1

      // Verify message & session_entry are merge-sorted by timestamp within conv:c1
      const win = store.readWindow(["project-p1"], "conv:c1", 1, 10);
      assert.isNotNull(win);
      expect(win.events.map((e) => [e.seq, e.kind, e.ts])).toEqual([
        [1, "user_msg", 1000],
        [2, "tool_call", 2000],
        [3, "tool_result", 3000],
        [4, "assistant_msg", 5000],
      ]);
      // Malformed m.data must fail closed (skipped)
      expect(
        store.search(["project-p1"], "corrupted-meta-secret"),
      ).toHaveLength(0);

      // Verify second sync with no new rows does NOT re-parse old session_entry rows
      const parseSpy = vi.spyOn(JSON, "parse");
      try {
        const second = store.syncFromHost(hostDb, resolvers);
        expect(second.syncedEvents).toBe(0);
        // Only the meta pending_rowids JSON array is parsed (never old session_entry payloads)
        const parsedSessionEntries = parseSpy.mock.calls.filter(
          (call) => typeof call[0] === "string" && call[0].includes("toolCall"),
        );
        expect(parsedSessionEntries).toHaveLength(0);
      } finally {
        parseSpy.mockRestore();
      }

      // Now finalize the delayed inflight message (rowid < latest cursor) and ensure it is not missed
      hostDb
        .prepare("UPDATE message SET status = 'done', text = ? WHERE id = ?")
        .run("delayed-finalized-reply", "m2_delayed");
      const third = store.syncFromHost(hostDb, resolvers);
      expect(third.syncedEvents).toBe(1);
      expect(
        store.search(["project-p1"], "delayed-finalized-reply"),
      ).toHaveLength(1);

      // Revoking scope on an unarchived/undeleted conversation marks deleted = 1
      allowConv = false;
      store.syncFromHost(hostDb, resolvers);
      expect(store.readWindow(["project-p1"], "conv:c1", 1, 10)).toBeNull();
      expect(store.search(["project-p1"], "first user question")).toHaveLength(
        0,
      );

      // Restoring scope makes it visible again, then hard-deleting conv & task marks deleted = 1
      allowConv = true;
      store.syncFromHost(hostDb, resolvers);
      expect(store.readWindow(["project-p1"], "conv:c1", 1, 10)).not.toBeNull();
      expect(store.readWindow(["project-p1"], "task:t1", 1, 10)).not.toBeNull();

      hostDb.prepare("DELETE FROM conversation WHERE id = ?").run("c1");
      hostDb.prepare("DELETE FROM task WHERE id = ?").run("t1");
      store.syncFromHost(hostDb, resolvers);
      expect(store.readWindow(["project-p1"], "conv:c1", 1, 10)).toBeNull();
      expect(store.readWindow(["project-p1"], "task:t1", 1, 10)).toBeNull();
    } finally {
      store.close();
      hostDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks tool calls after deactivate without reopening the store and aborts refineSession across deactivate", async () => {
    const dir = tempDir("yuki-mem-deact-");
    const hostPath = join(dir, "host.db");
    const hostDb = new DatabaseSync(hostPath);
    const refineGate = Promise.withResolvers<string | null>();
    try {
      hostDb.exec(`
        CREATE TABLE project (id TEXT PRIMARY KEY, kind TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER);
        CREATE TABLE conversation (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT, workspace_task_id TEXT, name TEXT NOT NULL DEFAULT '', main INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE message (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'done', created_at INTEGER NOT NULL);
        CREATE TABLE session (id TEXT PRIMARY KEY, purpose TEXT NOT NULL, conversation_id TEXT, task_id TEXT);
        CREATE TABLE session_entry (session_id TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE task (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', archived_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE task_activity (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, body TEXT, created_at INTEGER NOT NULL);
      `);
      hostDb
        .prepare(
          "INSERT INTO project (id, kind, archived) VALUES ('p1', 'project', 0)",
        )
        .run();
      hostDb
        .prepare(
          "INSERT INTO conversation VALUES ('c1', 'p1', NULL, NULL, 'Chat', 0, 0, NULL, 100, 200)",
        )
        .run();
      hostDb
        .prepare(
          "INSERT INTO message VALUES ('m1', 'c1', 1, 'message', 'user', 'hello refine', '{}', 'done', 150)",
        )
        .run();

      const manager = new HostPluginManager({ dataDir: dir, warn: () => {} });
      const plugin = new MemoryLogPlugin({
        dataDir: dir,
        hostDb,
        warn: () => {},
        resolvers: {
          conversationScope: () => "project-p1",
          taskScope: () => "project-p1",
        },
        refine: () => refineGate.promise,
      });
      manager.register(plugin);
      await manager.enable(MEMORY_LOG_PLUGIN_ID);

      const tools = manager.sessionTools({
        agentId: "a1",
        conversationId: "c1",
        memoryScope: {
          scopes: ["project-p1"],
          writeScope: "project-p1",
          role: "project_chat",
        },
      });
      const overviewTool = tools.find((t) => t.name === "memory_overview");
      assert.isDefined(overviewTool);

      // Start refineSession, deactivate before await resolves, then resolve
      const refining = plugin.refineSession("conv:c1");
      await manager.disable(MEMORY_LOG_PLUGIN_ID);
      refineGate.resolve("LLM summary after deactivate");
      expect(await refining).toBe(false);

      // Remove db file on disk; invoking a stale mounted tool must reject without recreating the file
      const dbPath = join(dir, "memory-log.db");
      rmSync(dbPath, { force: true });
      const res = overviewTool.handler(
        {},
        { signal: new AbortController().signal },
      );
      expect(typeof res).toBe("object");
      expect((res as { isError?: boolean }).isError).toBe(true);
      expect(existsSync(dbPath)).toBe(false);
    } finally {
      hostDb.close();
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

  it("resolves SessionMemoryScope dynamically on each tool call for shared sessions and Global Leader", async () => {
    const runtime = runtimeOf("claude", (turn) => {
      turn.say("ok");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    const dirA = tempDir("yuki-dyn-a-");
    const dirB = tempDir("yuki-dyn-b-");
    try {
      const { agent, conversation: home } = await world.freeChat(
        "Ada",
        "claude",
      );
      await world.call("conversations", "setGlobalLeader", {
        conversationId: home.id,
      });
      await world.call("conversations", "setMemory", {
        provider: "sqlite",
        enabled: true,
      });

      const { project: projA } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: dirA },
      );
      const mainA = (await world.workerChat(projA.id, agent.id)).id;
      world.host.store.run(
        "UPDATE conversation SET main = 1 WHERE id = ?",
        mainA,
      );
      const createdTask = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: projA.id,
          tasks: [
            {
              title: "Dynamic scope task",
              description: "Task in project A",
              assignee: agent.id,
              status: "backlog",
            },
          ],
        },
      );
      const taskA = createdTask.tasks[0];
      assert.isDefined(taskA);
      const taskChatA = world.host.product.tasks.board.detail(
        taskA.id,
      )?.executionConversationId;
      assert.isDefined(taskChatA);
      expect(taskChatA).not.toBe(mainA);

      const sendAndWait = async (conversationId: string, text: string) => {
        const sent = await world.send({ conversationId, text });
        const [reply] = sent.replies;
        assert.isDefined(reply);
        await world.settled(conversationId, reply.id, "done");
      };
      await sendAndWait(home.id, "personal-secret-marker-alpha");
      await sendAndWait(mainA, "project-a-marker-beta");

      // Shared session switching from mainA (has PERSONAL) -> workerA (no PERSONAL) -> archived
      const callMcp = async (
        server: { url: string; headers?: Record<string, string> },
        name: string,
        args: Record<string, unknown>,
      ): Promise<{ text: string; isError: boolean }> => {
        const res = await fetch(server.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(server.headers ?? {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          result: {
            content: { type: string; text?: string }[];
            isError?: boolean;
          };
        };
        return {
          text: body.result.content.map((p) => p.text ?? "").join("\n"),
          isError: body.result.isError === true,
        };
      };

      let currentChat: string | null = mainA;
      const sharedServer =
        await world.host.product.tasks.serveConversationTools(agent.id, null, {
          projectId: projA.id,
          chat: () => currentChat,
          request: () => null,
        });
      assert.isDefined(sharedServer);
      try {
        const fromMainRes = await callMcp(
          sharedServer.server,
          "memory_search",
          {
            query: "personal-secret-marker-alpha",
          },
        );
        expect(fromMainRes.isError).toBe(false);
        const fromMain = JSON.parse(fromMainRes.text) as { hits: unknown[] };
        expect(fromMain.hits.length).toBeGreaterThan(0);

        currentChat = taskChatA;
        const fromTaskRes = await callMcp(
          sharedServer.server,
          "memory_search",
          {
            query: "personal-secret-marker-alpha",
          },
        );
        expect(fromTaskRes.isError).toBe(false);
        const fromTask = JSON.parse(fromTaskRes.text) as {
          hits: unknown[];
        };
        expect(fromTask.hits).toHaveLength(0);

        const fromTaskProjRes = await callMcp(
          sharedServer.server,
          "memory_search",
          {
            query: "project-a-marker-beta",
          },
        );
        expect(fromTaskProjRes.isError).toBe(false);
        const fromTaskProj = JSON.parse(fromTaskProjRes.text) as {
          hits: unknown[];
        };
        expect(fromTaskProj.hits.length).toBeGreaterThan(0);

        currentChat = mainA;
        await world.call("conversations", "update", {
          conversationId: mainA,
          archived: true,
        });
        const fromArchived = await callMcp(
          sharedServer.server,
          "memory_search",
          {
            query: "project-a-marker-beta",
          },
        );
        expect(fromArchived.isError).toBe(true);
      } finally {
        await sharedServer.close();
      }

      // Global Leader tools dynamically pick up newly created projects and drop archived/revoked ones
      const leaderServer =
        await world.host.product.tasks.serveConversationTools(
          agent.id,
          home.id,
        );
      assert.isDefined(leaderServer);
      try {
        const { project: projB } = await world.call<ProjectResults["create"]>(
          "projects",
          "create",
          { path: dirB },
        );
        const chatB = (await world.workerChat(projB.id, agent.id)).id;
        await sendAndWait(chatB, "dynamic-new-project-b-marker");

        const seesNewRes = await callMcp(leaderServer.server, "memory_search", {
          query: "dynamic-new-project-b-marker",
        });
        expect(seesNewRes.isError).toBe(false);
        const seesNewProj = JSON.parse(seesNewRes.text) as { hits: unknown[] };
        expect(seesNewProj.hits.length).toBeGreaterThan(0);

        await world.call("projects", "update", {
          projectId: projB.id,
          archived: true,
        });
        const afterArchiveRes = await callMcp(
          leaderServer.server,
          "memory_search",
          {
            query: "dynamic-new-project-b-marker",
          },
        );
        expect(afterArchiveRes.isError).toBe(false);
        const afterArchiveProj = JSON.parse(afterArchiveRes.text) as {
          hits: unknown[];
        };
        expect(afterArchiveProj.hits).toHaveLength(0);

        // Revoking Global Leader from home immediately denies stale mounted leader tools
        const { conversation: otherHome } = await world.freeChat(
          "Bob",
          "claude",
        );
        await world.call("conversations", "setGlobalLeader", {
          conversationId: otherHome.id,
        });
        const afterRevoke = await callMcp(
          leaderServer.server,
          "memory_search",
          {
            query: "personal-secret-marker-alpha",
          },
        );
        expect(afterRevoke.isError).toBe(true);
      } finally {
        await leaderServer.close();
      }
    } finally {
      await world.stop();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("bridges get_task progressive disclosure to L2 memory_read within authorized scope and omits the pointer when memory is off or cross-project for a Worker", async () => {
    const dirA = tempDir("yuki-mem-bridge-a-");
    const dirB = tempDir("yuki-mem-bridge-b-");
    let turnCount = 0;
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf(
          "claude",
          async (turn) => {
            turnCount += 1;
            const mcp = turn.options.mcpServers?.[0];
            if (turnCount === 1 && mcp && "url" in mcp) {
              await fetch(mcp.url, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  ...(mcp.headers ?? {}),
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name: "finish_task",
                    arguments: { summary: "Round 1 initial report." },
                  },
                }),
              });
              turn.say("Submitted initial report.");
              return;
            }
            turn.say("Round 2 ordinary reply: opened PR #121.");
          },
          "Claude Code",
        ),
      ),
      isRepository: async () => false,
    });
    const callMcp = async (
      server: { url: string; headers?: Record<string, string> },
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ text: string; isError: boolean }> => {
      const res = await fetch(server.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(server.headers ?? {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        result: {
          content: { type: string; text?: string }[];
          isError?: boolean;
        };
      };
      return {
        text: body.result.content.map((c) => c.text ?? "").join("\n"),
        isError: body.result.isError === true,
      };
    };
    try {
      const { agent, conversation: home } = await world.freeChat(
        "Leader",
        "claude",
      );
      await world.call("conversations", "setGlobalLeader", {
        conversationId: home.id,
      });
      const { project: projA } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: dirA },
      );
      const { project: projB } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: dirB },
      );

      // Create task in projA: R1 finish_task + R2 ordinary follow-up reply (omitted from task_activity)
      const taskA = (
        await world.call<TaskResults["create"]>("tasks", "create", {
          conversationId: home.id,
          projectId: projA.id,
          tasks: [
            {
              title: "Investigate prod switch",
              description: "Check switch value.",
              assignee: agent.id,
            },
          ],
        })
      ).tasks[0]!;
      await until(
        () =>
          world.host.product.tasks.board.detail(taskA.id)?.runs[0]?.status ===
          "completed",
        "taskA round 1 completed",
      );
      await world.sendTask(taskA.id, { text: "Open PR #121." });
      await until(
        () =>
          world.host.product.tasks.board.detail(taskA.id)?.runs[1]?.status ===
          "completed",
        "taskA round 2 completed",
      );

      // Create a second task in projB to verify Worker cross-project scope isolation
      const taskB = (
        await world.call<TaskResults["create"]>("tasks", "create", {
          conversationId: home.id,
          projectId: projB.id,
          tasks: [
            {
              title: "Other project task",
              description: "Work in projB.",
              assignee: agent.id,
            },
          ],
        })
      ).tasks[0]!;
      await until(
        () =>
          world.host.product.tasks.board.detail(taskB.id)?.runs[0]?.status ===
          "completed",
        "taskB round 1 completed",
      );

      // With sqlite memory OFF, get_task must NOT advertise memory_read
      const leaderOff = await world.host.product.tasks.serveConversationTools(
        agent.id,
        home.id,
      );
      assert.isDefined(leaderOff);
      try {
        const offSummary = await callMcp(leaderOff.server, "get_task", {
          task: `#${taskA.number}`,
          detail: "summary",
        });
        expect(offSummary.isError).toBe(false);
        expect(offSummary.text).not.toContain("memory_read(");
      } finally {
        await leaderOff.close();
      }

      // Enable sqlite memory log
      await world.call("conversations", "setMemory", {
        provider: "sqlite",
        enabled: true,
      });

      const leaderOn = await world.host.product.tasks.serveConversationTools(
        agent.id,
        home.id,
      );
      assert.isDefined(leaderOn);
      try {
        const summaryRes = await callMcp(leaderOn.server, "get_task", {
          task: `#${taskA.number}`,
          detail: "summary",
        });
        expect(summaryRes.isError).toBe(false);
        const match = /memory_read\(session_id="(conv:[^"]+)"\)/.exec(
          summaryRes.text,
        );
        assert.isNotNull(match);
        const sessionId = match[1]!;

        const fullRes = await callMcp(leaderOn.server, "get_task", {
          task: `#${taskA.number}`,
          detail: "full",
        });
        expect(fullRes.isError).toBe(false);
        expect(fullRes.text).toContain(
          `memory_read(session_id="${sessionId}")`,
        );
        // Ordinary Round 2 reply is not in task_activity Timeline, but is readable via the L2 pointer
        expect(fullRes.text).not.toContain(
          "Round 2 ordinary reply: opened PR #121.",
        );

        const readRes = await callMcp(leaderOn.server, "memory_read", {
          session_id: sessionId,
        });
        expect(readRes.isError).toBe(false);
        expect(readRes.text).toContain(
          "Round 2 ordinary reply: opened PR #121.",
        );
      } finally {
        await leaderOn.close();
      }

      // A Worker in projB can read taskA via get_task (cross-project discovery),
      // but must NOT receive a memory_read pointer outside its own project scope.
      const taskBChat = world.host.product.tasks.board.detail(
        taskB.id,
      )?.executionConversationId;
      assert.isDefined(taskBChat);
      const workerB = await world.host.product.tasks.serveConversationTools(
        agent.id,
        taskBChat,
      );
      assert.isDefined(workerB);
      try {
        const ownSummary = await callMcp(workerB.server, "get_task", {
          task: `#${taskB.number}`,
          detail: "summary",
        });
        expect(ownSummary.isError).toBe(false);
        expect(ownSummary.text).toContain(
          `memory_read(session_id="conv:${taskBChat}")`,
        );

        const crossSummary = await callMcp(workerB.server, "get_task", {
          task: `#${taskA.number}`,
          detail: "summary",
        });
        expect(crossSummary.isError).toBe(false);
        expect(crossSummary.text).not.toContain("memory_read(");
      } finally {
        await workerB.close();
      }
    } finally {
      await world.stop();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});
