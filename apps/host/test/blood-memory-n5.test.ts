/*
 * Wave 4 Track 5 (T08 / N5): Real Host `MemoryLogPlugin` production wiring to compiled
 * native Blood `yuki-server memory-serve` (`native/server/memory_serve.blood` + `memory_engine.blood`).
 *
 * Proves end-to-end against real migrated temporary SQLite databases (never touching `~/.yuki`):
 * 1. Cross-project zero leakage, Global Leader `free` vs ordinary `free`, `swarm_id`, `workspace_task_id`,
 *    and individually archived task hiding.
 * 2. Rolled-back Host DB turn triggers 0 indexing; committed entries index once; full replay produces
 *    0 duplicates; `session.remote_seq` is NEVER modified (`host_db` enforced `PRAGMA query_only = ON`).
 * 3. ADR-0010 pre-storage redaction (including Postmortem 150 multiline & Postmortem 157 ECMAScript
 *    whitespace secrets and >16KB cold text) leaves 0 plaintext secrets in L2 / FTS5 / cold text / L1 / L0.
 * 4. Poisoning legacy TS `sync`/`precheck`/`formatPromptNote`/`MemoryLogSource` paths proves 100%
 *    execution through compiled Blood with zero dual writable state.
 */
import { chmodSync, existsSync, linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { MemoryLogSource } from "../src/memory/log-source";
import { HostPluginManager } from "../src/plugins";
import {
  type BloodMemoryBackendConfig,
  BloodMemoryClient,
  MemoryLogPlugin,
  MemoryLogStore,
  resolveBloodMemoryBackend,
} from "../src/plugins/memory-log";
import { MemoryDirectory } from "../src/plugins/memory-log/directory";

const PERSONAL = "personal";
const projectScope = (id: string): string => `project-${id}`;

const repoRoot = resolve(import.meta.dirname, "..", "..", "..");
const migrations = loadMigrations(
  join(import.meta.dirname, "../src/migrations"),
);

function resolveTestBloodBin(): string {
  const testBin = process.env.YUKI_TEST_SERVER_BIN?.trim();
  if (testBin !== undefined && testBin !== "") {
    return testBin;
  }
  const envBin = process.env.YUKI_BLOOD_SERVER_BIN?.trim();
  if (envBin !== undefined && envBin !== "") {
    return envBin;
  }
  return join(
    repoRoot,
    "native",
    "server",
    "dist",
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
}

const bloodServerBin = resolveTestBloodBin();

const requireBloodBin = process.env.YUKI_REQUIRE_BLOOD_BIN === "1";
const hasBloodBin = process.platform !== "win32" && existsSync(bloodServerBin);
const skipBloodSuite =
  process.platform === "win32" || (!requireBloodBin && !hasBloodBin);

function poisonLegacyTsPath(): never {
  throw new Error("POISONED_LEGACY_TS_PATH_MUST_NOT_RUN");
}

function readNumberColumn(row: unknown, key: string): number {
  if (typeof row !== "object" || row === null || !(key in row)) {
    throw new TypeError(`missing numeric column "${key}"`);
  }
  const value: unknown = Reflect.get(row, key);
  if (typeof value !== "number") {
    throw new TypeError(`column "${key}" is not a number`);
  }
  return value;
}

function readStringColumns(rows: readonly unknown[], key: string): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (typeof row === "object" && row !== null && key in row) {
      const value: unknown = Reflect.get(row, key);
      if (typeof value === "string") {
        out.push(value);
      }
    }
  }
  return out;
}

interface TempFixture {
  readonly dir: string;
  readonly hostDbPath: string;
  readonly memoryDbPath: string;
  readonly hostDb: DatabaseSync;
  readonly manager: HostPluginManager;
  readonly warnings: string[];
  cleanup(): Promise<void>;
}

function createMigratedHostFixture(prefix: string): TempFixture {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const hostDbPath = join(dir, "yuki.sqlite");
  const memoryDbPath = join(dir, "memory-log.db");
  const hostDb = openDatabase(hostDbPath);
  applyMigrations(hostDb, migrations);

  // Seed a primary machine and agent required by foreign keys in migrated schema.
  hostDb.exec(`
    INSERT INTO machine (id, kind, name, created_at)
      VALUES ('m-primary', 'primary', 'Primary', 1700000000000);
    INSERT INTO agent (id, name, runtime, created_at, updated_at)
      VALUES ('agent-1', 'Yuki', 'acp.mock', 1700000000000, 1700000000000);
  `);

  const warnings: string[] = [];
  const manager = new HostPluginManager({
    dataDir: dir,
    warn: (line) => {
      warnings.push(line);
    },
  });

  return {
    dir,
    hostDbPath,
    memoryDbPath,
    hostDb,
    manager,
    warnings,
    async cleanup(): Promise<void> {
      await manager.stop();
      hostDb.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function registerMemoryPlugin(
  fx: TempFixture,
  blood: BloodMemoryBackendConfig,
): MemoryLogPlugin {
  const plugin = new MemoryLogPlugin({
    dataDir: fx.dir,
    source: new MemoryLogSource(fx.hostDb),
    warn: (line) => {
      fx.warnings.push(line);
    },
    resolvers: {
      conversationScope: poisonLegacyTsPath,
      taskScope: poisonLegacyTsPath,
    },
    blood,
  });
  fx.manager.register(plugin);
  return plugin;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("resolveBloodMemoryBackend fallback semantics", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects a Host DB alias even when auto falls back to TS", async () => {
    const fx = createMigratedHostFixture("yuki-n5-auto-alias-");
    try {
      fx.hostDb.exec("PRAGMA journal_mode = DELETE");
      linkSync(fx.hostDbPath, fx.memoryDbPath);
      const plugin = registerMemoryPlugin(fx, {
        backend: "auto",
        binPath: join(fx.dir, "missing-server"),
      });
      expect.soft(() => plugin.listCache([PERSONAL])).toThrow(/Host SQLite/u);
      expect(
        fx.hostDb
          .prepare("SELECT name FROM sqlite_master WHERE name = 'hot_cache'")
          .all(),
      ).toEqual([]);
      await expect(fx.manager.enable(plugin.id)).rejects.toThrow(
        /Host SQLite/u,
      );
      expect(plugin.active).toBe(false);
    } finally {
      await fx.cleanup();
    }
  });

  it("preserves TS fallback when backend is default/auto with missing binary, and rejects explicit blood without binary", () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-n5-resolve-"));
    try {
      vi.stubEnv("YUKI_MEMORY_BACKEND", "");
      vi.stubEnv("YUKI_TEST_SERVER_BIN", "");
      vi.stubEnv("YUKI_BLOOD_SERVER_BIN", "");

      expect(resolveBloodMemoryBackend(dir)).toEqual({ kind: "ts" });
      expect(
        resolveBloodMemoryBackend(dir, {
          backend: "auto",
          binPath: join(dir, "nonexistent-yuki-server"),
        }),
      ).toEqual({ kind: "ts" });

      if (process.platform !== "win32") {
        expect(() =>
          resolveBloodMemoryBackend(dir, {
            backend: "blood",
            binPath: join(dir, "nonexistent-yuki-server"),
          }),
        ).toThrow(/Blood memory server binary not found/u);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(skipBloodSuite)(
  "Wave 4 T08 / N5: Real Host MemoryLogPlugin wired to compiled Blood yuki-server memory-serve",
  () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });

    it("enforces zero cross-project leakage, Global Leader free vs ordinary free & swarm_id parity, and hides individually archived tasks", async () => {
      expect(
        hasBloodBin,
        `compiled yuki-server required at ${bloodServerBin}`,
      ).toBe(true);
      const fx = createMigratedHostFixture("yuki-n5-scope-");
      let leaderConvId: string | null = "conv-leader";
      try {
        fx.hostDb.exec(`
          INSERT INTO project (id, project_mode, machine_id, name, kind, created_at, updated_at) VALUES
            ('home-1', 'local', 'm-primary', 'Agent Home', 'agent_home', 1700000000000, 1700000000000),
            ('proj-a', 'git', NULL, 'Alpha', 'project', 1700000000000, 1700000000000),
            ('proj-b', 'git', NULL, 'Beta',  'project', 1700000000000, 1700000000000);

          INSERT INTO task (id, project_id, title, status, archived_at, created_at, updated_at) VALUES
            ('task-live', 'proj-a', 'Live Alpha Task', 'in_progress', NULL, 1700000000000, 1700000000000),
            ('task-arch', 'proj-a', 'Archived Alpha Task', 'done', 1700000005000, 1700000000000, 1700000005000);

          INSERT INTO conversation (id, project_id, kind, name, scope, task_id, swarm_id, workspace_task_id, created_at, updated_at) VALUES
            ('conv-leader',    'home-1', 'group', 'Global Leader', 'free',    NULL,        NULL,      NULL,        1700000000000, 1700000000000),
            ('conv-a',         'proj-a', 'group', 'Alpha Chat',    'project', NULL,        NULL,      NULL,        1700000000000, 1700000000000),
            ('conv-b',         'proj-b', 'group', 'Beta Chat',     'project', NULL,        NULL,      NULL,        1700000000000, 1700000000000),
            ('conv-free',      'proj-a', 'group', 'Ordinary Free', 'free',    NULL,        NULL,      NULL,        1700000000000, 1700000000000),
            ('conv-swarm',     'proj-a', 'group', 'Swarm Worker',  'project', NULL,        'swarm-1', NULL,        1700000000000, 1700000000000),
            ('conv-ws-tmp',    'proj-a', 'group', 'Task Temp WS',  'free',    NULL,        NULL,      'task-live', 1700000000000, 1700000000000),
            ('conv-task-live', 'proj-a', 'group', 'Exec Live',     'task',    'task-live', NULL,      NULL,        1700000000000, 1700000000000),
            ('conv-task-arch', 'proj-a', 'group', 'Exec Archived', 'task',    'task-arch', NULL,      NULL,        1700000000000, 1700000000000);

          INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, purpose, remote_seq, created_at, updated_at) VALUES
            ('rt-leader',    'agent-1', 'conv-leader',    'acp.mock', '.', 'chat', 11, 1700000000000, 1700000000000),
            ('rt-a',         'agent-1', 'conv-a',         'acp.mock', '.', 'chat', 12, 1700000000000, 1700000000000),
            ('rt-b',         'agent-1', 'conv-b',         'acp.mock', '.', 'chat', 13, 1700000000000, 1700000000000),
            ('rt-free',      'agent-1', 'conv-free',      'acp.mock', '.', 'chat', 14, 1700000000000, 1700000000000),
            ('rt-swarm',     'agent-1', 'conv-swarm',     'acp.mock', '.', 'chat', 15, 1700000000000, 1700000000000),
            ('rt-ws-tmp',    'agent-1', 'conv-ws-tmp',    'acp.mock', '.', 'chat', 16, 1700000000000, 1700000000000),
            ('rt-task-live', 'agent-1', 'conv-task-live', 'acp.mock', '.', 'task', 17, 1700000000000, 1700000000000),
            ('rt-task-arch', 'agent-1', 'conv-task-arch', 'acp.mock', '.', 'task', 18, 1700000000000, 1700000000000);

          INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES
            ('rt-leader',    1, 'e-l1', '{"role":"user","text":"LeaderPref_Personal99 prefer concise summaries"}', 1700000010000),
            ('rt-a',         1, 'e-a1', '{"role":"user","text":"Alpha NebulaShard_N5 incident #450 fixed p1.cn"}', 1700000011000),
            ('rt-b',         1, 'e-b1', '{"role":"user","text":"Beta NebulaShard_N5 rollout TASK-901 isolated"}', 1700000012000),
            ('rt-free',      1, 'e-f1', '{"role":"user","text":"FreeLeak_093 NebulaShard_N5 must stay hidden"}', 1700000013000),
            ('rt-swarm',     1, 'e-s1', '{"role":"user","text":"SwarmLeak_142 NebulaShard_N5 worker scratch"}', 1700000014000),
            ('rt-ws-tmp',    1, 'e-w1', '{"role":"user","text":"WorkspaceTmpLeak_142 temporary scratch"}', 1700000015000),
            ('rt-task-live', 1, 'e-t1', '{"role":"toolResult","toolName":"run_cmd","content":[{"type":"text","text":"LiveTaskToken_A1 passed"}]}', 1700000016000),
            ('rt-task-arch', 1, 'e-t2', '{"role":"toolResult","toolName":"run_cmd","content":[{"type":"text","text":"ArchivedTaskLeak_142 hidden"}]}', 1700000017000);
        `);

        const plugin = new MemoryLogPlugin({
          dataDir: fx.dir,
          source: new MemoryLogSource(fx.hostDb),
          warn: (line) => {
            fx.warnings.push(line);
          },
          resolvers: {
            conversationScope: () => {
              throw new Error("TS resolvers must not run in Blood mode");
            },
            taskScope: () => {
              throw new Error("TS resolvers must not run in Blood mode");
            },
          },
          blood: {
            backend: "blood",
            binPath: bloodServerBin,
            hostDbPath: fx.hostDbPath,
            memoryDbPath: fx.memoryDbPath,
            globalLeaderConvId: () => leaderConvId,
          },
        });
        fx.manager.register(plugin);
        await fx.manager.enable(plugin.id);

        expect(plugin.backend).toBe("blood");
        const childPid = plugin.bloodPid;
        expect(childPid).toBeTypeOf("number");

        const st = await plugin.statusAsync();
        expect(st.backend).toBe("blood");
        if (st.backend === "blood") {
          expect(st.hostReadOnly).toBe(true);
          // Exactly 4 visible entries: conv-leader, conv-a, conv-b, conv-task-live.
          // Excluded: conv-free (PM 093), conv-swarm (PM 142), conv-ws-tmp (PM 142), conv-task-arch (PM 142).
          expect(st.counts.events).toBe(4);
        }

        // Same-named data `NebulaShard_N5` in Project A vs Project B -> zero cross-project leakage.
        const hitsA = await plugin.precheckAsync(
          [projectScope("proj-a")],
          "check NebulaShard_N5 details",
        );
        expect(hitsA.clues).toHaveLength(1);
        expect(hitsA.clues[0]?.scope).toBe(projectScope("proj-a"));
        expect(hitsA.clues[0]?.snippet).toContain("Alpha NebulaShard_N5");
        expect(hitsA.text).not.toContain("Beta NebulaShard_N5");

        const hitsB = await plugin.precheckAsync(
          [projectScope("proj-b")],
          "check NebulaShard_N5 details",
        );
        expect(hitsB.clues).toHaveLength(1);
        expect(hitsB.clues[0]?.scope).toBe(projectScope("proj-b"));
        expect(hitsB.clues[0]?.snippet).toContain("Beta NebulaShard_N5");
        expect(hitsB.text).not.toContain("Alpha NebulaShard_N5");

        // Cross-project lookup from Project B targeting Project A + Personal terms -> 0 leaks.
        const cross = await plugin.precheckAsync(
          [projectScope("proj-b")],
          "remember #450 LiveTaskToken_A1 LeaderPref_Personal99",
        );
        expect(cross.clues).toHaveLength(0);

        // Global Leader (`scope = 'free'` in `agent_home`) resolves to `personal` and searches across personal + projects.
        const leaderPersonal = await plugin.precheckAsync(
          [PERSONAL, projectScope("proj-a"), projectScope("proj-b")],
          "check LeaderPref_Personal99",
        );
        expect(leaderPersonal.clues).toHaveLength(1);
        expect(leaderPersonal.clues[0]?.scope).toBe(PERSONAL);

        // Global Leader mandatory ID `#450` isolates Alpha's entry over Beta's.
        const leaderMandatory = await plugin.precheckAsync(
          [PERSONAL, projectScope("proj-a"), projectScope("proj-b")],
          "remember NebulaShard_N5 #450",
        );
        expect(leaderMandatory.clues).toHaveLength(1);
        expect(leaderMandatory.clues[0]?.scope).toBe(projectScope("proj-a"));

        // Ordinary free, swarm_id, workspace_task_id, and individually archived task must never be indexed or recalled.
        for (const forbidden of [
          "FreeLeak_093",
          "SwarmLeak_142",
          "WorkspaceTmpLeak_142",
          "ArchivedTaskLeak_142",
        ]) {
          const leak = await plugin.precheckAsync(
            [PERSONAL, projectScope("proj-a"), projectScope("proj-b")],
            `remember ${forbidden}`,
          );
          expect(leak.clues, `must not recall ${forbidden}`).toHaveLength(0);
        }

        // Live task execution session is visible before archiving...
        const liveBefore = await plugin.precheckAsync(
          [projectScope("proj-a")],
          "check LiveTaskToken_A1",
        );
        expect(liveBefore.clues).toHaveLength(1);
        const liveFirst = liveBefore.clues[0];
        expect(liveFirst).toBeDefined();
        if (liveFirst === undefined) {
          return;
        }
        const liveEventId = liveFirst.eventId;
        expect(
          await plugin.readEventTextAsync(
            [projectScope("proj-a")],
            liveEventId,
          ),
        ).toContain("LiveTaskToken_A1");
        expect(
          await plugin.readEventTextAsync(
            [projectScope("proj-b")],
            liveEventId,
          ),
        ).toBeNull();

        // ...and becomes immediately hidden once the task is individually archived (project remains active).
        fx.hostDb.exec(
          "UPDATE task SET archived_at = 1700000099000 WHERE id = 'task-live';",
        );
        // Callers need not schedule a sync between revocation and a read.
        expect(
          await plugin.readEventTextAsync(
            [projectScope("proj-a")],
            liveEventId,
          ),
        ).toBeNull();
        const liveAfter = await plugin.precheckAsync(
          [projectScope("proj-a")],
          "check LiveTaskToken_A1",
        );
        expect(liveAfter.clues).toHaveLength(0);
        expect(
          await plugin.readEventTextAsync(
            [projectScope("proj-a")],
            liveEventId,
          ),
        ).toBeNull();

        // If Global Leader changes away from conv-leader, its free chat is no longer personal.
        leaderConvId = null;
        const afterUnbind = await plugin.precheckAsync(
          [PERSONAL],
          "check LeaderPref_Personal99",
        );
        expect(afterUnbind.clues).toHaveLength(0);

        await fx.manager.disable(plugin.id);
        expect(plugin.bloodPid).toBeNull();
        if (childPid !== null) {
          expect(isProcessAlive(childPid)).toBe(false);
        }
      } finally {
        await fx.cleanup();
      }
    }, 25_000);

    it("triggers 0 indexing on rolled-back Host DB turns, indexes committed entries once, deduplicates full replay, and NEVER writes session.remote_seq", async () => {
      expect(
        hasBloodBin,
        `compiled yuki-server required at ${bloodServerBin}`,
      ).toBe(true);
      const fx = createMigratedHostFixture("yuki-n5-tx-");
      try {
        fx.hostDb.exec(`
          INSERT INTO project (id, project_mode, machine_id, name, kind, created_at, updated_at)
            VALUES ('proj-a', 'git', NULL, 'Alpha', 'project', 1700000000000, 1700000000000);
          INSERT INTO conversation (id, project_id, kind, name, scope, created_at, updated_at)
            VALUES ('conv-a', 'proj-a', 'group', 'Alpha Chat', 'project', 1700000000000, 1700000000000);
          INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, purpose, remote_seq, created_at, updated_at)
            VALUES ('rt-a', 'agent-1', 'conv-a', 'acp.mock', '.', 'chat', 77, 1700000000000, 1700000000000);
        `);

        const plugin = new MemoryLogPlugin({
          dataDir: fx.dir,
          source: new MemoryLogSource(fx.hostDb),
          warn: (line) => {
            fx.warnings.push(line);
          },
          resolvers: {
            conversationScope: () => {
              throw new Error("TS resolvers must not run in Blood mode");
            },
            taskScope: () => {
              throw new Error("TS resolvers must not run in Blood mode");
            },
          },
          blood: {
            backend: "blood",
            binPath: bloodServerBin,
            hostDbPath: fx.hostDbPath,
            memoryDbPath: fx.memoryDbPath,
          },
        });
        fx.manager.register(plugin);
        await fx.manager.enable(plugin.id);

        // 1. Uncommitted Host DB turn + rollback -> 0 indexed, cursor stays 0, remote_seq intact.
        fx.hostDb.exec("BEGIN IMMEDIATE;");
        fx.hostDb.exec(`
          INSERT INTO session_entry (session_id, seq, entry_id, message, created_at)
            VALUES ('rt-a', 1, 'e-rb', '{"role":"user","text":"RolledBackGhost_N5 must not index"}', 1700000010000);
          UPDATE session SET remote_seq = 999 WHERE id = 'rt-a';
        `);
        const whileOpen = await plugin.syncStrictAsync();
        expect(whileOpen.syncedEvents).toBe(0);
        expect(whileOpen.cursorRowid).toBe(0);

        fx.hostDb.exec("ROLLBACK;");
        const afterRollback = await plugin.syncStrictAsync();
        expect(afterRollback.syncedEvents).toBe(0);
        expect(afterRollback.cursorRowid).toBe(0);
        const ghostCheck = await plugin.precheckAsync(
          [projectScope("proj-a")],
          "RolledBackGhost_N5",
        );
        expect(ghostCheck.clues).toHaveLength(0);

        const remoteSeqAfterRollback = readNumberColumn(
          fx.hostDb
            .prepare("SELECT remote_seq FROM session WHERE id = 'rt-a'")
            .get(),
          "remote_seq",
        );
        expect(remoteSeqAfterRollback).toBe(77);

        // 2. Committed entries index exactly once.
        fx.hostDb.exec(`
          BEGIN IMMEDIATE;
          INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES
            ('rt-a', 1, 'e-c1', '{"role":"user","text":"CommittedTurn_N5A alpha release"}', 1700000020000),
            ('rt-a', 2, 'e-c2', '{"role":"assistant","text":"CommittedTurn_N5B confirmed"}', 1700000021000);
          COMMIT;
        `);
        const firstCommit = await plugin.syncStrictAsync();
        expect(firstCommit.syncedEvents).toBe(2);
        expect(firstCommit.cursorRowid).toBe(2);

        // 3. Immediate repeat sync -> 0 new events, 0 duplicates.
        const repeatSync = await plugin.syncStrictAsync();
        expect(repeatSync.syncedEvents).toBe(0);
        expect(repeatSync.skippedDuplicates).toBe(0);

        // 4. Full cursor rewind replay -> 0 new events, 2 skipped duplicates, FTS5 counts stay at 2.
        const rawMem = new DatabaseSync(fx.memoryDbPath);
        try {
          rawMem.exec(
            "UPDATE memory_cursor SET last_rowid = 0, last_token = '' WHERE source_name = 'session_entry';",
          );
        } finally {
          rawMem.close();
        }
        const replayed = await plugin.syncStrictAsync();
        expect(replayed.syncedEvents).toBe(0);
        expect(replayed.skippedDuplicates).toBe(2);

        const st = await plugin.statusAsync();
        expect(st.backend).toBe("blood");
        if (st.backend === "blood") {
          expect(st.hostReadOnly).toBe(true);
          expect(st.counts.events).toBe(2);
          expect(st.counts.ftsU61).toBe(2);
          expect(st.counts.ftsTri).toBe(2);
        }

        // Verify `session.remote_seq` was NEVER modified.
        const remoteSeqFinal = readNumberColumn(
          fx.hostDb
            .prepare("SELECT remote_seq FROM session WHERE id = 'rt-a'")
            .get(),
          "remote_seq",
        );
        expect(remoteSeqFinal).toBe(77);
      } finally {
        await fx.cleanup();
      }
    }, 25_000);

    it("enforces ADR-0010 pre-storage redaction (including multiline & ECMAScript whitespace secrets) across L2, FTS5, cold text, L1, and L0", async () => {
      expect(
        hasBloodBin,
        `compiled yuki-server required at ${bloodServerBin}`,
      ).toBe(true);
      const fx = createMigratedHostFixture("yuki-n5-redact-");
      try {
        fx.hostDb.exec(`
          INSERT INTO project (id, project_mode, machine_id, name, kind, created_at, updated_at)
            VALUES ('proj-r', 'git', NULL, 'RedactProj', 'project', 1700000000000, 1700000000000);
          INSERT INTO conversation (id, project_id, kind, name, scope, created_at, updated_at)
            VALUES ('conv-r', 'proj-r', 'group', 'Redact Chat', 'project', 1700000000000, 1700000000000);
          INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, purpose, remote_seq, created_at, updated_at)
            VALUES ('rt-r', 'agent-1', 'conv-r', 'acp.mock', '.', 'chat', 5, 1700000000000, 1700000000000);
        `);

        const secrets = [
          "PlainInlineSecret_A1",
          "PlainMultilineSecret_B2",
          "PlainUnicodeWsSecret_C3",
          "eyJ_PlainBearerSecret_D4_TokenVal",
          "PlainUrlPass_E5",
          "PlainLongTailSecret_F6",
          "PlainHotCacheSecret_G7",
          "PlainHotCacheZh_H8",
        ];

        const msg1 = JSON.stringify({
          role: "toolResult",
          toolName: "run_cmd",
          content: [
            {
              type: "text",
              text: [
                "RedactionAnchor_N5 audit:",
                "password=PlainInlineSecret_A1",
                "password:\nPlainMultilineSecret_B2",
                "密码\u3000：\u00A0PlainUnicodeWsSecret_C3",
                "Authorization: Bearer\u00A0eyJ_PlainBearerSecret_D4_TokenVal",
                "url=https://deploy:PlainUrlPass_E5@db.internal/app",
              ].join("\n"),
            },
          ],
        });

        const longBody = `LongTailMarker_N5 ${"x".repeat(16_400)}\n密码\u3000：PlainLongTailSecret_F6 tail_safe_marker`;
        const msg2 = JSON.stringify({
          role: "toolResult",
          toolName: "read_file",
          content: [{ type: "text", text: longBody }],
        });

        const ins = fx.hostDb.prepare(
          "INSERT INTO session_entry (session_id, seq, entry_id, message, created_at) VALUES (?, ?, ?, ?, ?)",
        );
        ins.run("rt-r", 1, "e-red-1", msg1, 1_700_000_010_000);
        ins.run("rt-r", 2, "e-red-2", msg2, 1_700_000_011_000);

        const plugin = new MemoryLogPlugin({
          dataDir: fx.dir,
          source: new MemoryLogSource(fx.hostDb),
          warn: (line) => {
            fx.warnings.push(line);
          },
          resolvers: {
            conversationScope: () => {
              throw new Error("TS resolvers must not run in Blood mode");
            },
            taskScope: () => {
              throw new Error("TS resolvers must not run in Blood mode");
            },
          },
          blood: {
            backend: "blood",
            binPath: bloodServerBin,
            hostDbPath: fx.hostDbPath,
            memoryDbPath: fx.memoryDbPath,
          },
        });
        fx.manager.register(plugin);
        await fx.manager.enable(plugin.id);

        const hc = await plugin.setHotCacheAsync(projectScope("proj-r"), {
          id: "hc-red-1",
          key: "deploy-cred",
          value:
            "api_key=PlainHotCacheSecret_G7 密码\u3000：PlainHotCacheZh_H8 safe_note",
          sourceEventIds: [1, -1, 0, 1.5],
          nowMs: 1_700_000_020_000,
        });
        expect(hc.sourceEventIds).toEqual([1]);
        expect(hc.value).toContain("[REDACTED]");
        expect(hc.value).toContain("safe_note");

        const pre = await plugin.precheckAsync(
          [projectScope("proj-r")],
          "check RedactionAnchor_N5",
        );
        expect(pre.clues).toHaveLength(1);
        expect(pre.text).toContain("RedactionAnchor_N5");
        expect(pre.text).toContain("[REDACTED]");

        const note = await plugin.promptNoteAsync(
          {
            scopes: [projectScope("proj-r")],
            writeScope: projectScope("proj-r"),
            role: "project_chat",
          },
          { precheck: { query: "RedactionAnchor_N5" } },
        );
        expect(note).toContain("L0 Hot cache:");
        expect(note).toContain("RedactionAnchor_N5");
        expect(note).toContain("[REDACTED]");

        // Full >16KB event text read via Blood must contain tail marker and 0 plaintext secrets.
        const longPre = await plugin.precheckAsync(
          [projectScope("proj-r")],
          "check LongTailMarker_N5",
        );
        expect(longPre.clues).toHaveLength(1);
        const longFirst = longPre.clues[0];
        expect(longFirst).toBeDefined();
        if (longFirst === undefined) {
          return;
        }
        const fullLong = await plugin.readEventTextAsync(
          [projectScope("proj-r")],
          longFirst.eventId,
        );
        expect(fullLong).not.toBeNull();
        expect(fullLong).toContain("tail_safe_marker");
        expect(fullLong).toContain("[REDACTED]");

        // Inspect EVERY stored table in `memory-log.db` directly for zero plaintext leaks.
        const inspectDb = new DatabaseSync(fx.memoryDbPath, {
          readOnly: true,
        });
        try {
          const dumps: string[] = [
            hc.value,
            pre.text,
            note,
            fullLong ?? "",
            ...readStringColumns(
              inspectDb.prepare("SELECT content FROM memory_events").all(),
              "content",
            ),
            ...readStringColumns(
              inspectDb
                .prepare("SELECT content FROM memory_events_fts_u61")
                .all(),
              "content",
            ),
            ...readStringColumns(
              inspectDb
                .prepare("SELECT content FROM memory_events_fts_tri")
                .all(),
              "content",
            ),
            ...readStringColumns(
              inspectDb.prepare("SELECT content FROM memory_event_texts").all(),
              "content",
            ),
            ...readStringColumns(
              inspectDb
                .prepare("SELECT summary FROM memory_session_index")
                .all(),
              "summary",
            ),
            ...readStringColumns(
              inspectDb.prepare("SELECT value FROM memory_hot_cache").all(),
              "value",
            ),
          ];

          for (const secret of secrets) {
            for (const blob of dumps) {
              expect(blob, `secret leaked: ${secret}`).not.toContain(secret);
            }
          }
        } finally {
          inspectDb.close();
        }
      } finally {
        await fx.cleanup();
      }
    }, 25_000);

    it("executes 100% through Blood with zero dual writable state even when legacy TS sync/precheck/store paths are poisoned", async () => {
      expect(
        hasBloodBin,
        `compiled yuki-server required at ${bloodServerBin}`,
      ).toBe(true);
      const fx = createMigratedHostFixture("yuki-n5-poison-");
      try {
        fx.hostDb.exec(`
          INSERT INTO project (id, project_mode, machine_id, name, kind, created_at, updated_at)
            VALUES ('proj-p', 'git', NULL, 'PoisonProof', 'project', 1700000000000, 1700000000000);
          INSERT INTO conversation (id, project_id, kind, name, scope, created_at, updated_at)
            VALUES ('conv-p', 'proj-p', 'group', 'Proof Chat', 'project', 1700000000000, 1700000000000);
          INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, purpose, remote_seq, created_at, updated_at)
            VALUES ('rt-p', 'agent-1', 'conv-p', 'acp.mock', '.', 'chat', 33, 1700000000000, 1700000000000);
          INSERT INTO session_entry (session_id, seq, entry_id, message, created_at)
            VALUES ('rt-p', 1, 'e-p1', '{"role":"user","text":"BloodOnlyEntity_N5 verified without TS"}', 1700000010000);
        `);

        // Poison ALL legacy TS sync, precheck, directory, and host-source methods!
        const spyStoreSync = vi
          .spyOn(MemoryLogStore.prototype, "syncFromHost")
          .mockImplementation(poisonLegacyTsPath);
        const spyDirPrecheck = vi
          .spyOn(MemoryDirectory.prototype, "precheck")
          .mockImplementation(poisonLegacyTsPath);
        const spyDirNote = vi
          .spyOn(MemoryDirectory.prototype, "formatPromptNote")
          .mockImplementation(poisonLegacyTsPath);
        const spySourceConvs = vi
          .spyOn(MemoryLogSource.prototype, "conversations")
          .mockImplementation(poisonLegacyTsPath);
        const spyPluginSync = vi
          .spyOn(MemoryLogPlugin.prototype, "syncStrict")
          .mockImplementation(poisonLegacyTsPath);
        const spyPluginNote = vi
          .spyOn(MemoryLogPlugin.prototype, "promptNote")
          .mockImplementation(poisonLegacyTsPath);

        // Also test `backend: "auto"` auto-selecting compiled Blood on real on-disk Host SQLite.
        const plugin = new MemoryLogPlugin({
          dataDir: fx.dir,
          source: new MemoryLogSource(fx.hostDb),
          warn: (line) => {
            fx.warnings.push(line);
          },
          resolvers: {
            conversationScope: poisonLegacyTsPath,
            taskScope: poisonLegacyTsPath,
          },
          blood: {
            backend: "auto",
            binPath: bloodServerBin,
            hostDbPath: fx.hostDbPath,
            memoryDbPath: fx.memoryDbPath,
          },
        });
        fx.manager.register(plugin);
        await fx.manager.enable(plugin.id);

        expect(plugin.backend).toBe("blood");
        expect(plugin.test()).toBe(true);

        // Exercise the REAL HostPluginManager promptNotes hook + direct async sync/precheck/setHotCache!
        await plugin.setHotCacheAsync(projectScope("proj-p"), {
          key: "runtime-proof",
          value: "native-blood-active",
          nowMs: 1_700_000_020_000,
        });
        const syncReport = await plugin.syncStrictAsync();
        expect(syncReport.cursorRowid).toBe(1);

        const precheck = await plugin.precheckAsync(
          [projectScope("proj-p")],
          "check BloodOnlyEntity_N5",
        );
        expect(precheck.clues).toHaveLength(1);
        expect(precheck.text).toContain("BloodOnlyEntity_N5");

        const managerNotes = await fx.manager.promptNotes(
          {
            scopes: [projectScope("proj-p")],
            writeScope: projectScope("proj-p"),
            role: "project_chat",
          },
          "check BloodOnlyEntity_N5",
        );
        expect(managerNotes).toHaveLength(1);
        expect(managerNotes[0]).toContain("native-blood-active");
        expect(managerNotes[0]).toContain("BloodOnlyEntity_N5");

        // Verify ZERO poisoned TS methods were ever invoked by any Blood operation.
        expect(spyStoreSync).not.toHaveBeenCalled();
        expect(spyDirPrecheck).not.toHaveBeenCalled();
        expect(spyDirNote).not.toHaveBeenCalled();
        expect(spySourceConvs).not.toHaveBeenCalled();
        expect(spyPluginSync).not.toHaveBeenCalled();
        expect(spyPluginNote).not.toHaveBeenCalled();

        // Restore spies and verify EVERY legacy TS store read/write method fails closed in Blood mode.
        vi.restoreAllMocks();
        const disabledPattern =
          /Legacy TS MemoryLogStore is disabled while Blood memory backend is active/u;
        expect(() => plugin.store()).toThrow(disabledPattern);
        expect(() => plugin.syncStrict()).toThrow(disabledPattern);
        expect(() => plugin.scopeStats([projectScope("proj-p")])).toThrow(
          disabledPattern,
        );
        expect(() =>
          plugin.setCache(projectScope("proj-p"), {
            key: "ts_dual_write",
            value: "POLLUTED_BY_TS",
          }),
        ).toThrow(disabledPattern);
        expect(() =>
          plugin.search([projectScope("proj-p")], "BloodOnlyEntity_N5"),
        ).toThrow(disabledPattern);
        expect(() => plugin.listCache([projectScope("proj-p")])).toThrow(
          disabledPattern,
        );
        expect(() => plugin.inspect([projectScope("proj-p")])).toThrow(
          disabledPattern,
        );
        expect(() =>
          plugin.readScope(projectScope("proj-p"), {
            includeInactive: false,
            sessionLimit: 10,
          }),
        ).toThrow(disabledPattern);
        expect(() =>
          plugin.invalidateCache([projectScope("proj-p")], "hc-1"),
        ).toThrow(disabledPattern);
        expect(() =>
          plugin.restoreCache([projectScope("proj-p")], "hc-1"),
        ).toThrow(disabledPattern);

        // Verify memory DB contains ONLY Blood tables and ZERO legacy TS tables.
        const inspectDb = new DatabaseSync(fx.memoryDbPath, {
          readOnly: true,
        });
        try {
          const tables = new Set(
            readStringColumns(
              inspectDb
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all(),
              "name",
            ),
          );
          expect(tables.has("memory_events")).toBe(true);
          expect(tables.has("memory_cursor")).toBe(true);
          expect(tables.has("memory_hot_cache")).toBe(true);
          expect(tables.has("events")).toBe(false);
          expect(tables.has("sessions")).toBe(false);
          expect(tables.has("meta")).toBe(false);
          expect(tables.has("event_blobs")).toBe(false);
          expect(tables.has("session_index")).toBe(false);
          expect(tables.has("topic_pointers")).toBe(false);
          expect(tables.has("hot_cache")).toBe(false);
        } finally {
          inspectDb.close();
        }
      } finally {
        await fx.cleanup();
      }
    }, 25_000);

    it("fails fast on oversized requests, survives SIGKILL during write without EPIPE crash, lazily respawns, and never respawns after shutdown", async () => {
      expect(
        hasBloodBin,
        `compiled yuki-server required at ${bloodServerBin}`,
      ).toBe(true);
      const fx = createMigratedHostFixture("yuki-n5-resilience-");
      const uncaught: Error[] = [];
      const onUncaught = (err: Error): void => {
        uncaught.push(err);
      };
      process.on("uncaughtException", onUncaught);
      try {
        fx.hostDb.exec(`
          INSERT INTO project (id, project_mode, machine_id, name, kind, created_at, updated_at)
            VALUES ('proj-k', 'git', NULL, 'CrashProof', 'project', 1700000000000, 1700000000000);
          INSERT INTO conversation (id, project_id, kind, name, scope, created_at, updated_at)
            VALUES ('conv-k', 'proj-k', 'group', 'Crash Chat', 'project', 1700000000000, 1700000000000);
          INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, purpose, remote_seq, created_at, updated_at)
            VALUES ('rt-k', 'agent-1', 'conv-k', 'acp.mock', '.', 'chat', 19, 1700000000000, 1700000000000);
          INSERT INTO session_entry (session_id, seq, entry_id, message, created_at)
            VALUES ('rt-k', 1, 'e-k1', '{"role":"user","text":"CrashResilienceEntity_N5 persisted cleanly"}', 1700000010000);
        `);

        const plugin = new MemoryLogPlugin({
          dataDir: fx.dir,
          source: new MemoryLogSource(fx.hostDb),
          warn: (line) => {
            fx.warnings.push(line);
          },
          resolvers: {
            conversationScope: poisonLegacyTsPath,
            taskScope: poisonLegacyTsPath,
          },
          blood: {
            backend: "blood",
            binPath: bloodServerBin,
            hostDbPath: fx.hostDbPath,
            memoryDbPath: fx.memoryDbPath,
          },
        });
        fx.manager.register(plugin);
        await fx.manager.enable(plugin.id);

        const oldPid = plugin.bloodPid;
        expect(oldPid).toBeTypeOf("number");

        // 1. Oversized request (> 4 MiB line cap) fails fast without waiting for RPC timeout.
        const startedAt = Date.now();
        await expect(
          plugin.precheckAsync([projectScope("proj-k")], "x".repeat(4_300_000)),
        ).rejects.toThrow(/byte line cap/u);
        expect(Date.now() - startedAt).toBeLessThan(3000);

        // Worker remains healthy after client-rejected oversized call.
        const beforeKill = await plugin.precheckAsync(
          [projectScope("proj-k")],
          "CrashResilienceEntity_N5",
        );
        expect(beforeKill.clues).toHaveLength(1);

        // 2. SIGKILL child and immediately issue a write before exit drains -> zero unhandled EPIPE.
        if (oldPid !== null) {
          process.kill(oldPid, "SIGKILL");
        }
        try {
          await plugin.precheckAsync(
            [projectScope("proj-k")],
            "CrashResilienceEntity_N5",
          );
        } catch {
          // Expected if the write raced the killed pipe; must NOT emit uncaughtException.
        }

        // Wait briefly for child exit event to finish draining, then verify single-flight lazy respawn succeeds.
        const [recovered, st] = await Promise.all([
          plugin.precheckAsync(
            [projectScope("proj-k")],
            "CrashResilienceEntity_N5",
          ),
          plugin.statusAsync(),
        ]);
        expect(recovered.clues).toHaveLength(1);
        expect(recovered.text).toContain("CrashResilienceEntity_N5");
        expect(st.backend).toBe("blood");
        if (st.backend === "blood") {
          expect(st.hostReadOnly).toBe(true);
          expect(st.pid).toBeTypeOf("number");
          expect(st.pid).not.toBe(oldPid);
          expect(st.pid).toBe(plugin.bloodPid);
        }
        const respawnedPid = plugin.bloodPid;
        expect(respawnedPid).toBeTypeOf("number");
        expect(respawnedPid).not.toBe(oldPid);

        // 3. After clean shutdown/disable, worker is reaped and never respawns.
        await fx.manager.disable(plugin.id);
        expect(plugin.bloodPid).toBeNull();
        if (respawnedPid !== null) {
          expect(isProcessAlive(respawnedPid)).toBe(false);
        }
        const postDisableStatus = await plugin.statusAsync();
        expect(postDisableStatus.backend).toBe("ts");
        expect(plugin.bloodPid).toBeNull();
        expect(uncaught).toEqual([]);
      } finally {
        process.off("uncaughtException", onUncaught);
        await fx.cleanup();
      }
    }, 25_000);

    it("keeps the Blood store isolated before activation, while paused and across re-enable", async () => {
      const fx = createMigratedHostFixture("yuki-n5-paused-");
      try {
        const plugin = registerMemoryPlugin(fx, {
          backend: "auto",
          binPath: bloodServerBin,
        });
        expect.soft(plugin.test()).toBe(false);
        expect.soft(existsSync(fx.memoryDbPath)).toBe(false);

        await fx.manager.enable(plugin.id);
        await plugin.setHotCacheAsync(PERSONAL, {
          key: "saved",
          value: "native",
        });
        await fx.manager.disable(plugin.id);

        expect.soft(() => plugin.listCache([PERSONAL])).toThrow(/Legacy TS/u);
        const write = plugin.setHotCacheAsync(PERSONAL, {
          key: "paused",
          value: "stale",
        });
        await expect.soft(write).rejects.toThrow(/Legacy TS/u);
        expect(plugin.bloodPid).toBeNull();
        const db = new DatabaseSync(fx.memoryDbPath, { readOnly: true });
        try {
          expect(
            db
              .prepare(
                "SELECT name FROM sqlite_master WHERE name IN ('hot_cache', 'memory_hot_cache')",
              )
              .all(),
          ).toEqual([{ name: "memory_hot_cache" }]);
        } finally {
          db.close();
        }

        await fx.manager.enable(plugin.id);
        expect(await plugin.statusAsync()).toMatchObject({
          backend: "blood",
          counts: { hotCacheActive: 1 },
        });
      } finally {
        await fx.cleanup();
      }
    });

    it("does not open the Host DB with the TS store after Blood rejects a path alias", async () => {
      const fx = createMigratedHostFixture("yuki-n5-failed-");
      try {
        const plugin = registerMemoryPlugin(fx, {
          backend: "blood",
          binPath: bloodServerBin,
          memoryDbPath: fx.hostDbPath,
        });
        await expect(fx.manager.enable(plugin.id)).rejects.toThrow();
        expect.soft(() => plugin.listCache([PERSONAL])).toThrow(/Legacy TS/u);
        expect(
          fx.hostDb
            .prepare("SELECT name FROM sqlite_master WHERE name = 'hot_cache'")
            .all(),
        ).toEqual([]);
      } finally {
        await fx.cleanup();
      }
    });

    it("rejects a memory database alias before writing any Host tables", async () => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-n5-alias-"));
      try {
        const host = join(dir, "host.db");
        const alias = join(dir, "memory.db");
        const db = new DatabaseSync(host);
        db.exec("CREATE TABLE sentinel(id INTEGER);");
        db.close();
        linkSync(host, alias);
        for (const memory of [host, alias]) {
          const client = new BloodMemoryClient(
            {
              kind: "blood",
              binPath: bloodServerBin,
              hostDbPath: host,
              memoryDbPath: memory,
              timeoutMs: 5000,
            },
            () => {},
          );
          try {
            await expect(client.start()).rejects.toThrow();
          } finally {
            await client.shutdown();
          }
        }
        const verify = new DatabaseSync(host, { readOnly: true });
        try {
          expect(
            verify.prepare("SELECT name FROM sqlite_master").all(),
          ).toEqual([{ name: "sentinel" }]);
        } finally {
          verify.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("opens DELETE-journal and chmod 0444 read-only Host SQLite DBs without mutating journal mode or failing", async () => {
      expect(
        hasBloodBin,
        `compiled yuki-server required at ${bloodServerBin}`,
      ).toBe(true);
      const dir = mkdtempSync(join(tmpdir(), "yuki-n5-ro-"));
      const hostDbPath = join(dir, "yuki.sqlite");
      const memoryDbPath = join(dir, "memory-log.db");
      const manager = new HostPluginManager({ dataDir: dir, warn: () => {} });

      // Build a real migrated Host DB switched to DELETE journal mode, then chmod 0444 read-only.
      const seedDb = new DatabaseSync(hostDbPath);
      try {
        seedDb.exec("PRAGMA foreign_keys = ON;");
        applyMigrations(seedDb, migrations);
        seedDb.exec(`
          INSERT INTO machine (id, kind, name, created_at)
            VALUES ('m-primary', 'primary', 'Primary', 1700000000000);
          INSERT INTO agent (id, name, runtime, created_at, updated_at)
            VALUES ('agent-1', 'Yuki', 'acp.mock', 1700000000000, 1700000000000);
          INSERT INTO project (id, project_mode, machine_id, name, kind, created_at, updated_at)
            VALUES ('proj-ro', 'git', NULL, 'ReadOnlyProj', 'project', 1700000000000, 1700000000000);
          INSERT INTO conversation (id, project_id, kind, name, scope, created_at, updated_at)
            VALUES ('conv-ro', 'proj-ro', 'group', 'RO Chat', 'project', 1700000000000, 1700000000000);
          INSERT INTO session (id, agent_id, conversation_id, runtime, cwd, purpose, remote_seq, created_at, updated_at)
            VALUES ('rt-ro', 'agent-1', 'conv-ro', 'acp.mock', '.', 'chat', 55, 1700000000000, 1700000000000);
          INSERT INTO session_entry (session_id, seq, entry_id, message, created_at)
            VALUES ('rt-ro', 1, 'e-ro1', '{"role":"user","text":"ReadOnlyHostEntity_N5 synced from chmod444"}', 1700000010000);
          PRAGMA journal_mode = DELETE;
        `);
      } finally {
        seedDb.close();
      }
      chmodSync(hostDbPath, 0o444);

      const dummySourceDb = new DatabaseSync(":memory:");
      try {
        const plugin = new MemoryLogPlugin({
          dataDir: dir,
          source: new MemoryLogSource(dummySourceDb),
          warn: () => {},
          resolvers: {
            conversationScope: poisonLegacyTsPath,
            taskScope: poisonLegacyTsPath,
          },
          blood: {
            backend: "blood",
            binPath: bloodServerBin,
            hostDbPath,
            memoryDbPath,
          },
        });
        manager.register(plugin);
        await manager.enable(plugin.id);

        const st = await plugin.statusAsync();
        expect(st.backend).toBe("blood");
        if (st.backend === "blood") {
          expect(st.hostReadOnly).toBe(true);
          expect(st.counts.events).toBe(1);
        }

        const hits = await plugin.precheckAsync(
          [projectScope("proj-ro")],
          "check ReadOnlyHostEntity_N5",
        );
        expect(hits.clues).toHaveLength(1);
        expect(hits.text).toContain("ReadOnlyHostEntity_N5");

        await manager.disable(plugin.id);

        // Verify the read-only host DB still has DELETE journal mode (never mutated to WAL) and remote_seq intact.
        const verifyDb = new DatabaseSync(hostDbPath, { readOnly: true });
        try {
          const modeRow = verifyDb.prepare("PRAGMA journal_mode;").get();
          const mode =
            modeRow !== undefined && "journal_mode" in modeRow
              ? Reflect.get(modeRow, "journal_mode")
              : undefined;
          expect(mode).toBe("delete");
          expect(
            readNumberColumn(
              verifyDb
                .prepare("SELECT remote_seq FROM session WHERE id = 'rt-ro'")
                .get(),
              "remote_seq",
            ),
          ).toBe(55);
        } finally {
          verifyDb.close();
        }
      } finally {
        await manager.stop();
        dummySourceDb.close();
        chmodSync(hostDbPath, 0o644);
        rmSync(dir, { recursive: true, force: true });
      }
    }, 25_000);
  },
);
