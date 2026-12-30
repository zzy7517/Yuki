/**
 * Wave 13-09 End-to-End Integration Suite (`apps/host/test/blood-w13-09-workspace.test.ts`).
 *
 * Exercises live standalone Blood Host (`yuki-server host`) over real `@yuki/client-transport` Wire:
 * 1. Multi-repo task checkout (`positions 0..1`), branch collision resolution, partial preparation
 *    resume (preserving repo 0 checkout & user files when repo 1 fails), and per-repo `taskWorkspace.status`.
 * 2. LayerFS slot reclaim integrated with `tasks.rerun` and `workspaces.runNow` (skipping busy,
 *    running, and retained slots while reclaiming oldest idle finished slots).
 * 3. PM 131 / PM 039 / PM 143 / PM 147 pre-delete live safety re-checks: active session/dispatch/PTY
 *    occupancy, hidden nested untracked files, and `keepIgnoredFiles` protection.
 * 4. D-05 regression: Node-upgraded DB with UUID primary machine (`kind = 'primary'`) works across
 *    `places.*` ops and `places` state projection while refusing offline SSH and unknown machines.
 *
 * Uses isolated temporary Git repos, DBs, and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;

function resolvePrimaryMachineId(
  db: ReturnType<typeof openDatabase>,
  now: number,
): string {
  const existing = db
    .prepare("SELECT id FROM machine WHERE kind = 'primary' LIMIT 1")
    .get();
  if (isRecord(existing) && typeof existing.id === "string") {
    return existing.id;
  }
  db.prepare(
    "INSERT INTO machine (id, kind, name, status, os, created_at) VALUES ('primary', 'primary', 'local', 'online', ?, ?)",
  ).run(process.platform, now);
  return "primary";
}

const tempBaseDir = process.env.TMPDIR ?? "/tmp";

const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeWsPayload(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.filter((part): part is Buffer => Buffer.isBuffer(part)),
    ).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return undefined;
}

interface LiveWireClient {
  readonly wire: Wire;
  readonly greeted: Promise<void>;
  state(): WireState;
  close(): void;
}

function connectRealWire(url: string): LiveWireClient {
  let state = initialWireState();
  const store = {
    getState: (): WireState => state,
    setState: (
      update: Partial<WireState> | ((current: WireState) => Partial<WireState>),
    ): void => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
  };
  let resolveHello: (() => void) | undefined = undefined;
  let rejectHello: ((err: Error) => void) | undefined = undefined;
  const greeted = new Promise<void>((resolve, reject) => {
    resolveHello = resolve;
    rejectHello = reject;
  });

  const wire = new Wire({
    store,
    initialRetryMs: 60_000,
    maxRetryMs: 60_000,
    observer: {
      hello: () => {
        resolveHello?.();
      },
      incompatible: () => {
        rejectHello?.(new Error("wire protocol incompatible"));
      },
      attemptFailed: () => {
        rejectHello?.(new Error("wire connection failed before hello"));
      },
    },
    open: (events) => {
      const ws = new WebSocket(url);
      ws.once("open", () => {
        events.open();
      });
      ws.on("message", (data) => {
        const text = decodeWsPayload(data);
        if (text !== undefined) {
          events.message(text);
        }
      });
      ws.once("close", () => {
        events.close();
      });
      ws.on("error", () => {
        ws.close();
      });
      return {
        send: (text: string): void => {
          ws.send(text);
        },
        close: (): void => {
          ws.close();
        },
      };
    },
  });
  wire.connect();

  return {
    wire,
    greeted,
    state: () => state,
    close: () => {
      wire.close();
    },
  };
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
    },
  }).trim();
}

function initTempGitRepo(dir: string, fileName: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "W13 Test"]);
  git(dir, ["config", "user.email", "w13@example.com"]);
  writeFileSync(join(dir, ".gitignore"), ".env\n.env.*\n", "utf8");
  writeFileSync(join(dir, fileName), `hello ${fileName}\n`, "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", `init ${fileName}`]);
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: LiveWireClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (clients.length > 0) {
    clients.pop()?.close();
  }
  while (hosts.length > 0) {
    const h = hosts.pop();
    if (h !== undefined) {
      await h.stop().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d !== undefined) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

describe.skipIf(!hasBloodBin)(
  "W13-09 Multi-Repo Workspaces, Partial Resume, LayerFS Reclaim, PM 131 Safety & D-05 Places",
  () => {
    it("prepares multi-repo task worktrees, resolves branch collisions, and resumes cleanly after partial repo-1 failure", async () => {
      const dataDir = makeTempDir("ys-w1309-multi-data-");
      const rootDir = makeTempDir("ys-w1309-multi-repos-");
      const repo0 = join(rootDir, "repo-api");
      const repo1 = join(rootDir, "repo-web");
      initTempGitRepo(repo0, "api.txt");
      initTempGitRepo(repo1, "web.txt");
      // Tag collision on repo0 (`yuki/multi-e2e`) forces suffix resolution to `yuki/multi-e2e-2`.
      git(repo0, ["tag", "yuki/multi-e2e"]);

      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        acpCmd: process.execPath,
        acpArgs: [
          new URL("fixtures/mock-acp-agent.mjs", import.meta.url).pathname,
        ],
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const now = Date.now();
        const primaryId = resolvePrimaryMachineId(db, now);
        db.exec(`
          INSERT INTO agent(id, name, runtime, machine_id, created_at, updated_at)
            VALUES ('ag-m', 'MultiAgent', 'codex', '${primaryId}', ${String(now)}, ${String(now)});
          INSERT INTO project(id, machine_id, name, created_at, updated_at)
            VALUES ('proj-m', '${primaryId}', 'MultiProj', ${String(now)}, ${String(now)});
          INSERT INTO directory(id, machine_id, path, git, git_default_branch, created_at, updated_at) VALUES
            ('dir-0', '${primaryId}', '${repo0}', 1, 'main', ${String(now)}, ${String(now)}),
            ('dir-1', '${primaryId}', '${repo1}', 1, 'missing-base', ${String(now)}, ${String(now)});
          INSERT INTO project_directory(project_id, directory_id, position, default_branch) VALUES
            ('proj-m', 'dir-0', 0, 'main'),
            ('proj-m', 'dir-1', 1, 'missing-base');
          INSERT INTO task(number, id, title, description, status, assignee_agent, project_id, workspace_mode, branch_slug, created_at, updated_at)
            VALUES (1, 'task-multi', 'Multi Repo', 'run multi', 'todo', 'ag-m', 'proj-m', 'worktree', 'multi-e2e', ${String(now)}, ${String(now)});
          INSERT INTO task_workspace(task_id, directory_id, position) VALUES
            ('task-multi', 'dir-0', 0),
            ('task-multi', 'dir-1', 1);
        `);

        // Attempt 1: repo 0 succeeds & commits; repo 1 fails on missing-base!
        await client.wire.call("tasks", "rerun", { taskId: "task-multi" });
        await waitUntil(() => {
          const row = db
            .prepare(
              "SELECT status FROM task_run WHERE task_id = 'task-multi' ORDER BY created_at DESC LIMIT 1",
            )
            .get();
          return isRecord(row) && row.status === "failed";
        }, "first multi-repo run failure on repo 1");

        const tw0AfterFail = db
          .prepare(
            "SELECT path, branch FROM task_workspace WHERE task_id = 'task-multi' AND directory_id = 'dir-0'",
          )
          .get();
        const tw1AfterFail = db
          .prepare(
            "SELECT path, branch FROM task_workspace WHERE task_id = 'task-multi' AND directory_id = 'dir-1'",
          )
          .get();
        expect(
          isRecord(tw0AfterFail) && typeof tw0AfterFail.path === "string",
        ).toBe(true);
        const repo0Path =
          isRecord(tw0AfterFail) && typeof tw0AfterFail.path === "string"
            ? tw0AfterFail.path
            : "";
        expect(existsSync(repo0Path)).toBe(true);
        expect(isRecord(tw0AfterFail) && tw0AfterFail.branch).toBe(
          "yuki/multi-e2e-2",
        );
        expect(isRecord(tw1AfterFail) && tw1AfterFail.path).toBeNull();

        // Plant a user file inside confirmed repo 0 to verify retry never wipes or duplicates it.
        const sentinelFile = join(repo0Path, "keep-repo0.txt");
        writeFileSync(sentinelFile, "confirmed-repo0\n", "utf8");

        // Fix repo 1's default branch and retry!
        db.exec(`
          UPDATE directory SET git_default_branch = 'main' WHERE id = 'dir-1';
          UPDATE project_directory SET default_branch = 'main' WHERE directory_id = 'dir-1';
        `);
        await client.wire.call("tasks", "rerun", { taskId: "task-multi" });
        await waitUntil(() => {
          const row = db
            .prepare(
              "SELECT status FROM task_run WHERE task_id = 'task-multi' ORDER BY created_at DESC LIMIT 1",
            )
            .get();
          return isRecord(row) && row.status === "completed";
        }, "resumed multi-repo run completion");

        const tw0AfterResume = db
          .prepare(
            "SELECT path, branch FROM task_workspace WHERE task_id = 'task-multi' AND directory_id = 'dir-0'",
          )
          .get();
        const tw1AfterResume = db
          .prepare(
            "SELECT path, branch FROM task_workspace WHERE task_id = 'task-multi' AND directory_id = 'dir-1'",
          )
          .get();
        expect(isRecord(tw0AfterResume) && tw0AfterResume.path).toBe(repo0Path);
        expect(existsSync(sentinelFile)).toBe(true);
        expect(
          isRecord(tw1AfterResume) && typeof tw1AfterResume.path === "string",
        ).toBe(true);
        expect(isRecord(tw1AfterResume) && tw1AfterResume.branch).toBe(
          "yuki/multi-e2e",
        );

        // Zero duplicate worktrees in repo0!
        const wtList0 = git(repo0, ["worktree", "list", "--porcelain"]);
        const wtCount0 = wtList0
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length;
        expect(wtCount0).toBe(2);

        // Per-repo `taskWorkspace.status` resolves both position 0 and position 1 independently.
        const st0 = await client.wire.call("taskWorkspace", "status", {
          taskId: "task-multi",
          directoryId: "dir-0",
        });
        const st1 = await client.wire.call("taskWorkspace", "status", {
          taskId: "task-multi",
          directoryId: "dir-1",
        });
        expect(isRecord(st0) && st0.branch).toBe("yuki/multi-e2e-2");
        expect(isRecord(st1) && st1.branch).toBe("yuki/multi-e2e");
      } finally {
        db.close();
      }
    }, 30_000);

    it("reclaims idle finished LayerFS slots while skipping busy/running/retained slots and enforces PM 131 live safety re-checks", async () => {
      const dataDir = makeTempDir("ys-w1309-safety-data-");
      const rootDir = makeTempDir("ys-w1309-safety-repos-");
      const repoDir = join(rootDir, "repo-main");
      const wtSafe = join(rootDir, "wt-safe");
      initTempGitRepo(repoDir, "README.md");
      git(repoDir, ["worktree", "add", "-qb", "yuki/safe-1", wtSafe]);

      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        acpCmd: process.execPath,
        acpArgs: [
          new URL("fixtures/mock-acp-agent.mjs", import.meta.url).pathname,
        ],
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const now = Date.now();
        const primaryId = resolvePrimaryMachineId(db, now);
        const slotBusy = join(rootDir, "slot-busy");
        const slotRun = join(rootDir, "slot-run");
        const slotRet = join(rootDir, "slot-ret");
        const slotOld = join(rootDir, "slot-old");
        const slotNew = join(rootDir, "slot-new");

        db.exec(`
          INSERT INTO agent(id, name, runtime, machine_id, created_at, updated_at)
            VALUES ('ag-s', 'SafeAgent', 'codex', '${primaryId}', ${String(now)}, ${String(now)});
          INSERT INTO project(id, machine_id, name, created_at, updated_at)
            VALUES ('proj-s', '${primaryId}', 'SafeProj', ${String(now)}, ${String(now)});
          INSERT INTO directory(id, machine_id, path, git, git_default_branch, created_at, updated_at)
            VALUES ('dir-s', '${primaryId}', '${repoDir}', 1, 'main', ${String(now)}, ${String(now)});
          INSERT INTO project_directory(project_id, directory_id, position)
            VALUES ('proj-s', 'dir-s', 0);
          INSERT INTO task(number, id, title, description, status, assignee_agent, project_id, workspace_mode, created_at, updated_at) VALUES
            (1, 't-safe', 'Safe Cleanup', 'clean', 'done', 'ag-s', 'proj-s', 'worktree', ${String(now - 5000)}, ${String(now - 5000)}),
            (2, 't-busy', 'Busy Slot', 'b', 'done', 'ag-s', 'proj-s', 'worktree', ${String(now - 4000)}, ${String(now - 4000)}),
            (3, 't-run', 'Running Slot', 'r', 'done', 'ag-s', 'proj-s', 'worktree', ${String(now - 3000)}, ${String(now - 3000)}),
            (4, 't-ret', 'Retained Slot', 't', 'done', 'ag-s', 'proj-s', 'worktree', ${String(now - 2000)}, ${String(now - 2000)}),
            (5, 't-old', 'Old Idle', 'o', 'done', 'ag-s', 'proj-s', 'worktree', ${String(now - 1000)}, ${String(now - 1000)}),
            (6, 't-new', 'New Idle', 'n', 'done', 'ag-s', 'proj-s', 'worktree', ${String(now - 500)}, ${String(now - 500)});
          INSERT INTO task_workspace(task_id, directory_id, position, path, branch) VALUES
            ('t-safe', 'dir-s', 0, '${wtSafe}', 'yuki/safe-1'),
            ('t-busy', 'dir-s', 0, '${slotBusy}', 'yuki/busy'),
            ('t-run', 'dir-s', 0, '${slotRun}', 'yuki/run'),
            ('t-ret', 'dir-s', 0, '${slotRet}', 'yuki/ret'),
            ('t-old', 'dir-s', 0, '${slotOld}', 'yuki/old'),
            ('t-new', 'dir-s', 0, '${slotNew}', 'yuki/new');
          INSERT INTO task_run(id, task_id, status, created_at) VALUES ('tr-r', 't-run', 'running', ${String(now)});
          INSERT INTO conversation(id, project_id, kind, name, scope, task_id, created_at, updated_at)
            VALUES ('conv-safe', 'proj-s', 'group', 'Safe Chat', 'task', 't-safe', ${String(now)}, ${String(now)});
          INSERT INTO session(id, agent_id, conversation_id, task_id, runtime, cwd, created_at, updated_at)
            VALUES ('sess-safe', 'ag-s', 'conv-safe', 't-safe', 'codex', '${wtSafe}', ${String(now)}, ${String(now)});
          INSERT INTO message(id, conversation_id, seq, kind, author, agent_id, status, text, created_at, updated_at)
            VALUES ('msg-work', 'conv-safe', 1, 'message', 'agent', 'ag-s', 'working', 'running', ${String(now)}, ${String(now)});
        `);

        const slotsPayload = JSON.stringify([
          {
            workspace: "w-busy",
            path: slotBusy,
            directoryId: "dir-s",
            claimedPath: slotBusy,
            ghost: false,
            retained: false,
            busy: true,
            mounted: true,
          },
          {
            workspace: "w-run",
            path: slotRun,
            directoryId: "dir-s",
            claimedPath: slotRun,
            ghost: false,
            retained: false,
            busy: false,
            mounted: true,
          },
          {
            workspace: "w-ret",
            path: slotRet,
            directoryId: "dir-s",
            claimedPath: slotRet,
            ghost: false,
            retained: true,
            busy: false,
            mounted: true,
          },
          {
            workspace: "w-old",
            path: slotOld,
            directoryId: "dir-s",
            claimedPath: slotOld,
            ghost: false,
            retained: false,
            busy: false,
            mounted: true,
          },
          {
            workspace: "w-new",
            path: slotNew,
            directoryId: "dir-s",
            claimedPath: slotNew,
            ghost: false,
            retained: false,
            busy: false,
            mounted: true,
          },
        ]);
        db.prepare(
          "INSERT OR REPLACE INTO setting(key, value, updated_at) VALUES (?, ?, ?)",
        ).run(`workspaces.layerfs.slots.${primaryId}`, slotsPayload, now);

        // 1. Active working agent message blocks BOTH automatic `workspaces.runNow` and manual `workspaces.remove`,
        //    while `workspaces.runNow` still reclaims idle finished LayerFS slots (`w-old`, `w-new`) and skips busy/running/retained!
        const rn1 = await client.wire.call("workspaces", "runNow", {});
        expect(JSON.stringify(rn1)).toContain("run-going");
        expect(existsSync(wtSafe)).toBe(true);

        const rawSlotsAfter = db
          .prepare("SELECT value FROM setting WHERE key = ?")
          .get(`workspaces.layerfs.slots.${primaryId}`);
        expect(
          isRecord(rawSlotsAfter) && typeof rawSlotsAfter.value === "string",
        ).toBe(true);
        const parsedSlots: unknown = JSON.parse(
          isRecord(rawSlotsAfter) && typeof rawSlotsAfter.value === "string"
            ? rawSlotsAfter.value
            : "[]",
        );
        expect(Array.isArray(parsedSlots)).toBe(true);
        const slotByName = new Map<string, boolean>();
        if (Array.isArray(parsedSlots)) {
          for (const entry of parsedSlots) {
            if (
              isRecord(entry) &&
              typeof entry.workspace === "string" &&
              typeof entry.mounted === "boolean"
            ) {
              slotByName.set(entry.workspace, entry.mounted);
            }
          }
        }
        expect(slotByName.get("w-busy")).toBe(true);
        expect(slotByName.get("w-run")).toBe(true);
        expect(slotByName.get("w-ret")).toBe(true);
        expect(slotByName.get("w-old")).toBe(false);
        expect(slotByName.get("w-new")).toBe(false);

        const rmWhileWorking = await client.wire.call("workspaces", "remove", {
          keys: ["task:t-safe:dir-s"],
          discardChanges: true,
          discardIgnoredFiles: true,
        });
        expect(JSON.stringify(rmWhileWorking)).toContain("run-going");
        expect(existsSync(wtSafe)).toBe(true);

        // 2. Finish agent reply, then open a live PTY terminal -> automatic `workspaces.runNow` MUST NOT delete!
        db.exec("UPDATE message SET status = 'done' WHERE id = 'msg-work';");
        const termOpen = await client.wire.call(
          "taskWorkspace",
          "terminalOpen",
          {
            taskId: "t-safe",
            cols: 80,
            rows: 24,
          },
        );
        const termId =
          isRecord(termOpen) && typeof termOpen.terminalId === "string"
            ? termOpen.terminalId
            : "";
        expect(termId).not.toBe("");

        const rnWhilePty = await client.wire.call("workspaces", "runNow", {});
        expect(JSON.stringify(rnWhilePty)).toContain("run-going");
        expect(existsSync(wtSafe)).toBe(true);

        await client.wire.call("taskWorkspace", "terminalClose", {
          taskId: "t-safe",
          terminalId: termId,
        });

        // 3. Create hidden nested untracked file -> MUST keep worktree (`uncommitted`) and preserve user file!
        const hiddenDir = join(wtSafe, ".user-scratch");
        mkdirSync(hiddenDir, { recursive: true });
        const hiddenDraft = join(hiddenDir, "notes.txt");
        writeFileSync(hiddenDraft, "do-not-lose\n", "utf8");

        const rmUntracked = await client.wire.call("workspaces", "remove", {
          keys: ["task:t-safe:dir-s"],
        });
        expect(JSON.stringify(rmUntracked)).toContain("uncommitted");
        expect(existsSync(hiddenDraft)).toBe(true);

        // 4. Remove untracked file, add ignored `.env.local` -> `keepIgnoredFiles` protects it!
        rmSync(hiddenDir, { recursive: true, force: true });
        const envFile = join(wtSafe, ".env.local");
        writeFileSync(envFile, "TOKEN=secret\n", "utf8");

        const rmIgnored = await client.wire.call("workspaces", "remove", {
          keys: ["task:t-safe:dir-s"],
        });
        expect(JSON.stringify(rmIgnored)).toContain("ignored-files");
        expect(existsSync(envFile)).toBe(true);

        // 5. Explicit `discardIgnoredFiles: true` removes cleanly and clears `task_workspace.path`.
        const rmFinal = await client.wire.call("workspaces", "remove", {
          keys: ["task:t-safe:dir-s"],
          discardIgnoredFiles: true,
          deleteBranches: true,
        });
        expect(JSON.stringify(rmFinal)).toContain("removed");
        expect(existsSync(wtSafe)).toBe(false);
        const twAfter = db
          .prepare(
            "SELECT path FROM task_workspace WHERE task_id = 't-safe' AND directory_id = 'dir-s'",
          )
          .get();
        expect(isRecord(twAfter) && twAfter.path).toBeNull();
      } finally {
        db.close();
      }
    }, 30_000);

    it("D-05: supports upgraded Node DBs with UUID primary machine (kind = 'primary') across places.* ops and places state", async () => {
      const dataDir = makeTempDir("ys-w1309-d05-data-");
      const browseRoot = makeTempDir("ys-w1309-d05-browse-");

      // Pre-seed a migrated Node-style DB whose primary machine has a UUID id (`kind = 'primary'`), NO literal `'primary'` row!
      const seedDb = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        applyMigrations(seedDb, loadMigrations(migrationsDir));
        const now = Date.now();
        seedDb.exec(`
          INSERT INTO machine (id, kind, name, status, os, created_at) VALUES
            ('mach-node-uuid-1', 'primary', 'UpgradedMac', 'online', '${process.platform}', ${String(now)}),
            ('mach-ssh-off', 'ssh', 'RemoteBox', 'offline', 'linux', ${String(now)});
        `);
      } finally {
        seedDb.close();
      }

      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      // All `places.*` ops MUST succeed when passed `{ machineId: 'mach-node-uuid-1' }` (revert-fails D-05!).
      const caps = await client.wire.call("places", "capabilities", {
        machineId: "mach-node-uuid-1",
      });
      expect(isRecord(caps) && caps.flavor).toBe("posix");

      const made = await client.wire.call("places", "mkdir", {
        machineId: "mach-node-uuid-1",
        parent: browseRoot,
        name: "uuid-folder",
      });
      expect(isRecord(made) && typeof made.path === "string").toBe(true);

      const resolved = await client.wire.call("places", "resolve", {
        machineId: "mach-node-uuid-1",
        path: join(browseRoot, "uuid-folder"),
      });
      expect(isRecord(resolved) && resolved.directory).toBe(true);

      const listed = await client.wire.call("places", "list", {
        machineId: "mach-node-uuid-1",
        path: browseRoot,
      });
      expect(isRecord(listed) && Array.isArray(listed.entries)).toBe(true);

      await client.wire.call("places", "remember", {
        machineId: "mach-node-uuid-1",
        path: join(browseRoot, "uuid-folder"),
      });

      client.wire.subscribe("places");
      await waitUntil(() => {
        const recent = client.state().targets.places?.sections.recent;
        return Array.isArray(recent) && recent.length > 0;
      }, "places.recent snapshot with UUID primary machineId");
      const recentList = client.state().targets.places?.sections.recent;
      expect(Array.isArray(recentList)).toBe(true);
      const firstRecent: unknown = Array.isArray(recentList)
        ? recentList[0]
        : undefined;
      expect(isRecord(firstRecent) && firstRecent.machineId).toBe(
        "mach-node-uuid-1",
      );

      // Non-primary SSH machine still fails with `offline`, unknown machine fails with `unknown_machine`.
      await expect(
        client.wire.call("places", "capabilities", {
          machineId: "mach-ssh-off",
        }),
      ).rejects.toMatchObject({ problem: { code: "offline" } });
      await expect(
        client.wire.call("places", "capabilities", {
          machineId: "mach-does-not-exist",
        }),
      ).rejects.toMatchObject({ problem: { code: "unknown_machine" } });
    }, 30_000);
  },
);
