import { MemoryLogSource } from "../src/memory/log-source";
import { sqlNumber } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ConversationResults,
  MemoryResults,
  ProjectResults,
  TaskResults,
} from "@yuki/client-contracts";
import { assert, describe, expect, it, vi } from "vitest";
import { memoryEstimateTokens } from "@yuki/native";
import { PERSONAL, projectScope } from "../src/memory";
import { HostPluginManager } from "../src/plugins";
import {
  extractPrecheckTerms,
  hasRecallCue,
  MEMORY_LOG_PLUGIN_ID,
  MEMORY_LOG_TOOL_INSTRUCTIONS,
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
        warn: (line) => {
          warnings.push(line);
        },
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
      store.journal.upsertSession({
        id: "conv:leak",
        scope: "project-alpha",
        projectId: "alpha",
        conversationId: "leak",
        title: "内存泄漏排查",
        startedAt: now,
      });
      store.journal.upsertSession({
        id: "conv:other",
        scope: "project-beta",
        projectId: "beta",
        conversationId: "other",
        title: "Beta secrets",
        startedAt: now,
      });

      const e1 = store.journal.appendEvent({
        sessionId: "conv:leak",
        ts: now + 1,
        role: "user",
        kind: "user_msg",
        content:
          "帮我排查内存泄漏，密钥是 sk-live-secret1234567890abcd 不要泄露",
      });
      const e2 = store.journal.appendEvent({
        sessionId: "conv:leak",
        ts: now + 2,
        role: "tool",
        kind: "tool_call",
        toolName: "run_command",
        content:
          "run_command: cargo test --release --test leak_repro -- --nocapture",
      });
      const e3 = store.journal.appendEvent({
        sessionId: "conv:leak",
        ts: now + 3,
        role: "assistant",
        kind: "assistant_msg",
        content: "已定位原因并修复缓存未释放的问题。",
      });
      store.journal.appendEvent({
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
      const rawWindow = store.history.readWindow(
        ["project-alpha"],
        "conv:leak",
        1,
        10,
      );
      assert.isNotNull(rawWindow);
      expect(rawWindow.events[0]?.content).toContain("[REDACTED_KEY]");
      expect(rawWindow.events[0]?.content).not.toContain(
        "sk-live-secret1234567890abcd",
      );
      expect(rawWindow.events[0]?.redacted).toBe(true);

      // English code/command FTS5 search
      const cmdHits = store.history.search(["project-alpha"], "leak_repro");
      expect(cmdHits).toHaveLength(1);
      expect(cmdHits[0]?.eventId).toBe(e2);
      expect(cmdHits[0]?.toolName).toBe("run_command");

      // Chinese trigram (>=3 chars) and short Chinese (2 chars) search
      const zhHits = store.history.search(["project-alpha"], "内存泄漏");
      expect(zhHits.some((h) => h.eventId === e1)).toBe(true);
      const shortZhHits = store.history.search(["project-alpha"], "内存");
      expect(shortZhHits.some((h) => h.eventId === e1)).toBe(true);

      // Cross-project scope isolation
      expect(
        store.history.search(["project-alpha"], "deploy:beta"),
      ).toHaveLength(0);
      expect(
        store.history.readWindow(["project-alpha"], "conv:other", 1, 10),
      ).toBeNull();

      // L1 deterministic directory index with seq pointers
      const index = store.journal.rebuildSessionIndex("conv:leak");
      assert.isNotNull(index);
      expect(index.startSeq).toBe(1);
      expect(index.endSeq).toBe(3);
      expect(index.toolsUsed).toEqual(["run_command"]);
      expect(index.source).toBe("auto");

      // Optional LLM refinement preserves seq pointers
      expect(
        store.journal.refineSessionIndex(
          "conv:leak",
          "Fixed memory leak; repro uses cargo test --release --test leak_repro",
          ["leak_repro", "memory_leak"],
        ),
      ).toBe(true);
      const refinedList = store.directory.listSessionIndex(["project-alpha"]);
      expect(refinedList[0]?.source).toBe("llm");
      expect(refinedList[0]?.startSeq).toBe(1);
      expect(refinedList[0]?.endSeq).toBe(3);

      // L0 hot cache: write, supersede, TTL expiry, hit count, invalidation
      const first = store.cache.setHotCache("project-alpha", {
        key: "repro_cmd",
        value: "cargo test leak",
        sourceEventIds: [e2],
        now: 1000,
      });
      const second = store.cache.setHotCache("project-alpha", {
        key: "repro_cmd",
        value: "cargo test --release --test leak_repro",
        sourceEventIds: [e2],
        now: 2000,
      });
      const all = store.cache.listHotCache(["project-alpha"], {
        includeInactive: true,
        now: 2500,
      });
      const prev = all.find((x) => x.id === first.id);
      expect(prev?.status).toBe("superseded");
      expect(prev?.supersededBy).toBe(second.id);

      const expired = store.cache.setHotCache("project-alpha", {
        key: "temp_note",
        value: "expires soon",
        expiresAt: 1500,
        now: 1000,
      });
      const activeOnly = store.cache.listHotCache(["project-alpha"], {
        now: 2500,
      });
      expect(activeOnly.map((e) => e.id)).toEqual([second.id]);
      expect(activeOnly.some((e) => e.id === expired.id)).toBe(false);

      const note = store.directory.formatPromptNote(["project-alpha"]);
      expect(note).toContain("repro_cmd");
      expect(note).toContain("conv:leak [seq 1..3]");
      // formatPromptNote must not auto-increment hitCount (which would starve newer cache entries).
      const afterHit = store.cache.listHotCache(["project-alpha"], {
        now: 2500,
      });
      expect(afterHit[0]?.hitCount).toBe(0);

      // Excluding the active conversation omits its own L1 summary while keeping L0 cache.
      const selfExcluded = store.directory.formatPromptNote(["project-alpha"], {
        excludeSessionId: "conv:leak",
      });
      expect(selfExcluded).toContain("repro_cmd");
      expect(selfExcluded).not.toContain("conv:leak [seq 1..3]");

      // Cross-scope invalidate must fail; same-scope invalidate succeeds
      expect(store.cache.invalidateHotCache(["project-beta"], second.id)).toBe(
        false,
      );
      expect(store.cache.invalidateHotCache(["project-alpha"], second.id)).toBe(
        true,
      );
      expect(
        store.cache.listHotCache(["project-alpha"], { now: 2500 }),
      ).toHaveLength(0);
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
      store.journal.upsertSession({
        id: "conv:a",
        scope: "project-a",
        title: "Project A",
        startedAt: now,
      });
      store.journal.upsertSession({
        id: "conv:b",
        scope: "project-b",
        title: "Project B",
        startedAt: now,
      });
      store.journal.appendEvent({
        sessionId: "conv:a",
        ts: now + 1,
        role: "user",
        kind: "user_msg",
        content: "alpha-value-42",
      });
      store.journal.appendEvent({
        sessionId: "conv:b",
        ts: now + 2,
        role: "user",
        kind: "user_msg",
        content: "beta-secret-99",
      });

      const ok = store.history.queryReadOnly(
        ["project-a"],
        "SELECT session_id, content FROM v_events ORDER BY seq",
      );
      expect(ok.rows).toEqual([
        { session_id: "conv:a", content: "alpha-value-42" },
      ]);
      expect(ok.truncated).toBe(false);

      // Direct base table access must be denied by SQLite authorizer
      expect(() =>
        store.history.queryReadOnly(["project-a"], "SELECT * FROM events"),
      ).toThrow(/prohibited|not authorized/u);
      expect(() =>
        store.history.queryReadOnly(["project-a"], "SELECT * FROM main.events"),
      ).toThrow(/prohibited|not authorized/u);
      expect(() =>
        store.history.queryReadOnly(["project-a"], "SELECT * FROM sessions"),
      ).toThrow(/prohibited|not authorized/u);
      // Writes, pragmas, attaches, and multi-statements must be denied
      expect(() =>
        store.history.queryReadOnly(["project-a"], "DELETE FROM v_events"),
      ).toThrow();
      expect(() =>
        store.history.queryReadOnly(["project-a"], "PRAGMA table_info(events)"),
      ).toThrow();
      expect(() =>
        store.history.queryReadOnly(
          ["project-a"],
          "SELECT 1 FROM v_events; SELECT 2 FROM v_events",
        ),
      ).toThrow(/single SELECT/u);
      // Recursive CTEs and printf() must be denied by SQLite authorizer
      expect(() =>
        store.history.queryReadOnly(
          ["project-a"],
          "WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM cnt WHERE x < 10) SELECT x FROM cnt",
        ),
      ).toThrow(/prohibited|not authorized/u);
      expect(() =>
        store.history.queryReadOnly(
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
    const withCrlf = "a\r\n".repeat(8500); // raw.length = 25500, normalized text.length = 17000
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
      store.journal.upsertSession({
        id: "conv:p1",
        scope: "project-1",
        title: "100% done foo_bar",
        startedAt: now,
      });
      store.journal.upsertSession({
        id: "conv:p2",
        scope: "project-1",
        title: "1000 done fooXbar",
        startedAt: now + 1,
      });
      store.journal.upsertSession({
        id: "conv:other",
        scope: "project-2",
        title: "Other project",
        startedAt: now + 2,
      });
      store.journal.appendEvent({
        sessionId: "conv:p1",
        ts: now + 10,
        role: "user",
        kind: "user_msg",
        content: "hello p1",
      });
      store.journal.appendEvent({
        sessionId: "conv:p2",
        ts: now + 11,
        role: "user",
        kind: "user_msg",
        content: "hello p2",
      });

      // listSessions escapes LIKE % and _ wildcards
      expect(
        store.history
          .listSessions(["project-1"], { query: "100%" })
          .map((s) => s.id),
      ).toEqual(["conv:p1"]);
      expect(
        store.history
          .listSessions(["project-1"], { query: "foo_bar" })
          .map((s) => s.id),
      ).toEqual(["conv:p1"]);

      // memory_cache_invalidate must only invalidate entries in scope.writeScope
      const personalCache = store.cache.setHotCache(PERSONAL, {
        key: "global_pref",
        value: "concise",
      });
      const projCache = store.cache.setHotCache("project-1", {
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
      expect(store.cache.listHotCache([PERSONAL])).toHaveLength(1);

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
        store.directory.upsertTopicPointer(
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
        store.directory.upsertTopicPointer(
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

      const tp1 = store.directory.upsertTopicPointer(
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
      const tp2 = store.directory.upsertTopicPointer(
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
      expect(store.directory.listTopicPointers(["project-1"])).toHaveLength(1);

      // appendEvent rolls back atomically on partial failure
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb.exec(
          "CREATE TRIGGER fail_session_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'session update blocked'); END",
        );
        expect(() =>
          store.journal.appendEvent({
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

      const first = store.syncFromHost(new MemoryLogSource(hostDb), resolvers);
      expect(first.syncedEvents).toBe(6); // m1, tool_call, tool_result, m4, task desc, act1

      // Verify message & session_entry are merge-sorted by timestamp within conv:c1
      const win = store.history.readWindow(["project-p1"], "conv:c1", 1, 10);
      assert.isNotNull(win);
      expect(win.events.map((e) => [e.seq, e.kind, e.ts])).toEqual([
        [1, "user_msg", 1000],
        [2, "tool_call", 2000],
        [3, "tool_result", 3000],
        [4, "assistant_msg", 5000],
      ]);
      // Malformed m.data must fail closed (skipped)
      expect(
        store.history.search(["project-p1"], "corrupted-meta-secret"),
      ).toHaveLength(0);

      // Verify second sync with no new rows does NOT re-parse old session_entry rows
      const parseSpy = vi.spyOn(JSON, "parse");
      try {
        const second = store.syncFromHost(
          new MemoryLogSource(hostDb),
          resolvers,
        );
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
      const third = store.syncFromHost(new MemoryLogSource(hostDb), resolvers);
      expect(third.syncedEvents).toBe(1);
      expect(
        store.history.search(["project-p1"], "delayed-finalized-reply"),
      ).toHaveLength(1);

      // Revoking scope on an unarchived/undeleted conversation marks deleted = 1
      allowConv = false;
      store.syncFromHost(new MemoryLogSource(hostDb), resolvers);
      expect(
        store.history.readWindow(["project-p1"], "conv:c1", 1, 10),
      ).toBeNull();
      expect(
        store.history.search(["project-p1"], "first user question"),
      ).toHaveLength(0);

      // Restoring scope makes it visible again, then hard-deleting conv & task marks deleted = 1
      allowConv = true;
      store.syncFromHost(new MemoryLogSource(hostDb), resolvers);
      expect(
        store.history.readWindow(["project-p1"], "conv:c1", 1, 10),
      ).not.toBeNull();
      expect(
        store.history.readWindow(["project-p1"], "task:t1", 1, 10),
      ).not.toBeNull();

      hostDb.prepare("DELETE FROM conversation WHERE id = ?").run("c1");
      hostDb.prepare("DELETE FROM task WHERE id = ?").run("t1");
      store.syncFromHost(new MemoryLogSource(hostDb), resolvers);
      expect(
        store.history.readWindow(["project-p1"], "conv:c1", 1, 10),
      ).toBeNull();
      expect(
        store.history.readWindow(["project-p1"], "task:t1", 1, 10),
      ).toBeNull();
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
        source: new MemoryLogSource(hostDb),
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

  it("migrates legacy memory-log.db in place, archives redacted >16KB blobs, and enforces scope on event_id slices", () => {
    const dir = tempDir("yuki-memory-blob-");
    const dbPath = join(dir, "memory-log.db");
    // Simulate a legacy DB created before file_path / is_error / has_full_text / event_blobs existed.
    const legacy = new DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, conversation_id TEXT,
          task_id TEXT, title TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'chat',
          started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          event_count INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
          ts INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, tool_name TEXT,
          content TEXT NOT NULL, source_table TEXT, source_id TEXT, redacted INTEGER NOT NULL DEFAULT 0,
          UNIQUE (session_id, seq)
        );
        CREATE UNIQUE INDEX events_source_unique ON events (source_table, source_id)
          WHERE source_table IS NOT NULL AND source_id IS NOT NULL;
        CREATE VIRTUAL TABLE events_fts_u61 USING fts5(content, tool_name, tokenize='unicode61');
        CREATE VIRTUAL TABLE events_fts_tri USING fts5(content, tool_name, tokenize='trigram');
        CREATE TABLE session_index (
          session_id TEXT PRIMARY KEY, scope TEXT NOT NULL, summary TEXT NOT NULL,
          keywords TEXT NOT NULL DEFAULT '[]', tools_used TEXT NOT NULL DEFAULT '[]',
          start_seq INTEGER NOT NULL, end_seq INTEGER NOT NULL, event_count INTEGER NOT NULL,
          source TEXT NOT NULL DEFAULT 'auto', updated_at INTEGER NOT NULL
        );
        CREATE TABLE topic_pointers (
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, topic TEXT NOT NULL, hint TEXT NOT NULL,
          session_id TEXT NOT NULL, start_seq INTEGER NOT NULL, end_seq INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE hot_cache (
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, cache_key TEXT NOT NULL, value TEXT NOT NULL,
          source_event_ids TEXT NOT NULL DEFAULT '[]', hit_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active', superseded_by TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER
        );
        INSERT INTO sessions (id, scope, title, started_at, updated_at, event_count)
          VALUES ('conv:legacy', 'project-a', 'Legacy Chat', 100, 100, 1);
        INSERT INTO events (id, session_id, seq, ts, role, kind, content, source_table, source_id)
          VALUES (1, 'conv:legacy', 1, 100, 'user', 'user_msg', 'legacy message intact', 'message', 'm1');
      `);
    } finally {
      legacy.close();
    }

    const store = new MemoryLogStore(dbPath);
    try {
      expect(store.selfTest()).toBe(true);
      const migrated = store.history.readWindow(
        ["project-a"],
        "conv:legacy",
        1,
        10,
      );
      assert.isNotNull(migrated);
      expect(migrated.events).toHaveLength(1);
      expect(migrated.events[0]?.content).toBe("legacy message intact");
      expect(migrated.events[0]?.filePath).toBeNull();
      expect(migrated.events[0]?.isError).toBe(false);
      expect(migrated.events[0]?.hasFullText).toBe(false);

      // Append an oversized payload containing a secret past the 16KB hot-table cutoff.
      const secret = "sk-live-supersecret9876543210";
      const tailMarker = "UNTRUNCATED_TAIL_EVIDENCE_25K";
      const longPayload = `${"L".repeat(18_000)}\nsecret=${secret}\n${tailMarker}`;
      const longEventId = store.journal.appendEvent({
        sessionId: "conv:legacy",
        ts: 200,
        role: "tool",
        kind: "tool_result",
        toolName: "Bash",
        isError: true,
        content: longPayload,
      });
      assert.isNotNull(longEventId);

      // Hot table is clipped, redacted, and flagged hasFullText = true.
      const hotWindow = store.history.readWindow(
        ["project-a"],
        "conv:legacy",
        2,
        2,
      );
      assert.isNotNull(hotWindow);
      const hotRow = hotWindow.events[0];
      assert.isDefined(hotRow);
      expect(hotRow.hasFullText).toBe(true);
      expect(hotRow.redacted).toBe(true);
      expect(hotRow.content).toContain("[truncated ");
      expect(hotRow.content).not.toContain(tailMarker);
      expect(hotRow.content).not.toContain(secret);

      // Read full redacted text in slices via memory_read(event_id, offset, limit).
      const tools = buildMemoryLogTools({
        store: () => store,
        sync: () => {},
        scope: {
          scopes: ["project-a"],
          writeScope: "project-a",
          role: "project_chat",
        },
      });
      const readTool = tools.find((t) => t.name === "memory_read");
      assert.isDefined(readTool);
      const ctx = { signal: new AbortController().signal };

      const p1 = JSON.parse(
        readTool.handler(
          { event_id: longEventId, offset: 0, limit: 10_000 },
          ctx,
        ) as string,
      ) as { text: string; hasMore: boolean; totalLength: number };
      const p2 = JSON.parse(
        readTool.handler(
          { event_id: longEventId, offset: 10_000, limit: 10_000 },
          ctx,
        ) as string,
      ) as { text: string; hasMore: boolean; totalLength: number };
      expect(p1.hasMore).toBe(true);
      expect(p2.hasMore).toBe(false);
      const reconstructed = p1.text + p2.text;
      expect(reconstructed.length).toBe(p1.totalLength);
      expect(reconstructed).toContain(tailMarker);
      expect(reconstructed).not.toContain(secret);
      expect(reconstructed).toContain("[REDACTED");

      // Cross-scope reads and direct SQL reads against event_blobs must fail closed.
      expect(
        store.history.readEventFull(["project-b"], longEventId),
      ).toBeNull();
      expect(() =>
        store.history.queryReadOnly(["project-a"], "SELECT * FROM event_blobs"),
      ).toThrow();

      // Missing/corrupt archived blob must fail closed rather than silently returning truncated hot text.
      const tamperDb = new DatabaseSync(dbPath);
      try {
        tamperDb
          .prepare("UPDATE event_blobs SET payload = ? WHERE event_id = ?")
          .run(Buffer.from([0xff, 0x00, 0xde, 0xad]), longEventId);
      } finally {
        tamperDb.close();
      }
      expect(() =>
        store.history.readEventFull(["project-a"], longEventId),
      ).toThrow();

      const deleteBlobDb = new DatabaseSync(dbPath);
      try {
        deleteBlobDb
          .prepare("DELETE FROM event_blobs WHERE event_id = ?")
          .run(longEventId);
      } finally {
        deleteBlobDb.close();
      }
      expect(() =>
        store.history.readEventFull(["project-a"], longEventId),
      ).toThrow(/missing or uses unsupported codec/iu);

      // Legacy source IDs are revision zero; adding a text edit must not overwrite that event.
      const appendRevision = (sourceRevision: number) =>
        store.journal.appendEvent({
          sessionId: "conv:legacy",
          ts: 250,
          role: "user",
          kind: "user_msg",
          content: "edited message",
          sourceTable: "message",
          sourceId: "m1",
          sourceRevision,
        });
      expect(appendRevision(0)).toBe(1);
      const editId = appendRevision(1);
      assert.isNotNull(editId);
      expect(editId).not.toBe(1);
      expect(appendRevision(1)).toBe(editId);

      // Archiving the session immediately blocks full-event reads.
      store.journal.upsertSession({
        id: "conv:legacy",
        scope: "project-a",
        startedAt: 100,
        updatedAt: 300,
        archived: true,
      });
      expect(
        store.history.readEventFull(["project-a"], longEventId),
      ).toBeNull();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts normalized file_path and is_error, powers memory_file_history and memory_failures, marks isCurrentSession, supports around_seq, and validates single-statement SQL via sourceSQL", () => {
    const dir = tempDir("yuki-memory-diag-");
    const hostDb = new DatabaseSync(":memory:");
    const store = new MemoryLogStore(join(dir, "memory-log.db"));
    try {
      hostDb.exec(`
        CREATE TABLE project (id TEXT PRIMARY KEY, kind TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER);
        CREATE TABLE conversation (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT, workspace_task_id TEXT, name TEXT NOT NULL, main INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE message (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'done', created_at INTEGER NOT NULL);
        CREATE TABLE session (id TEXT PRIMARY KEY, purpose TEXT NOT NULL, conversation_id TEXT, task_id TEXT);
        CREATE TABLE session_entry (session_id TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE task (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', archived_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE task_activity (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, body TEXT, created_at INTEGER NOT NULL);
      `);
      hostDb
        .prepare(
          "INSERT INTO project (id, kind, archived) VALUES ('pa', 'project', 0), ('pb', 'project', 0)",
        )
        .run();
      hostDb
        .prepare(
          `INSERT INTO conversation VALUES
            ('ca1', 'pa', NULL, NULL, 'Alpha Chat 1', 0, 0, NULL, 100, 500),
            ('ca2', 'pa', NULL, NULL, 'Alpha Chat 2', 0, 0, NULL, 600, 900),
            ('cb1', 'pb', NULL, NULL, 'Beta Chat', 0, 0, NULL, 100, 500)`,
        )
        .run();
      hostDb
        .prepare(
          `INSERT INTO session VALUES
            ('rt-a1', 'chat', 'ca1', NULL),
            ('rt-a2', 'chat', 'ca2', NULL),
            ('rt-b1', 'chat', 'cb1', NULL)`,
        )
        .run();

      // Seed 6 messages in ca1 so we can test around_seq windowing cleanly.
      for (let i = 1; i <= 6; i += 1) {
        hostDb
          .prepare(
            "INSERT INTO message VALUES (?, 'ca1', ?, 'message', 'user', ?, '{}', 'done', ?)",
          )
          .run(`ma-${i}`, i, `alpha step ${i} auth-check`, 100 + i * 10);
      }
      hostDb
        .prepare(
          "INSERT INTO message VALUES ('ma2-1', 'ca2', 1, 'message', 'user', 'second session auth-check', '{}', 'done', 650)",
        )
        .run();

      // Tool calls with Windows path, apply_patch text, successful output, and failed outputs.
      hostDb.prepare("INSERT INTO session_entry VALUES (?, ?, ?, ?, ?)").run(
        "rt-a1",
        1,
        "e1",
        JSON.stringify({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "Edit",
              arguments: {
                file_path: "apps\\host\\src\\plugins\\memory-log\\store.ts",
              },
            },
          ],
        }),
        170,
      );
      hostDb.prepare("INSERT INTO session_entry VALUES (?, ?, ?, ?, ?)").run(
        "rt-a1",
        2,
        "e2",
        JSON.stringify({
          role: "toolResult",
          toolName: "Bash",
          isError: false,
          content: [
            {
              type: "text",
              text: "Error: handled internally\nExit code 0\nall tests passed",
            },
          ],
        }),
        180,
      );
      hostDb.prepare("INSERT INTO session_entry VALUES (?, ?, ?, ?, ?)").run(
        "rt-a1",
        21,
        "e2b",
        JSON.stringify({
          role: "toolResult",
          toolName: "Read",
          content: [
            {
              type: "text",
              text: "line 1: const msg = 'ok';\nError: documentation example\nline 3: done",
            },
          ],
        }),
        185,
      );
      hostDb.prepare("INSERT INTO session_entry VALUES (?, ?, ?, ?, ?)").run(
        "rt-a1",
        22,
        "e2c",
        JSON.stringify({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "Write",
              arguments: JSON.stringify({
                target_file: "./docs/string-args.md",
              }),
            },
          ],
        }),
        186,
      );
      hostDb.prepare("INSERT INTO session_entry VALUES (?, ?, ?, ?, ?)").run(
        "rt-a1",
        3,
        "e3",
        JSON.stringify({
          role: "toolResult",
          toolName: "Bash",
          content: [
            { type: "text", text: "Exit code 1\nAssertionError: expected 200" },
          ],
        }),
        190,
      );
      hostDb.prepare("INSERT INTO session_entry VALUES (?, ?, ?, ?, ?)").run(
        "rt-a2",
        1,
        "e4",
        JSON.stringify({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "apply_patch",
              arguments: {
                patch:
                  "*** Begin Patch\n*** Update File: packages/core/auth.ts\n@@\n-old\n+new",
              },
            },
          ],
        }),
        700,
      );
      hostDb.prepare("INSERT INTO session_entry VALUES (?, ?, ?, ?, ?)").run(
        "rt-a2",
        2,
        "e5",
        JSON.stringify({
          role: "toolResult",
          toolName: "Edit",
          isError: true,
          content: [{ type: "text", text: "target string not found" }],
        }),
        710,
      );
      // Project B data that must never leak to Project A tools.
      hostDb.prepare("INSERT INTO session_entry VALUES (?, ?, ?, ?, ?)").run(
        "rt-b1",
        1,
        "eb1",
        JSON.stringify({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "Edit",
              arguments: {
                file_path: "apps/host/src/plugins/memory-log/store.ts",
              },
            },
          ],
        }),
        200,
      );
      hostDb.prepare("INSERT INTO session_entry VALUES (?, ?, ?, ?, ?)").run(
        "rt-b1",
        2,
        "eb2",
        JSON.stringify({
          role: "toolResult",
          toolName: "Bash",
          isError: true,
          content: [{ type: "text", text: "beta secret crash" }],
        }),
        210,
      );

      // Failed task activity in project A.
      hostDb
        .prepare(
          "INSERT INTO task VALUES ('ta1', 'pa', 'Fix auth', 'investigate', NULL, 300, 350)",
        )
        .run();
      hostDb
        .prepare(
          "INSERT INTO task_activity VALUES ('act-fail', 'ta1', 'run_failed', 'system', 'worker timed out', 350)",
        )
        .run();

      store.syncFromHost(new MemoryLogSource(hostDb), {
        conversationScope: (r) => `project-${r.projectId}`,
        taskScope: (r) => `project-${r.projectId}`,
      });

      // Verify dynamic currentSessionId marking across tools.
      let activeSession = "conv:ca1";
      const tools = buildMemoryLogTools({
        store: () => store,
        sync: () => {},
        scope: {
          scopes: ["project-pa"],
          writeScope: "project-pa",
          role: "project_chat",
        },
        currentSessionId: () => activeSession,
      });
      const ctx = { signal: new AbortController().signal };
      const byName = (name: string) => {
        const tool = tools.find((t) => t.name === name);
        assert.isDefined(tool);
        return tool;
      };

      const searchA = JSON.parse(
        byName("memory_search").handler({ query: "auth-check" }, ctx) as string,
      ) as { hits: { sessionId: string; isCurrentSession?: boolean }[] };
      expect(
        searchA.hits.some(
          (h) => h.sessionId === "conv:ca1" && h.isCurrentSession === true,
        ),
      ).toBe(true);
      expect(
        searchA.hits.some(
          (h) => h.sessionId === "conv:ca2" && h.isCurrentSession === undefined,
        ),
      ).toBe(true);

      // Switching active conversation updates isCurrentSession dynamically.
      activeSession = "conv:ca2";
      const sessionsList = JSON.parse(
        byName("memory_sessions_list").handler({}, ctx) as string,
      ) as { sessions: { id: string; isCurrentSession?: boolean }[] };
      expect(
        sessionsList.sessions.find((s) => s.id === "conv:ca2")
          ?.isCurrentSession,
      ).toBe(true);
      expect(
        sessionsList.sessions.find((s) => s.id === "conv:ca1")
          ?.isCurrentSession,
      ).toBeUndefined();

      // Pin a topic pointer on conv:ca2 to verify memory_overview marks topicPointers too.
      store.directory.upsertTopicPointer(
        "project-pa",
        {
          topic: "auth_refactor",
          hint: "auth change pointer",
          sessionId: "conv:ca2",
          startSeq: 1,
          endSeq: 2,
        },
        ["project-pa"],
      );

      const overview = JSON.parse(
        byName("memory_overview").handler({}, ctx) as string,
      ) as {
        currentSessionId?: string;
        sessionIndex: { sessionId: string; isCurrentSession?: boolean }[];
        topicPointers: { sessionId: string; isCurrentSession?: boolean }[];
      };
      expect(overview.currentSessionId).toBe("conv:ca2");
      expect(
        overview.sessionIndex.find((s) => s.sessionId === "conv:ca2")
          ?.isCurrentSession,
      ).toBe(true);
      expect(
        overview.topicPointers.find((p) => p.sessionId === "conv:ca2")
          ?.isCurrentSession,
      ).toBe(true);

      // memory_file_history matches normalized Windows path, JSON-string arguments, and apply_patch by suffix while isolating project-pb.
      const fileHits = JSON.parse(
        byName("memory_file_history").handler(
          { file_path: "store.ts" },
          ctx,
        ) as string,
      ) as {
        hits: {
          sessionId: string;
          filePath: string;
          toolName: string | null;
        }[];
      };
      expect(fileHits.hits).toHaveLength(1);
      expect(fileHits.hits[0]?.sessionId).toBe("conv:ca1");
      expect(fileHits.hits[0]?.filePath).toBe(
        "apps/host/src/plugins/memory-log/store.ts",
      );

      const stringArgHits = JSON.parse(
        byName("memory_file_history").handler(
          { file_path: "string-args.md" },
          ctx,
        ) as string,
      ) as { hits: { filePath: string; toolName: string | null }[] };
      expect(stringArgHits.hits).toHaveLength(1);
      expect(stringArgHits.hits[0]?.filePath).toBe("docs/string-args.md");
      expect(stringArgHits.hits[0]?.toolName).toBe("Write");

      const patchHits = JSON.parse(
        byName("memory_file_history").handler(
          { file_path: "core/auth.ts" },
          ctx,
        ) as string,
      ) as { hits: { sessionId: string; isCurrentSession?: boolean }[] };
      expect(patchHits.hits).toHaveLength(1);
      expect(patchHits.hits[0]?.sessionId).toBe("conv:ca2");
      expect(patchHits.hits[0]?.isCurrentSession).toBe(true);

      // memory_failures captures isError toolResult, Exit code 1 text, and run_failed task activity,
      // while excluding Exit code 0, multiline Read output, and project-pb failures.
      const failureRes = JSON.parse(
        byName("memory_failures").handler({}, ctx) as string,
      ) as {
        failures: {
          sessionId: string;
          toolName: string | null;
          kind: string;
          isCurrentSession?: boolean;
        }[];
      };
      expect(failureRes.failures).toHaveLength(3);
      expect(
        failureRes.failures.every((f) => !f.sessionId.includes("cb1")),
      ).toBe(true);
      expect(
        failureRes.failures.find((f) => f.sessionId === "conv:ca2")
          ?.isCurrentSession,
      ).toBe(true);
      expect(failureRes.failures.some((f) => f.kind === "task_activity")).toBe(
        true,
      );

      const bashFailures = JSON.parse(
        byName("memory_failures").handler({ tool_name: "Bash" }, ctx) as string,
      ) as { failures: { toolName: string | null }[] };
      expect(bashFailures.failures).toHaveLength(1);
      expect(bashFailures.failures[0]?.toolName).toBe("Bash");

      const sessionFailures = JSON.parse(
        byName("memory_failures").handler(
          { session_id: "conv:ca2" },
          ctx,
        ) as string,
      ) as { failures: { sessionId: string }[] };
      expect(sessionFailures.failures).toHaveLength(1);
      expect(sessionFailures.failures[0]?.sessionId).toBe("conv:ca2");

      // memory_read around_seq windowing + numeric boundary & mutual exclusion validation.
      const aroundRes = JSON.parse(
        byName("memory_read").handler(
          { session_id: "conv:ca1", around_seq: 4, before: 2, after: 1 },
          ctx,
        ) as string,
      ) as { anchorSeq?: number; events: { seq: number }[] };
      expect(aroundRes.anchorSeq).toBe(4);
      expect(aroundRes.events.map((e) => e.seq)).toEqual([2, 3, 4, 5]);

      const conflict1 = byName("memory_read").handler(
        { session_id: "conv:ca1", around_seq: 4, from_seq: 1 },
        ctx,
      ) as { isError?: boolean };
      expect(conflict1.isError).toBe(true);
      const conflict2 = byName("memory_read").handler(
        { session_id: "conv:ca1", event_id: 1 },
        ctx,
      ) as { isError?: boolean };
      expect(conflict2.isError).toBe(true);
      const conflict3 = byName("memory_read").handler(
        { session_id: "conv:ca1", before: 2 },
        ctx,
      ) as { isError?: boolean };
      expect(conflict3.isError).toBe(true);
      const badBefore = byName("memory_read").handler(
        { session_id: "conv:ca1", around_seq: 4, before: -1 },
        ctx,
      ) as { isError?: boolean };
      expect(badBefore.isError).toBe(true);
      const badOffset = byName("memory_read").handler(
        { event_id: 1, offset: -5 },
        ctx,
      ) as { isError?: boolean };
      expect(badOffset.isError).toBe(true);
      const badLimit = byName("memory_read").handler(
        { event_id: 1, limit: 0 },
        ctx,
      ) as { isError?: boolean };
      expect(badLimit.isError).toBe(true);

      // Engine-level sourceSQL single-statement validation & new v_events columns.
      const literalSemicolon = store.history.queryReadOnly(
        ["project-pa"],
        "SELECT 'a; b' AS lit, file_path, is_error, has_full_text FROM v_events WHERE file_path IS NOT NULL -- ; trailing comment",
      );
      expect(literalSemicolon.rows).toHaveLength(3);
      expect(literalSemicolon.rows[0]?.lit).toBe("a; b");

      const singleWithSemicolon = store.history.queryReadOnly(
        ["project-pa"],
        "SELECT COUNT(*) AS n FROM v_events WHERE is_error = 1;",
      );
      expect(singleWithSemicolon.rows[0]?.n).toBe(3);

      expect(() =>
        store.history.queryReadOnly(
          ["project-pa"],
          "SELECT 1 FROM v_events; SELECT 2 FROM v_events",
        ),
      ).toThrow(/single SELECT/iu);
      expect(() =>
        store.history.queryReadOnly(["project-pa"], "SELECT 1 FROM v_events;;"),
      ).toThrow(/single SELECT/iu);
      expect(() =>
        store.history.queryReadOnly(
          ["project-pa"],
          "SELECT 1 FROM v_events; /* unclosed trailing comment",
        ),
      ).toThrow(/single SELECT/iu);
    } finally {
      store.close();
      hostDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires a specific identifier even with a recall cue and centers the snippet on it", () => {
    const store = new MemoryLogStore(
      join(tempDir("precheck-focus-"), "memory-log.db"),
    );
    try {
      const scope = "project-a";
      const sessionId = "conv:older";
      const ts = Date.UTC(2026, 11, 21);
      store.journal.upsertSession({
        id: sessionId,
        scope,
        title: "Earlier",
        startedAt: ts,
      });
      const append = (content: string) =>
        store.journal.appendEvent({
          sessionId,
          ts,
          role: "assistant",
          kind: "assistant_msg",
          content,
        });
      const query = "operation bot审查和日志记录以前的p1.cn，这个域名换了";
      append("operation bot 和项目文件夹绑定，与审查和日志无关");
      append("p1 cn are two separate tokens");
      append("operation bot old-p1.cn");
      append("operation bot p1.cn.example.org");
      expect(
        store.directory.precheck([scope], query).clues.length,
      ).toBeGreaterThan(0);
      expect(
        store.directory.precheck(
          ["personal", scope],
          "以前 operation bot 12:30 的情况",
        ).clues.length,
      ).toBeGreaterThan(0);
      expect(
        store.directory.precheck(["personal", scope], query).clues,
      ).toHaveLength(0);
      append(`operation bot ${"其他讨论。".repeat(100)}修复 p1.cn 的旧链接`);
      const matched = store.directory.precheck(["personal", scope], query);
      expect(matched.clues).toHaveLength(1);
      expect(matched.clues[0]?.snippet).toContain("p1.cn");
      expect(matched.text).not.toContain("项目文件夹");
      expect(
        store.directory.precheck(["personal", scope], "以前 https://p1.cn")
          .clues[0]?.snippet,
      ).toContain("p1.cn 的旧链接");
      expect(
        store.directory.precheck(["personal", scope], "上次聊的 operation bot")
          .clues,
      ).toHaveLength(3);

      // A common identifier can confirm a candidate found through a rarer term.
      for (let i = 0; i < 6; i++) {
        append(`p1.cn release ${i}`);
      }
      append("operation bot discussed p1.cn2");
      const frequent = store.directory.precheck(["personal", scope], query);
      expect(frequent.clues).toHaveLength(1);
      expect(frequent.clues[0]?.snippet).toContain("p1.cn 的旧链接");
      for (const target of ["#1", "#450", "TASK-450", "src/file.ts"]) {
        append(`review ${target}0`);
        const lookup = () =>
          store.directory.precheck(
            ["personal", scope],
            `以前 operation bot ${target}`,
          );
        expect(lookup().clues, target).toHaveLength(0);
        append((target.startsWith("#") ? "repo" : "review ") + target);
        expect(lookup().clues[0]?.snippet, target).toContain(target);
      }
    } finally {
      store.close();
    }
  });

  it("runs 0-token rare-word precheck with DF filtering, recall cue relaxation, recent-window exclusion, budget/truncation hints, and silent degradation", () => {
    const dir = tempDir("yuki-mem-precheck-");
    const dbPath = join(dir, "memory-log.db");
    const store = new MemoryLogStore(dbPath);
    try {
      const baseTs = Date.UTC(2026, 11, 20, 14, 30, 0);
      store.journal.upsertSession({
        id: "conv:hist-a",
        scope: "project-a",
        title: "Alpha history",
        startedAt: baseTs,
      });
      store.journal.upsertSession({
        id: "conv:hist-b",
        scope: "project-b",
        title: "Beta history",
        startedAt: baseTs,
      });
      store.journal.upsertSession({
        id: "conv:archived-a",
        scope: "project-a",
        title: "Archived Alpha",
        startedAt: baseTs,
        archived: true,
      });
      store.journal.upsertSession({
        id: "conv:current",
        scope: "project-a",
        title: "Active Alpha Chat",
        startedAt: baseTs + 10_000,
      });

      // 1. Ultra-rare entity (df <= 2): CamelCase, snake_case, issue #id, quoted Chinese, mixed CJK proper noun
      store.journal.appendEvent({
        sessionId: "conv:hist-a",
        ts: baseTs + 1000,
        role: "assistant",
        kind: "assistant_msg",
        content:
          "Confirmed ZephyrEngine uses leak_repro flag on PR #399 for Tailscale mesh and 奇点引擎 fallback.",
      });
      // Cross-project & archived records that must stay isolated
      store.journal.appendEvent({
        sessionId: "conv:hist-b",
        ts: baseTs + 2000,
        role: "user",
        kind: "user_msg",
        content: "BetaOnlyMarker_777 belongs strictly to project-b.",
      });
      store.journal.appendEvent({
        sessionId: "conv:archived-a",
        ts: baseTs + 2500,
        role: "user",
        kind: "user_msg",
        content: "ArchivedMarker_888 must never surface in precheck.",
      });

      // 2. Moderately rare term (df = 3, within 3..5): should NOT fire alone without recall cue,
      //    SHOULD fire with recall cue OR when paired with a 2nd independent rare term.
      for (let i = 0; i < 3; i += 1) {
        store.journal.appendEvent({
          sessionId: "conv:hist-a",
          ts: baseTs + 3000 + i * 1000,
          role: "user",
          kind: "user_msg",
          content:
            i === 0
              ? "苍穹网关在压测时触发了玄武队列限流保护"
              : `苍穹网关例行巡检记录编号 ${i}`,
        });
      }

      // 3. Moderately rare entity (df = 3): NebulaCache appears 3 times (> 2, <= 5),
      //    so alone without recall cue it does NOT pass the ultra-rare (<= 2) gate.
      for (let i = 0; i < 3; i += 1) {
        store.journal.appendEvent({
          sessionId: "conv:hist-a",
          ts: baseTs + 7000 + i * 1000,
          role: "assistant",
          kind: "assistant_msg",
          content:
            i === 1
              ? "NebulaCache paired with VortexPool cleared stale shards."
              : `NebulaCache heartbeat check ${i}`,
        });
      }

      // 4. High-frequency word (df = 6 > 5): must be filtered out completely even with recall cue
      for (let i = 0; i < 6; i += 1) {
        store.journal.appendEvent({
          sessionId: "conv:hist-a",
          ts: baseTs + 12_000 + i * 1000,
          role: "user",
          kind: "user_msg",
          content: `HighFreqToken_XYZ observation number ${i}`,
        });
      }

      // 5. Ordinary English sentence-initial word ("Deploy") occurring once: NOT an entity
      store.journal.appendEvent({
        sessionId: "conv:hist-a",
        ts: baseTs + 20_000,
        role: "user",
        kind: "user_msg",
        content: "Deploy finished cleanly after restart.",
      });

      // 6. Long message & >16KB archived blob for truncation hint & token budget tests
      const longBody = `${"前置说明文字".repeat(40)} 关键标记 ObsidianShard_42 ${"后续详细排查日志".repeat(60)}`;
      store.journal.appendEvent({
        sessionId: "conv:hist-a",
        ts: baseTs + 25_000,
        role: "assistant",
        kind: "assistant_msg",
        content: longBody,
      });
      const hugeBody = `${"A".repeat(120)} HugeBlobEntity_91 ${"B".repeat(18_500)}`;
      store.journal.appendEvent({
        sessionId: "conv:hist-a",
        ts: baseTs + 26_000,
        role: "tool",
        kind: "tool_result",
        toolName: "run_command",
        content: hugeBody,
      });

      // 7. Three distinct ultra-rare events matching QuorumSig_55 to verify maxClues <= 3 cap
      store.journal.upsertSession({
        id: "conv:hist-c",
        scope: "project-a",
        title: "Extra history",
        startedAt: baseTs + 30_000,
      });
      for (let i = 0; i < 4; i += 1) {
        store.journal.appendEvent({
          sessionId: "conv:hist-c",
          ts: baseTs + 31_000 + i * 1000,
          role: "user",
          kind: "user_msg",
          content: `QuorumSig_55 and BeaconNode_66 record ${i} with extra context ${"detail ".repeat(35)}`,
        });
      }

      // 8. Current session with 1 old historical message + 10 recent chat messages (with interleaved tool calls) + trigger message
      store.journal.appendEvent({
        sessionId: "conv:current",
        ts: baseTs + 40_000,
        role: "user",
        kind: "user_msg",
        content: "AncientSessionEntity_01 was discussed long ago in this chat.",
        sourceTable: "message",
        sourceId: "m-old",
      });
      for (let i = 1; i <= 10; i += 1) {
        store.journal.appendEvent({
          sessionId: "conv:current",
          ts: baseTs + 41_000 + i * 1000,
          role: i % 2 === 1 ? "user" : "assistant",
          kind: i % 2 === 1 ? "user_msg" : "assistant_msg",
          content:
            i === 1
              ? "RecentWindowEntity_02 appeared 10 messages ago."
              : `filler turn ${i}`,
          sourceTable: "message",
          sourceId: `m-recent-${i}`,
        });
        // Interleave tool events inside recent turns; must NOT push RecentWindowEntity_02 out of the 10-message window.
        if (i === 5) {
          for (let t = 0; t < 6; t += 1) {
            store.journal.appendEvent({
              sessionId: "conv:current",
              ts: baseTs + 41_500 + i * 1000 + t,
              role: "tool",
              kind: "tool_result",
              toolName: "bash",
              content: `RecentToolEntity_03 output line ${t}`,
            });
          }
        }
      }
      store.journal.appendEvent({
        sessionId: "conv:current",
        ts: baseTs + 60_000,
        role: "user",
        kind: "user_msg",
        content: "CurrentTriggerEntity_04 just asked right now.",
        sourceTable: "message",
        sourceId: "m-trigger",
      });

      // Verify entity extraction & recall cue helpers
      expect(hasRecallCue("上次聊的苍穹网关")).toBe(true);
      expect(hasRecallCue("Do you remember NebulaCache?")).toBe(true);
      expect(hasRecallCue("Deploy the staging cluster")).toBe(false);
      expect(
        extractPrecheckTerms("Deploy the staging cluster").some(
          (t) => t.term === "Deploy" && t.isEntity,
        ),
      ).toBe(false);

      // A. Ultra-rare entities (df <= 2) hit without recall cue
      for (const query of [
        "帮我看下 ZephyrEngine 的状态",
        "检查 leak_repro 的用法",
        "看看 #399 的结论",
        "「奇点引擎」怎么工作的",
        "Tailscale 怎么配置的",
      ]) {
        const res = store.directory.precheck(["project-a"], query);
        expect(res.clues).toHaveLength(1);
        expect(res.clues[0]?.sessionId).toBe("conv:hist-a");
        expect(res.clues[0]?.seq).toBe(1);
        expect(res.text).toContain("conv:hist-a (2026-12-20 14:30Z, seq 1)");
        expect(res.text).toContain("memory_read");
        // Short untruncated event must NOT emit 原文 N 字
        expect(res.clues[0]?.truncated).toBe(false);
        expect(res.text).not.toContain("原文 ");
      }

      // B. Single non-ultra-rare term (df = 3..5) without recall cue does NOT fire
      expect(
        store.directory.precheck(["project-a"], "苍穹网关怎么回事").clues,
      ).toHaveLength(0);
      expect(
        store.directory.precheck(["project-a"], "NebulaCache status check")
          .clues,
      ).toHaveLength(0);
      // Ordinary English sentence-initial word does NOT fire alone
      expect(
        store.directory.precheck(["project-a"], "Deploy the latest release")
          .clues,
      ).toHaveLength(0);

      // C. Recall cue relaxes threshold to 1 rare term (df <= 5)
      const recallZh = store.directory.precheck(
        ["project-a"],
        "上次聊的苍穹网关",
      );
      expect(recallZh.recallCueDetected).toBe(true);
      expect(recallZh.clues.length).toBeGreaterThanOrEqual(1);
      expect(recallZh.clues.length).toBeLessThanOrEqual(3);

      const recallEn = store.directory.precheck(
        ["project-a"],
        "Do you remember NebulaCache?",
      );
      expect(recallEn.recallCueDetected).toBe(true);
      expect(recallEn.clues.length).toBeGreaterThanOrEqual(1);

      // D. >= 2 independent rare terms fire without recall cue
      const multiZh = store.directory.precheck(
        ["project-a"],
        "苍穹网关和玄武队列怎么联动",
      );
      expect(multiZh.clues).toHaveLength(1);
      expect(multiZh.clues[0]?.snippet).toContain("玄武队列");

      const multiEn = store.directory.precheck(
        ["project-a"],
        "NebulaCache and VortexPool",
      );
      expect(multiEn.clues).toHaveLength(1);
      expect(multiEn.clues[0]?.snippet).toContain("VortexPool");

      // E. High-frequency word (df > 5) is filtered out even WITH recall cue
      const highFreq = store.directory.precheck(
        ["project-a"],
        "上次提到的 HighFreqToken_XYZ",
      );
      expect(highFreq.clues).toHaveLength(0);
      expect(highFreq.text).toBe("");

      // Slash commands and stopwords return empty
      expect(
        store.directory.precheck(["project-a"], "/compact ZephyrEngine").text,
      ).toBe("");
      expect(
        store.directory.precheck(["project-a"], "Second turn in same session")
          .text,
      ).toBe("");

      // F. Scope & archive isolation
      expect(
        store.directory.precheck(["project-a"], "BetaOnlyMarker_777").clues,
      ).toHaveLength(0);
      expect(
        store.directory.precheck(["project-a"], "ArchivedMarker_888").clues,
      ).toHaveLength(0);
      expect(
        store.directory.precheck(["project-b"], "BetaOnlyMarker_777").clues,
      ).toHaveLength(1);

      // G. Exclude current trigger message & recent 10 messages (including interleaved tool events),
      //    while allowing older messages (> 10 messages ago) in the same session.
      expect(
        store.directory.precheck(["project-a"], "CurrentTriggerEntity_04", {
          currentSessionId: "conv:current",
          excludeMessageId: "m-trigger",
        }).clues,
      ).toHaveLength(0);
      expect(
        store.directory.precheck(["project-a"], "RecentWindowEntity_02", {
          currentSessionId: "conv:current",
          excludeMessageId: "m-trigger",
        }).clues,
      ).toHaveLength(0);
      expect(
        store.directory.precheck(["project-a"], "RecentToolEntity_03", {
          currentSessionId: "conv:current",
          excludeMessageId: "m-trigger",
        }).clues,
      ).toHaveLength(0);
      const ancientHit = store.directory.precheck(
        ["project-a"],
        "AncientSessionEntity_01",
        {
          currentSessionId: "conv:current",
          excludeMessageId: "m-trigger",
        },
      );
      expect(ancientHit.clues).toHaveLength(1);
      expect(ancientHit.clues[0]?.sessionId).toBe("conv:current");
      expect(ancientHit.clues[0]?.seq).toBe(1);

      // H. Truncation hint (`原文 N 字`) for long content & archived >16KB blob
      const longHit = store.directory.precheck(
        ["project-a"],
        "ObsidianShard_42",
      );
      expect(longHit.clues).toHaveLength(1);
      expect(longHit.clues[0]?.truncated).toBe(true);
      expect(longHit.text).toContain(`（原文 ${longBody.length} 字）`);

      const blobHit = store.directory.precheck(
        ["project-a"],
        "HugeBlobEntity_91",
      );
      expect(blobHit.clues).toHaveLength(1);
      expect(blobHit.clues[0]?.truncated).toBe(true);
      expect(blobHit.clues[0]?.originalLength).toBe(hugeBody.length);
      expect(blobHit.text).toContain(`（原文 ${hugeBody.length} 字）`);

      // I. Max 3 clues cap and <= 400 tokens budget (plus strict tighter budget enforcement)
      const capped = store.directory.precheck(
        ["project-a"],
        "QuorumSig_55 and BeaconNode_66",
      );
      expect(capped.clues.length).toBeLessThanOrEqual(3);
      expect(capped.clues.length).toBe(3);
      expect(capped.estimatedTokens).toBeLessThanOrEqual(400);
      expect(memoryEstimateTokens(capped.text)).toBeLessThanOrEqual(400);

      const tightBudget = store.directory.precheck(
        ["project-a"],
        "QuorumSig_55 and BeaconNode_66",
        { maxTokens: 130 },
      );
      expect(tightBudget.clues.length).toBeGreaterThanOrEqual(1);
      expect(memoryEstimateTokens(tightBudget.text)).toBeLessThanOrEqual(130);

      // J. formatPromptNote appends clues at end on hit, appends nothing on miss, and omits L0/L1 when includeDirectory=false
      store.cache.setHotCache("project-a", {
        key: "build_tool",
        value: "pnpm",
      });
      const baseNote = store.directory.formatPromptNote(["project-a"], {
        excludeSessionId: "conv:current",
      });
      const missNote = store.directory.formatPromptNote(["project-a"], {
        excludeSessionId: "conv:current",
        precheck: {
          query: "普通日常问候",
          currentSessionId: "conv:current",
          excludeMessageId: "m-trigger",
        },
      });
      expect(missNote).toBe(baseNote);

      const hitNote = store.directory.formatPromptNote(["project-a"], {
        excludeSessionId: "conv:current",
        precheck: {
          query: "帮我查下 ZephyrEngine",
          currentSessionId: "conv:current",
          excludeMessageId: "m-trigger",
        },
      });
      expect(hitNote.startsWith(baseNote)).toBe(true);
      expect(hitNote.slice(baseNote.length)).toContain("Historical clues");
      expect(hitNote.slice(baseNote.length)).toContain("ZephyrEngine");

      const followUpOnly = store.directory.formatPromptNote(["project-a"], {
        excludeSessionId: "conv:current",
        includeDirectory: false,
        precheck: {
          query: "帮我查下 ZephyrEngine",
          currentSessionId: "conv:current",
          excludeMessageId: "m-trigger",
        },
      });
      expect(followUpOnly).toContain("Historical clues");
      expect(followUpOnly).toContain("ZephyrEngine");
      expect(followUpOnly).not.toContain("SQLite three-tier log");

      // K. Failure degradation: corrupt FTS table & closed store silently return empty without breaking formatPromptNote
      const rawDb = new DatabaseSync(dbPath);
      try {
        rawDb.exec("DROP TABLE events_fts_u61");
        rawDb.exec("DROP TABLE events_fts_tri");
      } finally {
        rawDb.close();
      }
      expect(store.directory.precheck(["project-a"], "ZephyrEngine").text).toBe(
        "",
      );
      const degradedNote = store.directory.formatPromptNote(["project-a"], {
        excludeSessionId: "conv:current",
        precheck: { query: "ZephyrEngine" },
      });
      expect(degradedNote).toBe(baseNote);

      store.close();
      expect(store.directory.precheck(["project-a"], "ZephyrEngine").text).toBe(
        "",
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces overlapping CJK sub-term non-double-counting and strict cross-project/deleted/current-conversation isolation over SQLite", () => {
    const dir = tempDir("yuki-mem-precheck-iso-");
    const store = new MemoryLogStore(join(dir, "memory-log.db"));
    try {
      const baseTs = Date.UTC(2026, 11, 21, 9, 0, 0);
      store.journal.upsertSession({
        id: "conv:pa-hist",
        scope: "project-a",
        title: "Alpha History",
        startedAt: baseTs,
      });
      store.journal.upsertSession({
        id: "conv:pb-hist",
        scope: "project-b",
        title: "Beta History",
        startedAt: baseTs,
      });
      store.journal.upsertSession({
        id: "conv:personal-hist",
        scope: "personal",
        title: "Personal Leader",
        startedAt: baseTs,
      });
      store.journal.upsertSession({
        id: "conv:pa-deleted",
        scope: "project-a",
        title: "Deleted Alpha",
        startedAt: baseTs,
        deleted: true,
      });
      store.journal.upsertSession({
        id: "conv:pa-short-cur",
        scope: "project-a",
        title: "Short Current",
        startedAt: baseTs + 5000,
      });

      // 3 events containing overlapping sub-windows of the 5-char CJK query "玄武限制器" (df = 3 <= 5).
      // Top-level "玄武限制器" matches 0 rows, so fallback sub-terms ("玄武限制", "武限制器", "玄武限", "限制器")
      // all match these 3 rows — overlapping spans must NOT double-count as >= 2 independent hits.
      for (let i = 0; i < 3; i += 1) {
        store.journal.appendEvent({
          sessionId: "conv:pa-hist",
          ts: baseTs + i * 1000,
          role: "assistant",
          kind: "assistant_msg",
          content: `批次 ${i}: 玄武限制 和 武限制器 触发记录`,
        });
      }

      // Cross-project, personal, deleted, and short-current-session ultra-rare entities
      store.journal.appendEvent({
        sessionId: "conv:pb-hist",
        ts: baseTs + 10_000,
        role: "assistant",
        kind: "assistant_msg",
        content: "CrossProjLeak_901 belongs only to project-b.",
      });
      store.journal.appendEvent({
        sessionId: "conv:personal-hist",
        ts: baseTs + 11_000,
        role: "user",
        kind: "user_msg",
        content: "PersonalSecret_902 belongs only to personal scope.",
      });
      store.journal.appendEvent({
        sessionId: "conv:pa-deleted",
        ts: baseTs + 12_000,
        role: "user",
        kind: "user_msg",
        content: "DeletedSessionMarker_903 must never surface.",
      });
      // Short active session (< excludeRecent messages): entire session must be excluded.
      store.journal.appendEvent({
        sessionId: "conv:pa-short-cur",
        ts: baseTs + 13_000,
        role: "user",
        kind: "user_msg",
        content: "ShortCurrentEntity_904 discussed earlier in short chat.",
        sourceTable: "message",
        sourceId: "m-short-1",
      });
      // Emoji + CLI command + quoted entity in project-a history
      store.journal.appendEvent({
        sessionId: "conv:pa-hist",
        ts: baseTs + 14_000,
        role: "assistant",
        kind: "assistant_msg",
        content: "Run `cargo nextest --profile ci` after 🚀 MirageRouter_905.",
      });

      // 1. Overlapping CJK sub-terms must NOT pass without a recall cue, and MUST pass with one.
      expect(
        store.directory.precheck(["project-a"], "玄武限制器").clues,
      ).toHaveLength(0);
      const withRecall = store.directory.precheck(
        ["project-a"],
        "上次提到的玄武限制器",
      );
      expect(withRecall.recallCueDetected).toBe(true);
      expect(withRecall.clues.length).toBeGreaterThanOrEqual(1);

      // 2. Project-a chat must NEVER see project-b, personal, or deleted project-a records.
      expect(
        store.directory.precheck(["project-a"], "CrossProjLeak_901").clues,
      ).toHaveLength(0);
      expect(
        store.directory.precheck(["project-a"], "PersonalSecret_902").clues,
      ).toHaveLength(0);
      expect(
        store.directory.precheck(["project-a"], "DeletedSessionMarker_903")
          .clues,
      ).toHaveLength(0);

      // 3. Current short conversation (< 10 recent messages) excludes all of its own messages.
      expect(
        store.directory.precheck(["project-a"], "ShortCurrentEntity_904", {
          currentSessionId: "conv:pa-short-cur",
        }).clues,
      ).toHaveLength(0);
      // Same entity IS visible from a different conversation in the same project.
      expect(
        store.directory.precheck(["project-a"], "ShortCurrentEntity_904", {
          currentSessionId: "conv:other-chat",
        }).clues,
      ).toHaveLength(1);

      // 4. Emoji + quoted CLI command replay hits the exact historical event.
      const emojiCli = store.directory.precheck(
        ["project-a"],
        "🚀 检查 `cargo nextest --profile ci` 和 MirageRouter_905",
      );
      expect(emojiCli.clues).toHaveLength(1);
      expect(emojiCli.clues[0]?.snippet).toContain("MirageRouter_905");

      // 5. End-to-end Global Leader URL rewrite + ZWJ emoji + candidate order, provenance & tight token budget.
      store.journal.upsertSession({
        id: "conv:pa-order-a",
        scope: "project-a",
        title: "Order A",
        startedAt: baseTs + 20_000,
      });
      store.journal.upsertSession({
        id: "conv:pa-order-b",
        scope: "project-a",
        title: "Order B",
        startedAt: baseTs + 25_000,
      });
      store.journal.appendEvent({
        sessionId: "conv:pa-order-a",
        ts: baseTs + 21_000,
        role: "assistant",
        kind: "assistant_msg",
        content: `${"前置排查说明 ".repeat(14)} fixed api.p5test.dev with QuantumGate_910 ${"补充日志详情 ".repeat(14)}`,
      });
      store.journal.appendEvent({
        sessionId: "conv:pa-order-b",
        ts: baseTs + 26_000,
        role: "assistant",
        kind: "assistant_msg",
        content: `${"最新记录摘要 ".repeat(14)} verified api.p5test.dev with QuantumGate_910 and PhotonQueue_911 ${"后续观察说明 ".repeat(14)}`,
      });
      // Archived session with matching identifier must NEVER surface even for Global Leader.
      store.journal.upsertSession({
        id: "conv:pa-arch-910",
        scope: "project-a",
        title: "Archived 910",
        archived: true,
        startedAt: baseTs + 30_000,
      });
      store.journal.appendEvent({
        sessionId: "conv:pa-arch-910",
        ts: baseTs + 31_000,
        role: "assistant",
        kind: "assistant_msg",
        content: "archived api.p5test.dev QuantumGate_910 PhotonQueue_911",
      });

      const leaderE2e = store.directory.precheck(
        ["personal", "project-a"],
        "👨‍👩‍👧‍👦 上次聊的 https://api.p5test.dev:8443/v2 和 QuantumGate_910 PhotonQueue_911",
        { maxTokens: 160 },
      );
      expect(leaderE2e.recallCueDetected).toBe(true);
      expect(leaderE2e.clues.map((c) => c.sessionId)).toEqual([
        "conv:pa-order-b",
        "conv:pa-order-a",
      ]);
      expect(leaderE2e.clues[0]?.focus).toBe("api.p5test.dev");
      expect(leaderE2e.clues[0]?.snippet).toContain("api.p5test.dev");
      expect(leaderE2e.clues[0]?.truncated).toBe(true);
      expect(leaderE2e.clues[0]?.seq).toBe(1);
      expect(leaderE2e.text).toContain("conv:pa-order-b");
      expect(leaderE2e.text).not.toContain("conv:pa-arch-910");
      expect(leaderE2e.estimatedTokens).toBeLessThanOrEqual(160);
      expect(memoryEstimateTokens(leaderE2e.text)).toBe(
        leaderE2e.estimatedTokens,
      );

      // Empty/impossible budget fails closed cleanly with zero clues.
      expect(
        store.directory.precheck(
          ["personal", "project-a"],
          "QuantumGate_910 https://api.p5test.dev",
          { maxTokens: 10 },
        ).clues,
      ).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Yuki Host SQLite Memory Log Plugin integration", () => {
  it("indexes an edited question and its replacement reply exactly once across a paused rewind", async () => {
    const runtime = runtimeOf("claude", (turn) => {
      turn.say(
        turn.input.includes("revised question")
          ? "new answer"
          : "original answer",
      );
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const agent = await world.agent("Ada");
      const { project } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: world.dataDir },
      );
      const conversationId = (await world.workerChat(project.id, agent.id)).id;
      const setIndex = (logIndexEnabled: boolean) =>
        world.call("conversations", "setMemory", { logIndexEnabled });
      const history = async () => {
        const { events } = await world.call<MemoryResults["readSession"]>(
          "memory",
          "readSession",
          {
            scope: projectScope(project.id),
            sessionId: `conv:${conversationId}`,
          },
        );
        return events
          .filter(
            (event) =>
              event.kind === "user_msg" || event.kind === "assistant_msg",
          )
          .map((event) => event.content);
      };
      await setIndex(true);
      const sent = await world.send({
        conversationId,
        text: "original question",
      });
      assert.isDefined(sent.replies[0]);
      await world.settled(conversationId, sent.replies[0].id, "done");
      const original = ["original question", "original answer"];
      expect(await history()).toEqual(original);

      await setIndex(false);
      const rewound = await world.call<ConversationResults["rewind"]>(
        "conversations",
        "rewind",
        {
          conversationId,
          messageId: sent.message.id,
          text: "revised question",
        },
      );
      assert.isDefined(rewound.replies[0]);
      await world.settled(conversationId, rewound.replies[0].id, "done");
      await setIndex(true);
      const both = [...original, "revised question", "new answer"];
      expect(await history()).toEqual(both);
      expect(await history()).toEqual(both);
    } finally {
      await world.stop();
    }
  });

  it("retries a failed history sync and tracks a queued reply with a reused rowid until completion", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("ok");
        }),
      ),
    });
    try {
      const agent = await world.agent("Ada");
      const { project } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: world.dataDir },
      );
      const conversationId = (await world.workerChat(project.id, agent.id)).id;
      const {
        engine: { timeline },
        memoryLog,
      } = world.host.product;
      const question = timeline.append({
        conversationId,
        kind: "message",
        author: "user",
        text: "unchanged",
      });
      const first = timeline.reply(conversationId, agent.id, question);
      timeline.finish(first.id, { status: "done", text: "first" });
      await world.call("conversations", "setMemory", { logIndexEnabled: true });
      const next = world.host.store.transaction(() => {
        timeline.deleteAfter(conversationId, question.seq);
        timeline.setData(question.id, { woke: [agent.id] });
        return timeline.reply(conversationId, agent.id, question);
      });
      const fail = vi
        .spyOn(memoryLog.store().journal, "rebuildSessionIndex")
        .mockImplementationOnce(() => {
          throw new Error("index failed");
        });
      try {
        // The first pass sees the new reply queued, with the same question and no new text.
        expect(memoryLog.syncStrict().syncedEvents).toBe(0);
        timeline.finish(next.id, { status: "done", text: "second" });
        expect(() => memoryLog.syncStrict()).toThrow("index failed");
        expect(memoryLog.syncStrict().syncedEvents).toBe(1);
      } finally {
        fail.mockRestore();
      }
      const events = memoryLog.readWindow(
        [projectScope(project.id)],
        memoryLog.conversationSessionId(conversationId),
      )?.events;
      expect(events?.map((event) => event.content)).toEqual([
        "unchanged",
        "first",
        "second",
      ]);
    } finally {
      await world.stop();
    }
  });

  it("indexes a different chat reusing rowids released by a rewind", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("ok");
        }),
      ),
    });
    try {
      const { project } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: world.dataDir },
      );
      const first = await world.workerChat(
        project.id,
        (await world.agent("Ada")).id,
      );
      const second = await world.workerChat(
        project.id,
        (await world.agent("Bob")).id,
      );
      const {
        engine: { timeline },
        memoryLog,
      } = world.host.product;
      const write = (conversationId: string, text: string) =>
        timeline.append({
          conversationId,
          kind: "message",
          author: "user",
          text,
        });
      write(second.id, "before");
      const keep = write(first.id, "keep");
      write(first.id, "old tail");
      write(first.id, "older tail");
      await world.call("conversations", "setMemory", { logIndexEnabled: true });
      timeline.deleteAfter(first.id, keep.seq);
      write(second.id, "after");
      memoryLog.syncStrict();
      // A second append into the freed tail is already above the new cursor. It must
      // not invalidate this chat's entire history a second time.
      const revision = () =>
        world.host.store.readValue(
          sqlNumber,
          "SELECT history_revision FROM conversation WHERE id = ?",
          second.id,
        );
      const recovered = revision();
      write(second.id, "another");
      memoryLog.syncStrict();
      expect(revision()).toBe(recovered);
      const history = memoryLog.readWindow(
        [projectScope(project.id)],
        memoryLog.conversationSessionId(second.id),
      );
      expect(history?.events.map((event) => event.content)).toEqual([
        "before",
        "after",
        "another",
      ]);
    } finally {
      await world.stop();
    }
  });

  it("refreshes the log only once per memory.readScope and checks project visibility on the next read", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("ok");
        }),
      ),
    });
    try {
      const { project } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: world.dataDir },
      );
      await world.call("conversations", "setMemory", { logIndexEnabled: true });
      const scope = projectScope(project.id);
      const read = () =>
        world.call<MemoryResults["readScope"]>("memory", "readScope", {
          scope,
          includeLongTerm: false,
        });
      await world.call("memory", "setNote", {
        scope,
        key: "note",
        value: "first",
      });
      const refresh = vi.spyOn(
        world.host.product.memoryLog.store(),
        "syncFromHost",
      );
      try {
        const data = await read();
        expect(data.entries.map((entry) => entry.value)).toEqual(["first"]);
        expect(data.sessions).toEqual([]);
        expect(refresh).toHaveBeenCalledTimes(1);
      } finally {
        refresh.mockRestore();
      }
      await world.call("projects", "update", {
        projectId: project.id,
        archived: true,
      });
      await expect(read()).rejects.toThrow(
        /personal memory or an active project/iu,
      );
    } finally {
      await world.stop();
    }
  });

  it("enables sqlite without model or key, syncs chats & tasks, enforces scopes, and mounts MCP tools", async () => {
    const prompts: string[] = [];
    const runtime = runtimeOf("claude", (turn) => {
      prompts.push(turn.input);
      turn.say("acknowledged");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const agent = await world.agent("Ada", "claude");
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", {
        agentId: agent.id,
      });
      const home = { id: globalLeader.conversationId };
      await world.follow(`conversations.${home.id}`);

      expect(world.ops()).toContain("conversations.searchMemory");
      expect(world.ops()).toContain("conversations.readMemoryEvents");
      expect(world.ops()).toContain("conversations.listMemoryCache");
      expect(world.ops()).toContain("conversations.setMemoryCache");
      expect(world.ops()).toContain("conversations.invalidateMemoryCache");

      // Test & enable sqlite raw log index independently without configuring any model or API key
      expect(
        await world.call("conversations", "testMemory", { provider: "sqlite" }),
      ).toEqual({ ok: true });
      const { memory } = await world.call<ConversationResults["setMemory"]>(
        "conversations",
        "setMemory",
        { logIndexEnabled: true },
      );
      expect(memory.enabled).toBe(false);
      expect(memory.provider).toBe("mastra");
      expect(memory.logIndex).toEqual({ enabled: true, status: "idle" });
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

        // Read L0 source evidence via conversations.readMemoryEvents within authorized scope only
        const sourceId = searchA.hits[0]?.eventId ?? 1;
        const ownEvidence = await world.call<
          ConversationResults["readMemoryEvents"]
        >("conversations", "readMemoryEvents", {
          conversationId: chatA,
          eventIds: [sourceId],
          offset: 0,
          limit: 500,
        });
        expect(ownEvidence.events).toHaveLength(1);
        expect(ownEvidence.events[0]?.eventId).toBe(sourceId);
        expect(ownEvidence.events[0]?.text).toContain("复现内存泄漏");

        const crossEvidence = await world.call<
          ConversationResults["readMemoryEvents"]
        >("conversations", "readMemoryEvents", {
          conversationId: chatB,
          eventIds: [sourceId],
        });
        expect(crossEvidence.events).toEqual([]);

        await expect(
          world.call("conversations", "readMemoryEvents", {
            conversationId: chatA,
            eventIds: [],
          }),
        ).rejects.toThrow(/1 and 5 valid memory events/iu);
        await expect(
          world.call("conversations", "readMemoryEvents", {
            conversationId: chatA,
            eventIds: [sourceId],
            offset: -1,
          }),
        ).rejects.toThrow(/valid memory offset/iu);
        await expect(
          world.call("conversations", "readMemoryEvents", {
            conversationId: chatA,
            eventIds: [sourceId],
            limit: 0,
          }),
        ).rejects.toThrow(/valid memory limit/iu);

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

        // Disabling SQLite raw log index deactivates the plugin cleanly
        await world.call("conversations", "setMemory", {
          logIndexEnabled: false,
        });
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
      const agent = await world.agent("Ada", "claude");
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", {
        agentId: agent.id,
      });
      const home = { id: globalLeader.conversationId };
      await world.follow(`conversations.${home.id}`);
      await world.call("conversations", "setMemory", {
        logIndexEnabled: true,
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

        // Switching Global Leader away from Ada immediately denies stale mounted leader tools
        const bob = await world.agent("Bob", "claude");
        await world.call("conversations", "switchGlobalLeader", {
          conversationId: home.id,
          previousAgentId: agent.id,
          agentId: bob.id,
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
      const agent = await world.agent("Leader", "claude");
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", {
        agentId: agent.id,
      });
      const home = { id: globalLeader.conversationId };
      await world.follow(`conversations.${home.id}`);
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
      const createdTasks = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: home.id,
          projectId: projA.id,
          tasks: [
            {
              title: "Investigate prod switch",
              description: "Check switch value.",
              assignee: agent.id,
            },
          ],
        },
      );
      const taskA = expectPresent(createdTasks.tasks[0]);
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
      const createdTasks2 = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          conversationId: home.id,
          projectId: projB.id,
          tasks: [
            {
              title: "Other project task",
              description: "Work in projB.",
              assignee: agent.id,
            },
          ],
        },
      );
      const taskB = expectPresent(createdTasks2.tasks[0]);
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
        logIndexEnabled: true,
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
        const match = /memory_read\(session_id="(conv:[^"]+)"\)/u.exec(
          summaryRes.text,
        );
        assert.isNotNull(match);
        const sessionId = expectPresent(match[1]);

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

  it("does not expose session tools or prompt notes while an async plugin activate() is pending", async () => {
    const dir = tempDir("yuki-plugin-half-active-");
    try {
      const manager = new HostPluginManager({ dataDir: dir, warn: () => {} });
      const gate = Promise.withResolvers<void>();
      manager.register({
        manifest: {
          id: "test.async-half",
          name: "Async Half",
          version: "1.0.0",
          description: "Registers providers before awaiting activation",
          capabilities: ["mcp:tools", "prompt:note"],
        },
        async activate(ctx) {
          ctx.registerSessionTools(() => [
            {
              name: "half_tool",
              description: "should stay hidden until enabled",
              inputSchema: { type: "object", properties: {} },
              handler: () => "ok",
            },
          ]);
          ctx.registerPromptNote(() => "half-active-note");
          await gate.promise;
        },
      });

      const enabling = manager.enable("test.async-half");
      // Let activate() execute up to `await gate.promise`.
      await Promise.resolve();
      await Promise.resolve();
      expect(manager.isEnabled("test.async-half")).toBe(false);
      expect(
        manager.sessionTools({ agentId: "a1", conversationId: "c1" }),
      ).toEqual([]);
      expect(
        await manager.promptNotes(
          { scopes: [PERSONAL], writeScope: PERSONAL, role: "global_leader" },
          "q",
        ),
      ).toEqual([]);

      gate.resolve();
      await enabling;
      expect(manager.isEnabled("test.async-half")).toBe(true);
      expect(
        manager.sessionTools({ agentId: "a1", conversationId: "c1" }),
      ).toHaveLength(1);
      expect(
        await manager.promptNotes(
          { scopes: [PERSONAL], writeScope: PERSONAL, role: "global_leader" },
          "q",
        ),
      ).toEqual(["half-active-note"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects stale refineSession output when newer events sync during await refine", async () => {
    const dir = tempDir("yuki-memory-refine-race-");
    const hostPath = join(dir, "host.db");
    const hostDb = new DatabaseSync(hostPath);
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
          "INSERT INTO conversation VALUES ('c1', 'p1', NULL, NULL, 'Chat 1', 0, 0, NULL, 100, 100)",
        )
        .run();
      hostDb
        .prepare(
          "INSERT INTO message VALUES ('m1', 'c1', 1, 'message', 'user', 'first event', '{}', 'done', 100)",
        )
        .run();

      const refineGate = Promise.withResolvers<string | null>();
      const plugin = new MemoryLogPlugin({
        dataDir: dir,
        source: new MemoryLogSource(hostDb),
        warn: () => {},
        resolvers: {
          conversationScope: () => projectScope("p1"),
          taskScope: () => projectScope("p1"),
        },
        refine: () => refineGate.promise,
      });
      const manager = new HostPluginManager({ dataDir: dir, warn: () => {} });
      manager.register(plugin);
      await manager.enable(MEMORY_LOG_PLUGIN_ID);

      const refining = plugin.refineSession("conv:c1");
      // New event arrives and syncs while refine() is in flight.
      hostDb
        .prepare(
          "INSERT INTO message VALUES ('m2', 'c1', 2, 'message', 'user', 'second event', '{}', 'done', 200)",
        )
        .run();
      plugin.sync();

      refineGate.resolve("stale summary covering only seq 1");
      expect(await refining).toBe(false);

      const index = plugin
        .store()
        .directory.listSessionIndex([projectScope("p1")])[0];
      assert.isDefined(index);
      expect(index.endSeq).toBe(2);
      expect(index.source).toBe("auto");
      expect(index.summary).not.toContain("stale summary");
      await manager.stop();
    } finally {
      hostDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("converges plugin activation state across rapid OFF->ON->OFF and ON->OFF->ON toggles", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("ok");
        }),
      ),
    });
    try {
      const { memory, plugins } = world.host.product;
      // OFF -> ON -> OFF synchronously
      memory.configure({ logIndexEnabled: false });
      await until(
        () => !plugins.isEnabled(MEMORY_LOG_PLUGIN_ID),
        "plugin initially disabled",
      );
      memory.configure({ logIndexEnabled: true });
      memory.configure({ logIndexEnabled: false });
      await until(
        () =>
          !plugins.isEnabled(MEMORY_LOG_PLUGIN_ID) &&
          memory.view().logIndex?.enabled === false,
        "OFF->ON->OFF converges to disabled",
      );
      // Let any queued microtasks drain and confirm no late inversion.
      await new Promise((resolve) => {
        setTimeout(resolve, 40);
      });
      expect(plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)).toBe(false);

      // ON -> OFF -> ON synchronously
      memory.configure({ logIndexEnabled: true });
      await until(
        () => plugins.isEnabled(MEMORY_LOG_PLUGIN_ID),
        "plugin enabled",
      );
      memory.configure({ logIndexEnabled: false });
      memory.configure({ logIndexEnabled: true });
      await until(
        () =>
          plugins.isEnabled(MEMORY_LOG_PLUGIN_ID) &&
          memory.view().logIndex?.enabled === true,
        "ON->OFF->ON converges to enabled",
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 40);
      });
      expect(plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("runs Mastra/EverOS and SQLite raw log index simultaneously with clean prompt injection, MCP tool registration, and scope isolation", async () => {
    const prompts: string[] = [];
    const runtime = runtimeOf("claude", (turn) => {
      prompts.push(turn.input);
      if (turn.input.startsWith("You are a memory processor.")) {
        turn.say(
          "<observations>\n* User prefers short Chinese replies\n</observations>",
        );
      } else {
        turn.say("ack");
      }
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    const dirA = tempDir("yuki-dual-a-");
    const dirB = tempDir("yuki-dual-b-");
    try {
      const agent = await world.agent("Ada", "claude");
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", {
        agentId: agent.id,
      });
      const home = { id: globalLeader.conversationId };
      await world.follow(`conversations.${home.id}`);

      // Enable BOTH Mastra long-term memory AND SQLite raw log index
      const { memory } = await world.call<ConversationResults["setMemory"]>(
        "conversations",
        "setMemory",
        {
          provider: "mastra",
          agentId: agent.id,
          enabled: true,
          logIndexEnabled: true,
        },
      );
      expect(memory.enabled).toBe(true);
      expect(memory.provider).toBe("mastra");
      expect(memory.logIndex).toEqual({ enabled: true, status: "idle" });
      expect(world.host.product.plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)).toBe(
        true,
      );

      // Legacy provider="sqlite" is rejected on setMemory now that SQLite is decoupled
      await expect(
        world.call("conversations", "setMemory", {
          provider: "sqlite",
          enabled: true,
        }),
      ).rejects.toThrow(/Unknown memory provider/u);

      const sendAndWait = async (conversationId: string, text: string) => {
        const sent = await world.send({ conversationId, text });
        const [reply] = sent.replies;
        assert.isDefined(reply);
        await world.settled(conversationId, reply.id, "done");
      };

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
      const chatA = (await world.workerChat(projA.id, agent.id)).id;
      const chatB = (await world.workerChat(projB.id, agent.id)).id;

      // Seed Global Leader personal memory (Mastra + SQLite L0) and Project A SQLite log
      await sendAndWait(home.id, "Always reply concisely in Chinese");
      await world.host.product.memory.flush();
      await world.call("conversations", "setMemoryCache", {
        conversationId: home.id,
        key: "editor_choice",
        value: "Use Neovim",
      });
      await sendAndWait(chatA, "Project A build uses pnpm build:alpha");
      await sendAndWait(chatB, "Project B secret token-free marker beta-only");

      // Fresh Global Leader turn injects BOTH Mastra observations and SQLite L0 hot cache without duplication
      prompts.length = 0;
      await world.call("conversations", "resetContext", {
        conversationId: home.id,
      });
      await sendAndWait(home.id, "Check my preferences");
      const freshLeaderPrompt = prompts.at(-1) ?? "";
      expect(freshLeaderPrompt).toContain("User prefers short Chinese replies");
      expect(freshLeaderPrompt).toContain("editor_choice: Use Neovim");
      expect(freshLeaderPrompt.match(/Past preferences/gu)?.length ?? 0).toBe(
        1,
      );
      expect(
        freshLeaderPrompt.match(/SQLite three-tier log/gu)?.length ?? 0,
      ).toBe(1);

      // Follow-up turn on the same live session skips both local injections
      prompts.length = 0;
      await sendAndWait(home.id, "Second turn in same session");
      expect(prompts.at(-1)).not.toContain("Past preferences");
      expect(prompts.at(-1)).not.toContain("SQLite three-tier log");

      // Ordinary Project A chat sees ONLY Project A SQLite logs, never personal Mastra/SQLite or Project B
      const projARead = await world.call<ConversationResults["readMemory"]>(
        "conversations",
        "readMemory",
        { conversationId: chatA, page: 1 },
      );
      expect(projARead.provider).toBe("sqlite");
      expect(projARead.text).toContain("L1 Session Directory");
      await expect(
        world.call("conversations", "readMemory", {
          conversationId: chatA,
          page: 1,
          source: "long_term",
        }),
      ).rejects.toThrow();

      // Global Leader can read BOTH sources explicitly
      const leaderLongTerm = await world.call<
        ConversationResults["readMemory"]
      >("conversations", "readMemory", {
        conversationId: home.id,
        source: "long_term",
      });
      expect(leaderLongTerm.provider).toBe("mastra");
      expect(leaderLongTerm.text).toContain(
        "User prefers short Chinese replies",
      );

      const leaderLogIndex = await world.call<
        ConversationResults["readMemory"]
      >("conversations", "readMemory", {
        conversationId: home.id,
        source: "log_index",
      });
      expect(leaderLogIndex.provider).toBe("sqlite");
      expect(leaderLogIndex.text).toContain("editor_choice: Use Neovim");

      // Verify MCP tools are mounted without duplicate tool names when both are enabled
      const leaderTools = await world.host.product.tasks.serveConversationTools(
        agent.id,
        home.id,
      );
      assert.isDefined(leaderTools);
      try {
        const listRes = await fetch(leaderTools.server.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(leaderTools.server.headers ?? {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {},
          }),
        });
        const listBody = (await listRes.json()) as {
          result: { tools: { name: string }[] };
        };
        const names = listBody.result.tools.map((t) => t.name);
        expect(new Set(names).size).toBe(names.length);
        expect(names).toContain("memory_search");
        expect(names).toContain("memory_read");
      } finally {
        await leaderTools.close();
      }

      // Turning off Mastra keeps SQLite plugin active; switching to EverOS + SQLite works per-turn for EverOS while SQLite stays once-per-session
      const origFetch = globalThis.fetch;
      const everosQueries: string[] = [];
      globalThis.fetch = (async (url, init) => {
        const targetUrl = String(url);
        if (targetUrl.startsWith("https://api.evermind.ai/")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            query?: string;
          };
          if (
            targetUrl.endsWith("/search") &&
            body.query !== undefined &&
            body.query !== ""
          ) {
            everosQueries.push(body.query);
          }
          return Response.json({
            data: { episodes: [{ episode: "EverOS cloud preference" }] },
          });
        }
        return origFetch(url, init);
      }) as typeof fetch;
      try {
        await world.call("conversations", "setMemory", {
          provider: "everos",
          apiKey: "cloud-key",
          enabled: true,
        });
        expect(world.host.product.plugins.isEnabled(MEMORY_LOG_PLUGIN_ID)).toBe(
          true,
        );
        prompts.length = 0;
        await world.call("conversations", "resetContext", {
          conversationId: home.id,
        });
        await sendAndWait(home.id, "First EverOS + SQLite turn");
        const firstDual = prompts.at(-1) ?? "";
        expect(firstDual).toContain("EverOS cloud preference");
        expect(firstDual).toContain("editor_choice: Use Neovim");

        prompts.length = 0;
        await sendAndWait(home.id, "Second EverOS + SQLite turn");
        const secondDual = prompts.at(-1) ?? "";
        expect(secondDual).toContain("EverOS cloud preference");
        expect(secondDual).not.toContain("SQLite three-tier log");
        expect(everosQueries).toContain("Second EverOS + SQLite turn");
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      await world.stop();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  }, 30_000);

  it("injects per-turn 0-token rare-word clues for Global Leader and project chats only, enforces scope & recent exclusion, and preserves EverOS privacy boundaries", async () => {
    const prompts: string[] = [];
    const runtime = runtimeOf("claude", (turn) => {
      prompts.push(turn.input);
      turn.say("ack");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    const dirA = tempDir("yuki-precheck-a-");
    const dirB = tempDir("yuki-precheck-b-");
    const dirC = tempDir("yuki-precheck-c-");
    const origFetch = globalThis.fetch;
    const everosSearches: { projectId: unknown; query: unknown }[] = [];
    globalThis.fetch = (async (url, init) => {
      const targetUrl = String(url);
      if (targetUrl.startsWith("https://api.evermind.ai/")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          project_id?: unknown;
          query?: unknown;
        };
        if (targetUrl.endsWith("/search")) {
          everosSearches.push({
            projectId: body.project_id,
            query: body.query,
          });
        }
        return Response.json({ data: { episodes: [] } });
      }
      return origFetch(url, init);
    }) as typeof fetch;
    try {
      const agent = await world.agent("Leader", "claude");
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", {
        agentId: agent.id,
      });
      const home = { id: globalLeader.conversationId };
      await world.follow(`conversations.${home.id}`);
      await world.call("conversations", "setMemory", {
        provider: "everos",
        apiKey: "cloud-key",
        enabled: true,
        logIndexEnabled: true,
      });

      const sendAndWait = async (conversationId: string, text: string) => {
        const sent = await world.send({ conversationId, text });
        const [reply] = sent.replies;
        assert.isDefined(reply);
        await world.settled(conversationId, reply.id, "done");
      };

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
      const { project: projC } = await world.call<ProjectResults["create"]>(
        "projects",
        "create",
        { path: dirC },
      );
      const chatA = (await world.workerChat(projA.id, agent.id)).id;
      const chatB = (await world.workerChat(projB.id, agent.id)).id;
      const chatC = (await world.workerChat(projC.id, agent.id)).id;

      // Seed distinct rare entities in Personal, Project A chat, Project A task, Project B chat, and archived Project C
      await sendAndWait(
        home.id,
        "PersonalOnlyRare_101 is my private shortcut.",
      );
      await sendAndWait(chatA, "Project A uses SolarisProxy_202 on port 8443.");
      await sendAndWait(chatB, "Project B uses LunarGateway_303 in staging.");
      await sendAndWait(
        chatC,
        "ArchivedProjectRare_404 should vanish after archive.",
      );
      await world.call("projects", "update", {
        projectId: projC.id,
        archived: true,
      });

      const createdTask = await world.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: projA.id,
          tasks: [
            {
              title: "Alpha task clue",
              description: "TaskAlphaRare_505 records the migration checksum.",
              assignee: agent.id,
              status: "backlog",
            },
          ],
        },
      );
      const taskA = createdTask.tasks[0];
      assert.isDefined(taskA);

      // 1. Global Leader non-fresh turn (fresh=false) retrieves clues across unarchived Project A chat & task,
      //    without re-injecting L0/L1 directory and without expanding EverOS scopes beyond PERSONAL.
      prompts.length = 0;
      everosSearches.length = 0;
      await sendAndWait(home.id, "帮我看看 SolarisProxy_202 的端口");
      const leaderFollowUpA = prompts.at(-1) ?? "";
      expect(leaderFollowUpA).toContain("Historical clues");
      expect(leaderFollowUpA).toContain(`conv:${chatA}`);
      expect(leaderFollowUpA).toContain("port 8443");
      expect(leaderFollowUpA).not.toContain("SQLite three-tier log");
      // EverOS must ONLY receive PERSONAL scope for Global Leader
      expect(everosSearches.every((s) => s.projectId === PERSONAL)).toBe(true);

      // Global Leader also sees unarchived Project A task clues
      prompts.length = 0;
      await sendAndWait(home.id, "查一下 TaskAlphaRare_505 的记录");
      const leaderTaskClue = prompts.at(-1) ?? "";
      expect(leaderTaskClue).toContain("Historical clues");
      expect(leaderTaskClue).toContain(`task:${taskA.id}`);

      // Global Leader must NOT see archived Project C clues
      prompts.length = 0;
      await sendAndWait(home.id, "查一下 ArchivedProjectRare_404");
      expect(prompts.at(-1) ?? "").not.toContain("Historical clues");

      // Global Leader must NOT echo its own recent messages (PersonalOnlyRare_101 was just sent in home.id)
      prompts.length = 0;
      await sendAndWait(home.id, "关于 PersonalOnlyRare_101");
      expect(prompts.at(-1) ?? "").not.toContain("Historical clues");

      // 2. Project A direct chat non-fresh turn sees Project A task clues,
      //    but NEVER sees Global Leader personal or Project B clues.
      prompts.length = 0;
      await sendAndWait(chatA, "检查 TaskAlphaRare_505");
      const projAClue = prompts.at(-1) ?? "";
      expect(projAClue).toContain("Historical clues");
      expect(projAClue).toContain(`task:${taskA.id}`);
      expect(projAClue).not.toContain("SQLite three-tier log");

      prompts.length = 0;
      await sendAndWait(chatA, "检查 PersonalOnlyRare_101");
      expect(prompts.at(-1) ?? "").not.toContain("Historical clues");

      prompts.length = 0;
      await sendAndWait(chatA, "检查 LunarGateway_303");
      expect(prompts.at(-1) ?? "").not.toContain("Historical clues");

      // 3. Task Worker does NOT receive precheck clues, and EverOS still gets the hardcoded privacy-safe query.
      prompts.length = 0;
      everosSearches.length = 0;
      const workerTask = (
        await world.call<TaskResults["create"]>("tasks", "create", {
          projectId: projA.id,
          tasks: [
            {
              title: "Worker inspects SolarisProxy_202",
              description: "Check SolarisProxy_202 and TaskAlphaRare_505.",
              assignee: agent.id,
            },
          ],
        })
      ).tasks[0];
      assert.isDefined(workerTask);
      await until(
        () =>
          world.host.product.tasks.board.detail(workerTask.id)?.runs[0]
            ?.status === "completed",
        "worker task completed",
      );
      const workerPrompt = prompts.find((p) =>
        p.includes("Worker inspects SolarisProxy_202"),
      );
      assert.isDefined(workerPrompt);
      expect(workerPrompt).not.toContain("Historical clues");
      expect(
        everosSearches.some(
          (s) =>
            s.projectId === projectScope(projA.id) &&
            s.query === "Project decisions and working conventions",
        ),
      ).toBe(true);
      expect(
        everosSearches.some(
          (s) =>
            typeof s.query === "string" &&
            s.query.includes("Worker inspects SolarisProxy_202"),
        ),
      ).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
      await world.stop();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
      rmSync(dirC, { recursive: true, force: true });
    }
  }, 30_000);

  it("purifies L1 summaries, migrates project_name, deduplicates task_id & truncates whole lines, links L0 source event dates, and falls back to FTS5 OR re-ranking", () => {
    const dir = tempDir("yuki-mem-419-store-");
    const dbPath = join(dir, "memory-log.db");

    // 1. Seed a legacy pre-#419 SQLite schema without `sessions.project_name` and with polluted `auto` L1 summary
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, project_id TEXT, conversation_id TEXT, task_id TEXT,
        title TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'chat', started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, event_count INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, ts INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, tool_name TEXT,
        content TEXT NOT NULL, source_table TEXT, source_id TEXT, redacted INTEGER NOT NULL DEFAULT 0,
        UNIQUE (session_id, seq)
      );
      CREATE TABLE session_index (
        session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE, scope TEXT NOT NULL,
        summary TEXT NOT NULL, keywords TEXT NOT NULL DEFAULT '[]', tools_used TEXT NOT NULL DEFAULT '[]',
        start_seq INTEGER NOT NULL, end_seq INTEGER NOT NULL, event_count INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'auto', updated_at INTEGER NOT NULL
      );
      INSERT INTO sessions (id, scope, project_id, conversation_id, title, kind, started_at, updated_at, event_count) VALUES
        ('conv:legacy', 'project-setsuna', 'setsuna', 'legacy', 'Legacy session', 'chat', 1764547200000, 1764547202000, 2),
        ('conv:legacy-llm', 'project-setsuna', 'setsuna', 'legacy-llm', 'Refined session', 'chat', 1764547200000, 1764547201000, 1);
      INSERT INTO events (session_id, seq, ts, role, kind, tool_name, content) VALUES
        ('conv:legacy', 1, 1764547201000, 'assistant', 'assistant_msg', NULL, '历史会话的自然语言结论'),
        ('conv:legacy', 2, 1764547202000, 'assistant', 'tool_call', 'finish_task', 'finish_task({"status":"in_review"})'),
        ('conv:legacy-llm', 1, 1764547201000, 'user', 'user_msg', NULL, 'raw llm msg');
      INSERT INTO session_index (session_id, scope, summary, start_seq, end_seq, event_count, source, updated_at) VALUES
        ('conv:legacy', 'project-setsuna', 'Legacy session | Latest: finish_task({"status":"in_review"})', 1, 2, 2, 'auto', 1764547202000),
        ('conv:legacy-llm', 'project-setsuna', 'Curated LLM summary stays intact', 1, 1, 1, 'llm', 1764547201000);
    `);
    legacyDb.close();

    const store = new MemoryLogStore(dbPath);
    const baseTs = Date.UTC(2026, 11, 20, 9, 0, 0);
    const addSession = (
      id: string,
      extra: Partial<Parameters<typeof store.journal.upsertSession>[0]> = {},
    ) => {
      store.journal.upsertSession({
        id,
        scope: "project-setsuna",
        projectId: "setsuna",
        projectName: "Setsuna",
        startedAt: baseTs,
        ...extra,
      });
    };
    const addEvent = (
      input: Parameters<typeof store.journal.appendEvent>[0],
    ): number => {
      const id = store.journal.appendEvent(input);
      assert.isNotNull(id);
      return id;
    };
    const say = (
      sessionId: string,
      ts: number,
      content: string,
      role: "user" | "assistant" = "assistant",
    ): number =>
      addEvent({
        sessionId,
        ts,
        role,
        kind: role === "user" ? "user_msg" : "assistant_msg",
        content,
      });

    try {
      const migratedIndex = store.directory.listSessionIndex(
        ["project-setsuna"],
        10,
      );
      const migratedAuto = migratedIndex.find(
        (r) => r.sessionId === "conv:legacy",
      );
      const migratedLlm = migratedIndex.find(
        (r) => r.sessionId === "conv:legacy-llm",
      );
      expect(migratedAuto?.summary).toContain("历史会话的自然语言结论");
      expect(migratedAuto?.summary).not.toContain("finish_task({");
      expect(migratedLlm?.summary).toBe("Curated LLM summary stays intact");
      expect(migratedLlm?.source).toBe("llm");

      addSession("conv:legacy", {
        conversationId: "legacy",
        title: "Legacy session",
        startedAt: Date.UTC(2026, 10, 5, 10, 0, 0),
      });
      const legacyEv = say(
        "conv:legacy",
        Date.UTC(2026, 10, 5, 10, 5, 0),
        "统一用 pnpm lint:client 校验设计值",
        "user",
      );
      expect(
        store.history.queryReadOnly(
          ["project-setsuna"],
          "SELECT id, project_name FROM v_sessions WHERE id = 'conv:legacy'",
        ).rows,
      ).toEqual([{ id: "conv:legacy", project_name: "Setsuna" }]);

      // 2. L1 natural-language purification + non-natural fallback
      addSession("conv:tool-tail", {
        conversationId: "tool-tail",
        title: "#416 修复渲染 Bug",
      });
      say(
        "conv:tool-tail",
        baseTs + 1000,
        "请排查并修复 render_ui 不渲染的问题",
        "user",
      );
      say("conv:tool-tail", baseTs + 2000, "已定位根因并完成修复提交。");
      addEvent({
        sessionId: "conv:tool-tail",
        ts: baseTs + 3000,
        role: "assistant",
        kind: "tool_call",
        toolName: "call_mcp_tool",
        content:
          'call_mcp_tool({"Arguments":{"status":"in_review","summary":"json payload"}})',
      });
      addEvent({
        sessionId: "conv:tool-tail",
        ts: baseTs + 4000,
        role: "tool",
        kind: "tool_result",
        toolName: "call_mcp_tool",
        content: '{"ok":true}',
      });
      const purified = store.journal.rebuildSessionIndex("conv:tool-tail");
      assert.isNotNull(purified);
      expect(purified.projectName).toBe("Setsuna");
      expect(purified.summary).toContain("Latest: 已定位根因并完成修复提交。");
      expect(purified.summary).not.toContain("call_mcp_tool({");

      addSession("task:only-activity", {
        taskId: "only-activity",
        title: "Nightly check",
        kind: "task",
      });
      addEvent({
        sessionId: "task:only-activity",
        ts: baseTs + 100,
        role: "user",
        kind: "task_activity",
        content: "[Task Nightly check]\nRun health probe",
      });
      addEvent({
        sessionId: "task:only-activity",
        ts: baseTs + 200,
        role: "system",
        kind: "task_activity",
        content: "[run_completed] Probe passed cleanly",
      });
      expect(
        store.journal.rebuildSessionIndex("task:only-activity")?.summary,
      ).toContain("Latest: [run_completed] Probe passed cleanly");

      // 3. L0 source_event_ids -> events.ts date join + cross-scope timestamp isolation
      addSession("conv:secret-proj", {
        scope: "project-secret",
        projectId: "secret",
        projectName: "SecretRepo",
        startedAt: Date.UTC(2025, 0, 2, 0, 0, 0),
      });
      const secretEv = say(
        "conv:secret-proj",
        Date.UTC(2025, 0, 2, 0, 0, 0),
        "secret event on 2025-01-02",
        "user",
      );
      store.cache.setHotCache("project-setsuna", {
        key: "design_lint",
        value: "Always run pnpm lint:client",
        sourceEventIds: [legacyEv, secretEv],
        now: Date.UTC(2026, 11, 25, 12, 0, 0),
      });
      const overview = store.directory.overview(["project-setsuna"]);
      expect(overview.hotCache[0]?.projectName).toBe("Setsuna");
      expect(overview.hotCache[0]?.sourceDate).toBe("2026-11-05");

      // 4. formatPromptNote task_id deduplication, readable date + projectName, and whole-line budget
      const dec25 = Date.UTC(2026, 11, 25, 8, 0, 0);
      for (let i = 1; i <= 8; i += 1) {
        const taskId = `dedup-t${i}`;
        const ts = dec25 + i * 10_000;
        addSession(`conv:exec-${i}`, {
          conversationId: `exec-${i}`,
          taskId,
          title: `Task #${100 + i} execution`,
          kind: "task",
          startedAt: ts,
        });
        say(`conv:exec-${i}`, ts + 1000, `Execute task ${i}`, "user");
        say(`conv:exec-${i}`, ts + 2000, `Completed task ${i} cleanly`);
        store.journal.rebuildSessionIndex(`conv:exec-${i}`);

        addSession(`task:${taskId}`, {
          taskId,
          title: `Task #${100 + i} execution`,
          kind: "task",
          startedAt: ts,
        });
        addEvent({
          sessionId: `task:${taskId}`,
          ts: ts + 2500,
          role: "user",
          kind: "task_activity",
          content: `[Task #${100 + i}]\nTask brief ${i}`,
        });
        if (i === 8) {
          addEvent({
            sessionId: `task:${taskId}`,
            ts: ts + 3000,
            role: "user",
            kind: "task_activity",
            content: "[comment] Extra review note on task 8",
          });
        }
        store.journal.rebuildSessionIndex(`task:${taskId}`);
      }

      const promptNote = store.directory.formatPromptNote([
        "personal",
        "project-setsuna",
      ]);
      expect(promptNote).toContain("Anchor relative dates");
      expect(promptNote).toContain(
        "never apply another project's conventions without checking current workspace files",
      );
      expect(promptNote).toContain(
        "- [project: Setsuna] design_lint: Always run pnpm lint:client (source date: 2026-11-05",
      );
      for (let i = 1; i <= 8; i += 1) {
        expect(promptNote).toContain(
          `[2026-12-25 | project: Setsuna] conv:exec-${i} [seq 1..2]`,
        );
      }
      expect(promptNote).not.toContain("task:dedup-t1 [seq 1..1]");
      expect(promptNote).toContain("(+ task:dedup-t8 [seq 1..2])");

      const insideTask1Note = store.directory.formatPromptNote(
        ["project-setsuna"],
        {
          excludeSessionId: "conv:exec-1",
        },
      );
      expect(insideTask1Note).not.toContain("conv:exec-1");
      expect(insideTask1Note).not.toContain("task:dedup-t1");
      const insideTask8Note = store.directory.formatPromptNote(
        ["project-setsuna"],
        {
          excludeSessionId: "conv:exec-8",
        },
      );
      expect(insideTask8Note).not.toContain("conv:exec-8");
      expect(insideTask8Note).toContain("task:dedup-t8 [seq 1..2]");

      for (let i = 1; i <= 10; i += 1) {
        store.cache.setHotCache("project-setsuna", {
          key: `bulky_key_${i}`,
          value: `${"segment_".repeat(45)}LINE_TAIL_OK_${i}`,
          now: dec25 + i,
        });
      }
      const budgetedNote = store.directory.formatPromptNote([
        "project-setsuna",
      ]);
      expect(budgetedNote.length).toBeLessThanOrEqual(4000);
      const noteLines = budgetedNote.split("\n");
      for (const line of noteLines) {
        if (line.startsWith("- [project: Setsuna] bulky_key_")) {
          expect(line).toMatch(/LINE_TAIL_OK_\d+ \(recorded: 2026-12-25\)$/u);
        }
      }
      expect(noteLines.at(-1)).not.toBe(
        "L1 Session index (use memory_search / memory_read / memory_query for exact L2 logs):",
      );

      // 5. Pure FTS5 multi-word OR fallback (stopword filtering + coverage + BM25 + recency + CJK)
      addSession("conv:fts-or", {
        conversationId: "fts-or",
        title: "FTS OR ranking",
        startedAt: dec25,
      });
      const evOneTerm = say(
        "conv:fts-or",
        dec25 - 60 * 86_400_000,
        "zephyr module initialized cleanly",
      );
      const evTwoTermsOld = say(
        "conv:fts-or",
        dec25 - 45 * 86_400_000,
        "zephyr queue hit throttle limit under load",
      );
      const evTwoTermsNew = say(
        "conv:fts-or",
        dec25 - 86_400_000,
        "zephyr retry loop tuned throttle window",
      );
      const searchIds = (q: string) =>
        store.history
          .search(["project-setsuna"], q, {
            sessionId: "conv:fts-or",
            limit: 5,
          })
          .map((h) => h.eventId);

      const orHits = store.history.search(
        ["project-setsuna"],
        "how to inspect zephyr throttle nonexistent_token_xyz",
        { sessionId: "conv:fts-or", limit: 5 },
      );
      expect(orHits.map((h) => h.eventId)).toEqual([
        evTwoTermsNew,
        evTwoTermsOld,
        evOneTerm,
      ]);
      expect(orHits[0]?.projectName).toBe("Setsuna");

      const evExact = say(
        "conv:fts-or",
        dec25 - 90 * 86_400_000,
        "inspect zephyr throttle nonexistent_token_xyz full match",
      );
      expect(
        searchIds("inspect zephyr throttle nonexistent_token_xyz"),
      ).toEqual([evExact, evTwoTermsNew, evTwoTermsOld, evOneTerm]);

      const evCjkOne = say(
        "conv:fts-or",
        dec25 - 10_000,
        "记录一次连接池泄漏的现象",
        "user",
      );
      const evCjkTwo = say(
        "conv:fts-or",
        dec25 - 5000,
        "连接池泄漏的压测脚本已经整理好",
      );
      expect(searchIds("帮我查一下 连接池泄漏 压测脚本 火焰图快照")).toEqual([
        evCjkTwo,
        evCjkOne,
      ]);

      const evShortCjkOne = say(
        "conv:fts-or",
        dec25 - 4000,
        "仅讨论面板布局",
        "user",
      );
      const evShortCjkTwo = say(
        "conv:fts-or",
        dec25 - 2000,
        "已完成检索熔断与热缓存恢复逻辑",
      );
      expect(searchIds("面板 熔断 恢复")).toEqual([
        evShortCjkTwo,
        evShortCjkOne,
      ]);
      expect(
        searchIds("排查zephyr 的 throttle 与 nonexistent_token_xyz").slice(
          0,
          2,
        ),
      ).toEqual([evExact, evTwoTermsNew]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores invalidated and superseded L0 hot cache entries within authorized scope while preserving unique active key", async () => {
    const runtime = runtimeOf("claude", (turn) => {
      turn.say("ok");
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    const dirA = tempDir("yuki-restore-a-");
    const dirB = tempDir("yuki-restore-b-");
    const call = <K extends keyof ConversationResults>(
      action: K,
      args: Record<string, unknown>,
    ) => world.call<ConversationResults[K]>("conversations", action, args);
    try {
      expect(MEMORY_LOG_TOOL_INSTRUCTIONS).toContain("Time anchor rule:");
      expect(MEMORY_LOG_TOOL_INSTRUCTIONS).toContain("Cross-project rule:");
      expect(world.ops()).toContain("conversations.restoreMemoryCache");

      const agent = await world.agent("Ada", "claude");
      const { globalLeader } = await call("ensureGlobalLeader", {
        agentId: agent.id,
      });
      const home = { id: globalLeader.conversationId };
      await world.follow(`conversations.${home.id}`);
      await call("setMemory", { logIndexEnabled: true });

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
      const chatA = (await world.workerChat(projA.id, agent.id)).id;
      const chatB = (await world.workerChat(projB.id, agent.id)).id;

      const sent = await world.send({
        conversationId: chatA,
        text: "Project A unique marker orion_pipeline_77",
      });
      await world.settled(chatA, expectPresent(sent.replies[0]).id, "done");

      const leaderHits = await call("searchMemory", {
        conversationId: home.id,
        query: "orion_pipeline_77",
      });
      expect(leaderHits.hits[0]?.projectName).toBe(projA.name);
      await world.call("projects", "update", {
        projectId: projA.id,
        name: "AlphaRenamed",
      });
      const renamedHits = await call("searchMemory", {
        conversationId: home.id,
        query: "orion_pipeline_77",
      });
      expect(renamedHits.hits[0]?.projectName).toBe("AlphaRenamed");

      const { entry: v1 } = await call("setMemoryCache", {
        conversationId: chatA,
        key: "merge_policy",
        value: "Use squash merge",
        sourceEventIds: [expectPresent(leaderHits.hits[0]).eventId],
      });
      const { entry: v2 } = await call("setMemoryCache", {
        conversationId: chatA,
        key: "merge_policy",
        value: "Use rebase merge",
      });
      const { entry: v3 } = await call("setMemoryCache", {
        conversationId: chatA,
        key: "test_cmd",
        value: "pnpm test:client --release",
      });
      await call("invalidateMemoryCache", { conversationId: chatA, id: v3.id });

      expect(
        await call("restoreMemoryCache", { conversationId: chatB, id: v1.id }),
      ).toEqual({ restored: false, entry: null });
      expect(
        await call("restoreMemoryCache", { conversationId: chatA, id: v2.id }),
      ).toEqual({ restored: false, entry: null });

      const restoredV1 = await call("restoreMemoryCache", {
        conversationId: chatA,
        id: v1.id,
      });
      expect(restoredV1.restored).toBe(true);
      expect(restoredV1.entry).toMatchObject({
        id: v1.id,
        status: "active",
        supersededBy: null,
        projectName: "AlphaRenamed",
      });

      const restoredV3 = await call("restoreMemoryCache", {
        conversationId: chatA,
        id: v3.id,
      });
      expect(restoredV3.restored).toBe(true);
      expect(restoredV3.entry?.status).toBe("active");

      const { entries } = await call("listMemoryCache", {
        conversationId: chatA,
        includeInactive: true,
      });
      expect(
        entries
          .filter((e) => e.key === "merge_policy" && e.status === "active")
          .map((e) => e.id),
      ).toEqual([v1.id]);
      expect(entries.find((e) => e.id === v2.id)).toMatchObject({
        status: "superseded",
        supersededBy: v1.id,
      });
      expect(entries.find((e) => e.id === v3.id)?.status).toBe("active");

      const outsider = await world.freeChat("Bob", "claude");
      await expect(
        call("restoreMemoryCache", {
          conversationId: outsider.conversation.id,
          id: v1.id,
        }),
      ).rejects.toThrow(/Leader or project chat/iu);
    } finally {
      await world.stop();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  }, 30_000);

  it("supports Settings Memory Document Browser (memory.*) with strict scope isolation, storage overview, note lifecycle, long-term reads while disabled, and paginated session transcripts", async () => {
    const dirs = ["a", "b", "arch", "del"].map((k) =>
      tempDir(`yuki-mem-browser-${k}-`),
    );
    const [dirA, dirB, dirArch, dirDel] = dirs as [
      string,
      string,
      string,
      string,
    ];
    const runtime = runtimeOf("claude", (turn) => {
      if (turn.input.startsWith("You are a memory processor.")) {
        const fact = turn.input.includes("alpha-long-term")
          ? "Alpha prefers strict types"
          : "User prefers concise Chinese answers";
        turn.say(`<observations>\n* ${fact}\n</observations>`);
      } else {
        turn.say(`ack: ${turn.input.slice(0, 40)}`);
      }
    });
    const world = await World.start({ runtimes: registryOf(runtime) });
    try {
      const mem = <A extends keyof MemoryResults>(
        action: A,
        args: Record<string, unknown> = {},
      ) => world.call<MemoryResults[A]>("memory", action, args);
      const sendDone = async (conversationId: string, text: string) => {
        const sent = await world.send({ conversationId, text });
        await world.settled(
          conversationId,
          expectPresent(sent.replies[0]).id,
          "done",
        );
      };

      expect(world.ops()).toEqual(
        expect.arrayContaining([
          "memory.overview",
          "memory.readScope",
          "memory.setNote",
          "memory.removeNote",
          "memory.restoreNote",
          "memory.readEvents",
          "memory.searchSessions",
          "memory.readSession",
        ]),
      );

      const agent = await world.agent("Ada", "claude");
      const { globalLeader } = await world.call<
        ConversationResults["ensureGlobalLeader"]
      >("conversations", "ensureGlobalLeader", { agentId: agent.id });
      const home = { id: globalLeader.conversationId };
      await world.follow(`conversations.${home.id}`);
      const privateChat = (await world.freeChat("Bob", "claude")).conversation;
      const mkProj = async (path: string, name: string) =>
        (
          await world.call<ProjectResults["create"]>("projects", "create", {
            path,
            name,
          })
        ).project;
      const [projA, projB, projArch, projDel] = await Promise.all([
        mkProj(dirA, "Alpha"),
        mkProj(dirB, "Beta"),
        mkProj(dirArch, "Archived"),
        mkProj(dirDel, "Deleted"),
      ]);
      await world.call("projects", "update", {
        projectId: projArch.id,
        archived: true,
      });
      await world.call("projects", "update", {
        projectId: projDel.id,
        archived: true,
      });
      await world.call("projects", "delete", { projectId: projDel.id });

      const scopeA = projectScope(projA.id);
      const scopeB = projectScope(projB.id);

      // Fresh overview does not create an empty memory-log.db and excludes archived/deleted/agent_home
      const emptyOv = await mem("overview");
      expect(emptyOv.dbPath.endsWith("memory-log.db")).toBe(true);
      expect(emptyOv.dbSizeBytes).toBe(0);
      expect(existsSync(emptyOv.dbPath)).toBe(false);
      expect(emptyOv.scopes.map((s) => s.scope)).toEqual([
        PERSONAL,
        scopeA,
        scopeB,
      ]);

      for (const bad of [
        projectScope(projArch.id),
        projectScope(projDel.id),
        projectScope(privateChat.projectId),
        "project-missing",
        `conv:${home.id}`,
        "task:123",
      ]) {
        await expect(mem("readScope", { scope: bad })).rejects.toThrow(
          /personal memory or an active project/iu,
        );
      }
      await expect(mem("readScope", { scope: "" })).rejects.toThrow(
        /needs scope/iu,
      );

      // Record real chats under Mastra + SQLite, then disable Mastra to verify offline long-term reads
      await world.call("conversations", "setMemory", {
        enabled: true,
        provider: "mastra",
        agentId: agent.id,
        logIndexEnabled: true,
      });
      const chatA = (await world.workerChat(projA.id, agent.id)).id;
      world.host.store.run(
        "UPDATE conversation SET main = 1 WHERE id = ?",
        chatA,
      );
      await sendDone(home.id, "Personal preference marker: nebula_home_42");
      await sendDone(chatA, "alpha-long-term: zenith_alpha_99 deploy rule");
      await sendDone(chatA, "Second alpha turn with extra context");
      await sendDone(privateChat.id, "Private secret chat should never appear");
      while (world.host.product.memory.view().pending > 0) {
        await world.host.product.memory.flush();
      }
      await world.call("conversations", "setMemory", { enabled: false });

      const personalData = await mem("readScope", { scope: PERSONAL });
      const alphaData = await mem("readScope", { scope: scopeA });
      expect(personalData.longTerm?.enabled).toBe(false);
      expect(personalData.longTerm?.text).toContain(
        "User prefers concise Chinese answers",
      );
      expect(personalData.longTerm?.text).not.toContain(
        "Alpha prefers strict types",
      );
      expect(alphaData.longTerm?.text).toContain("Alpha prefers strict types");
      expect(alphaData.longTerm?.text).not.toContain(
        "User prefers concise Chinese answers",
      );

      // Search & source evidence strictly isolated per scope
      const alphaHits = await mem("searchSessions", {
        scope: scopeA,
        query: "zenith_alpha_99",
      });
      expect(alphaHits.hits.length).toBeGreaterThan(0);
      expect(
        (
          await mem("searchSessions", {
            scope: scopeB,
            query: "zenith_alpha_99",
          })
        ).hits,
      ).toEqual([]);
      expect(
        (
          await mem("searchSessions", {
            scope: PERSONAL,
            query: "Private secret chat",
          })
        ).hits,
      ).toEqual([]);

      const alphaEvId = expectPresent(alphaHits.hits[0]).eventId;
      const { entry: alphaNote } = await mem("setNote", {
        scope: scopeA,
        key: "Deploy rule",
        value: "Always run CI before deploy",
        sourceEventIds: [alphaEvId],
      });
      await mem("setNote", {
        scope: PERSONAL,
        key: "Language",
        value: "Reply in Chinese",
      });
      expect(
        (await mem("readEvents", { scope: scopeA, eventIds: [alphaEvId] }))
          .events[0]?.text,
      ).toContain("zenith_alpha_99");
      expect(
        (await mem("readEvents", { scope: PERSONAL, eventIds: [alphaEvId] }))
          .events,
      ).toEqual([]);

      // Remove & restore lifecycle with cross-scope rejection
      expect(
        (await mem("removeNote", { scope: PERSONAL, id: alphaNote.id }))
          .removed,
      ).toBe(false);
      expect(
        (await mem("removeNote", { scope: scopeA, id: alphaNote.id })).removed,
      ).toBe(true);
      expect(
        (await mem("readScope", { scope: scopeA, includeInactive: false }))
          .entries,
      ).toEqual([]);
      expect(
        (await mem("readScope", { scope: scopeA, includeInactive: true }))
          .entries[0]?.status,
      ).toBe("invalidated");
      expect(
        (await mem("restoreNote", { scope: PERSONAL, id: alphaNote.id }))
          .restored,
      ).toBe(false);
      expect(
        (await mem("restoreNote", { scope: scopeA, id: alphaNote.id })).entry
          ?.status,
      ).toBe("active");

      // Paginated transcript + >16KB event_blobs slice reading + cross-scope refusal
      const sid = expectPresent(alphaData.sessions[0]).id;
      const hugeId = world.host.product.memoryLog.store().journal.appendEvent({
        sessionId: sid,
        ts: Date.now(),
        role: "tool",
        kind: "tool_result",
        toolName: "shell",
        content: `HUGE_BEGIN_${"x".repeat(20_000)}_HUGE_END`,
      });
      assert.isNumber(hugeId);
      const p1 = await mem("readSession", {
        scope: scopeA,
        sessionId: sid,
        fromSeq: 1,
        toSeq: 2,
      });
      expect(p1.events).toHaveLength(2);
      expect(p1.hasMore).toBe(true);
      const all = [...p1.events];
      for (let seq = p1.nextFromSeq; seq !== null; ) {
        const next = await mem("readSession", {
          scope: scopeA,
          sessionId: sid,
          fromSeq: seq,
          toSeq: seq + 49,
        });
        all.push(...next.events);
        seq = next.nextFromSeq;
      }
      expect(all.find((e) => e.id === hugeId)?.hasFullText).toBe(true);
      const slice = (
        await mem("readEvents", {
          scope: scopeA,
          eventIds: [hugeId],
          offset: 0,
          limit: 1000,
        })
      ).events[0];
      expect(slice?.text.startsWith("HUGE_BEGIN_")).toBe(true);
      expect(slice?.hasMore).toBe(true);
      await expect(
        mem("readSession", { scope: scopeB, sessionId: sid }),
      ).rejects.toThrow(/Session not found/iu);

      const ov = await mem("overview");
      expect(ov.dbSizeBytes).toBeGreaterThan(0);
      expect(ov.longTermDbPath?.endsWith("leader-memory.db")).toBe(true);
      expect(ov.longTermDbSizeBytes).toBeGreaterThan(0);
      expect(ov.totalNotes).toBe(2);
      expect(ov.totalSessions).toBeGreaterThanOrEqual(2);
      expect(ov.scopes.find((s) => s.scope === scopeA)?.notesCount).toBe(1);
    } finally {
      await world.stop();
      for (const dir of dirs) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 30_000);
});
