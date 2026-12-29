/*
 * Wave 5 Track 4 (`w5-n4-n5-prod-wire`) End-to-End Invariant Proofs:
 * Verifies real Host N4 Tasks/Swarms and N5 Workspaces/LayerFS production paths wired onto
 * compiled Blood `yuki-server tasks-serve` and `yuki-server workspace-serve` services:
 *
 *   1. Client lifecycle resilience: clean-checkout fallback, single-flight lazy spawn/respawn,
 *      fail-fast 4 MiB line cap, zero unhandled EPIPE, line-boundary resync, clean SIGTERM/EOF exit 0
 *   2. Postmortem 131: Concurrent manual + auto `WorkspaceCleanup` takes exclusive Blood lock once
 *      (second rejected synchronously, only lock holder releases); LayerFS ghost branch in
 *      `reclaimMachineLayerSlots` re-queries live claim via Blood `workspace-serve` and refuses to
 *      unmount a freshly claimed running task
 *   3. Postmortem 132: Swarm stop-all fences at board tail (old mentions never re-wake; new mentions
 *      after resume still deliver via single-writer SQLite tx); invalid worker never falls back to
 *      project root dir; `dev:ino` rollback never deletes replacement draft or trailing-slash symlink
 *   4. Postmortem 147: Pre-delete live recheck catches newly added `.env.local` under
 *      `keepIgnoredFiles: true` and blocks deletion; mid-scan discard-consent revocation blocks
 *      deletion; EIO / indeterminate state fails closed (preserves workspace)
 *   5. High-fan-in task dependency gate (250+ unique deps / 400+ edges) runs in O(E) without O(E^2)
 *      regression, and adding a mandatory `requireDone: true` dep before run launch blocks stale dispatch
 *
 * Headless only; isolated temp dirs; NEVER touches live `~/.yuki`.
 * Honors clean-checkout binary skip vs `YUKI_REQUIRE_BLOOD_BIN=1`.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BLOOD_TASKS_MAX_LINE_BYTES,
  BloodTasksClient,
  resolveBloodTasksBackend,
} from "../src/tasks/blood-tasks-client";
import { WorkspaceCleanup, type WorkspaceMachine } from "../src/tasks/cleanup";
import { reclaimMachineLayerSlots } from "../src/tasks/layerfs-reclaim";
import {
  BLOOD_WORKSPACE_MAX_LINE_BYTES,
  BloodWorkspaceClient,
  mapBloodTakeOutcome,
  resolveBloodWorkspaceBackend,
} from "../src/workspaces/blood-workspace-client";
import { bloodServerBin, Cp1Sandbox, waitPidGone } from "./blood-cp1-harness";
import {
  bindProjectDirectory,
  hostGit,
  initTempGitRepo,
  inspectWorktree,
  prepareWorktree,
} from "./fixtures/blood-n5-workspace-fixture";

type TaskRecord = Parameters<
  typeof reclaimMachineLayerSlots
>[0]["tasks"][number];
type CleanupProject = ReturnType<
  ConstructorParameters<typeof WorkspaceCleanup>[0]["projects"]
>[number];

function makeProjectRecord(
  directoryId: string,
  repoDir: string,
): CleanupProject {
  const dir = {
    id: directoryId,
    machineId: "primary-blood-cp1",
    path: repoDir,
    git: true,
    position: 0,
    createdAt: 0,
    updatedAt: 0,
  };
  return {
    id: "proj-1",
    mode: "local",
    machineId: "primary-blood-cp1",
    name: "proj-1",
    kind: "project",
    ownerAgentId: null,
    shareReports: false,
    rustAcceleration: "inherit",
    archived: false,
    description: "",
    directories: [dir],
    primary: dir,
    repos: [],
    checkouts: [],
    machineConfigs: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

function requireNonNull<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

const requireBloodBin = process.env.YUKI_REQUIRE_BLOOD_BIN === "1";
const bloodBinTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

function makeTaskRecord(
  id: string,
  number: number,
  status: TaskRecord["status"],
  path: string | null,
  directoryId = "p1",
): TaskRecord {
  const now = Date.now();
  const branch = path === null ? null : `yuki/task-${String(number)}`;
  return {
    id,
    projectId: "proj-1",
    number,
    title: `Task ${String(number)}`,
    description: "",
    descriptionAttachments: [],
    status,
    executionMode: "single",
    workspaceMode: "worktree",
    baseBranch: "main",
    parentId: null,
    runsWithChildren: false,
    assigneeAgentId: null,
    machineId: null,
    worktreePath: path,
    worktreeBranch: branch,
    originConversationId: null,
    conversationId: null,
    runStatus: null,
    comments: 0,
    createdBy: { kind: "user", agentId: null },
    createdAt: now - 10_000,
    updatedAt: now - 10_000,
    archivedAt: null,
    workspaces: [
      {
        directoryId,
        path,
        branch,
        baseRef: "main",
        baseCommit: null,
      },
    ],
  };
}

async function runProcessExit(
  bin: string,
  args: readonly string[],
  action: (proc: ReturnType<typeof spawn>) => void,
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
}> {
  const result = await new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
  }>((resolve, reject) => {
    const child = spawn(bin, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE during intentional termination tests.
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolve({ code, signal, stdout });
    });
    action(child);
  });
  return result;
}

describe("Wave 5 Track 4: N4 Tasks/Swarms & N5 Workspaces/LayerFS Production Blood Wiring", () => {
  const sandboxes: Cp1Sandbox[] = [];
  const tasksClients: BloodTasksClient[] = [];
  const workspaceClients: BloodWorkspaceClient[] = [];

  afterEach(async () => {
    for (const c of tasksClients.splice(0)) {
      await c.shutdown();
    }
    for (const c of workspaceClients.splice(0)) {
      await c.shutdown();
    }
    for (const sb of sandboxes.splice(0)) {
      await sb.cleanup();
    }
  }, 60_000);

  it("falls back cleanly when binary is absent under backend='auto' and throws under backend='blood'", () => {
    const missing = "/nonexistent/path/to/yuki-server-missing";
    expect(
      resolveBloodTasksBackend({ backend: "auto", binPath: missing }),
    ).toEqual({ kind: "ts" });
    expect(
      resolveBloodWorkspaceBackend({ backend: "auto", binPath: missing }),
    ).toEqual({ kind: "ts" });
    expect(() =>
      resolveBloodTasksBackend({ backend: "blood", binPath: missing }),
    ).toThrow(/binary not found/iu);
    expect(() =>
      resolveBloodWorkspaceBackend({ backend: "blood", binPath: missing }),
    ).toThrow(/binary not found/iu);
  });

  bloodBinTest(
    "a lock timeout retires uncertain mutations, restores other locks and fences stale releases",
    async () => {
      const cfg = {
        kind: "blood",
        binPath: bloodServerBin,
        timeoutMs: 400,
      } as const;
      const tasks = new BloodTasksClient({
        ...cfg,
        dbPath: null,
        busyTimeoutMs: 2000,
      });
      const workspace = new BloodWorkspaceClient(cfg);
      tasksClients.push(tasks);
      workspaceClients.push(workspace);
      for (const client of [tasks, workspace]) {
        await client.start();
        await client.lockTryAcquire("held");
        const first = requireNonNull(client.pid, "first pid");
        process.kill(first, "SIGSTOP");
        await expect(client.lockTryAcquire("lost")).rejects.toThrow(
          /timed out/u,
        );
        expect(await waitPidGone(first)).toBe(true);
        const [held, lost] = await Promise.all([
          client.lockIsTaking("held"),
          client.lockIsTaking("lost"),
        ]);
        expect([held, lost]).toEqual([true, false]);
        const acquired = await client.lockTryAcquire("lost");
        const token =
          typeof acquired === "boolean"
            ? 0
            : requireNonNull(acquired.token, "holder");
        const second = requireNonNull(client.pid, "second pid");
        process.kill(second, "SIGSTOP");
        await expect(client.lockRelease("lost", token)).rejects.toThrow(
          /timed out/u,
        );
        expect(await waitPidGone(second)).toBe(true);
        const retry = await client.lockTryAcquire("lost");
        expect(typeof retry === "boolean" ? retry : retry.acquired).toBe(true);
        if (client === tasks) {
          expect(await tasks.lockRelease("lost", token)).toBe(false);
        }
        expect(await client.lockIsTaking("lost")).toBe(true);
        expect(await client.lockIsTaking("held")).toBe(true);
      }
    },
    15_000,
  );

  bloodBinTest(
    "a running task can claim a ghost during the workspace-serve query",
    async () => {
      const bloodWorkspace = new BloodWorkspaceClient({
        kind: "blood",
        binPath: bloodServerBin,
        timeoutMs: 3000,
      });
      workspaceClients.push(bloodWorkspace);
      await bloodWorkspace.start();
      const path = "/worktrees/task-1";
      const task = makeTaskRecord("live", 1, "in_progress", path);
      let live = false;
      const unmountLayer = vi.fn(
        async () => ({ outcome: "unmounted" }) as const,
      );
      const result = reclaimMachineLayerSlots({
        machine: { id: "primary", unmountLayer },
        tasks: [],
        getTasks: () => (live ? [task] : []),
        claimed: [],
        getClaimed: () =>
          live ? [{ task, directoryId: "p1", path, branch: null }] : [],
        inventory: {
          leftovers: [],
          layerSlotEntries: [
            {
              workspace: "host:g",
              branch: "g",
              path,
              directoryId: "p1",
              ghost: true,
              retained: false,
            },
          ],
        },
        stopAfterFreeingOne: false,
        hasDirectory: () => true,
        running: () => live,
        isTaking: () => false,
        beginTake: () => undefined,
        endTake: () => undefined,
        onUnmountedClaimed: () => undefined,
        onClearMountedFlag: () => undefined,
        warn: () => undefined,
        bloodWorkspace,
      });
      live = true;
      const { rows } = await result;
      expect(rows).toMatchObject([{ outcome: "skipped", reason: "running" }]);
      expect(unmountLayer).not.toHaveBeenCalled();
    },
  );

  bloodBinTest(
    "verifies lazy single-flight spawn/respawn, 4 MiB line cap, line resync, and clean SIGTERM/EOF exit 0",
    async () => {
      const tasksBackend = resolveBloodTasksBackend({
        backend: "blood",
        binPath: bloodServerBin,
      });
      const wsBackend = resolveBloodWorkspaceBackend({
        backend: "blood",
        binPath: bloodServerBin,
      });
      if (tasksBackend.kind !== "blood" || wsBackend.kind !== "blood") {
        throw new Error("Expected resolved blood backends");
      }

      const tasksClient = new BloodTasksClient(tasksBackend);
      const wsClient = new BloodWorkspaceClient(wsBackend);
      tasksClients.push(tasksClient);
      workspaceClients.push(wsClient);

      // Lazy: neither process is spawned until first RPC.
      expect(tasksClient.pid).toBeNull();
      expect(wsClient.pid).toBeNull();

      // Single-flight concurrent cold start spawns exactly one child each.
      const [tSt1, tSt2] = await Promise.all([
        tasksClient.status(),
        tasksClient.status(),
      ]);
      expect(tSt1.ok).toBe(true);
      expect(tSt2.ok).toBe(true);
      const tasksPid1 = requireNonNull(tasksClient.pid, "tasksClient.pid");

      const [wSt1, wSt2] = await Promise.all([
        wsClient.status(),
        wsClient.status(),
      ]);
      expect(wSt1.ok).toBe(true);
      expect(wSt2.ok).toBe(true);
      const wsPid1 = requireNonNull(wsClient.pid, "wsClient.pid");

      // Fail-fast outbound 4 MiB line-cap check rejects before touching stdin, keeping child alive.
      const huge = "x".repeat(BLOOD_TASKS_MAX_LINE_BYTES + 128);
      await expect(tasksClient.lockTryAcquire(huge)).rejects.toThrow(
        /line cap/iu,
      );
      expect(tasksClient.pid).toBe(tasksPid1);
      const tasksStatusAfterCap = await tasksClient.status();
      expect(tasksStatusAfterCap.ok).toBe(true);

      const hugeWs = "y".repeat(BLOOD_WORKSPACE_MAX_LINE_BYTES + 128);
      await expect(wsClient.dirIdentity(hugeWs)).rejects.toThrow(/line cap/iu);
      expect(wsClient.pid).toBe(wsPid1);
      const wsStatusAfterCap = await wsClient.status();
      expect(wsStatusAfterCap.ok).toBe(true);

      // Unexpected SIGKILL triggers clean single-flight respawn on next RPC.
      process.kill(tasksPid1, "SIGKILL");
      expect(await waitPidGone(tasksPid1, 3000)).toBe(true);
      const [r1, r2] = await Promise.all([
        tasksClient.status(),
        tasksClient.status(),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(tasksClient.pid).not.toBe(tasksPid1);
      const tasksPid2 = requireNonNull(tasksClient.pid, "respawned tasks pid");

      // After shutdown(), process exits cleanly and respawn is strictly disabled.
      await tasksClient.shutdown();
      expect(await waitPidGone(tasksPid2, 3000)).toBe(true);
      expect(tasksClient.closed).toBe(true);
      await expect(tasksClient.status()).rejects.toThrow(/shut down/iu);

      await wsClient.shutdown();
      expect(await waitPidGone(wsPid1, 3000)).toBe(true);
      expect(wsClient.closed).toBe(true);
      await expect(wsClient.status()).rejects.toThrow(/shut down/iu);

      // Direct SIGTERM and stdin EOF exit 0 + line-boundary resync + non-object params rejection.
      const tasksEof = await runProcessExit(
        bloodServerBin,
        ["tasks-serve"],
        (p) => {
          p.stdin?.write(
            Buffer.concat([
              Buffer.from([255, 254, 10]),
              Buffer.from(
                '{"jsonrpc":"2.0","id":76,"method":"tasks.gate","params":123}\n',
              ),
              Buffer.from('{"jsonrpc":"2.0","id":77,"method":"status"}\n'),
            ]),
          );
          p.stdin?.end();
        },
      );
      expect(tasksEof.code).toBe(0);
      expect(tasksEof.stdout).toContain("-32700");
      expect(tasksEof.stdout).toContain('"id":76');
      expect(tasksEof.stdout).toContain("-32602");
      expect(tasksEof.stdout).toContain('"id":77');

      const wsEof = await runProcessExit(
        bloodServerBin,
        ["workspace-serve"],
        (p) => {
          p.stdin?.write(
            Buffer.concat([
              Buffer.from([255, 254, 10]),
              Buffer.from(
                '{"jsonrpc":"2.0","id":87,"method":"workspace.dirIdentity","params":"not-obj"}\n',
              ),
              Buffer.from('{"jsonrpc":"2.0","id":88,"method":"status"}\n'),
            ]),
          );
          p.stdin?.end();
        },
      );
      expect(wsEof.code).toBe(0);
      expect(wsEof.stdout).toContain("-32700");
      expect(wsEof.stdout).toContain('"id":87');
      expect(wsEof.stdout).toContain("-32602");
      expect(wsEof.stdout).toContain('"id":88');

      const tasksTerm = await runProcessExit(
        bloodServerBin,
        ["tasks-serve"],
        (p) => {
          p.stdout?.once("data", () => {
            p.kill("SIGTERM");
          });
          p.stdin?.write('{"jsonrpc":"2.0","id":1,"method":"status"}\n');
        },
      );
      expect(tasksTerm.code).toBe(0);

      const wsTerm = await runProcessExit(
        bloodServerBin,
        ["workspace-serve"],
        (p) => {
          p.stdout?.once("data", () => {
            p.kill("SIGTERM");
          });
          p.stdin?.write('{"jsonrpc":"2.0","id":1,"method":"status"}\n');
        },
      );
      expect(wsTerm.code).toBe(0);
    },
    30_000,
  );

  bloodBinTest(
    "Postmortem 131: concurrent manual + auto cleanup takes exclusive Blood lock once & LayerFS ghost branch protects freshly claimed running task",
    async () => {
      const sandbox = new Cp1Sandbox();
      sandboxes.push(sandbox);
      const root = sandbox.makeTempDir("ys-pm131-");
      const repoDir = join(root, "repo");
      const worktreesRoot = join(root, "worktrees");
      const dbPath = join(root, "host.sqlite");

      initTempGitRepo(repoDir);
      const host = sandbox.openHost(root, dbPath, "fp-pm131");
      const directoryId = bindProjectDirectory(host.store, repoDir);

      const tasksBackend = resolveBloodTasksBackend({
        backend: "blood",
        binPath: bloodServerBin,
        dbPath,
      });
      const wsBackend = resolveBloodWorkspaceBackend({
        backend: "blood",
        binPath: bloodServerBin,
      });
      if (tasksBackend.kind !== "blood" || wsBackend.kind !== "blood") {
        throw new Error("Expected resolved blood backends");
      }
      const bloodTasks = new BloodTasksClient(tasksBackend);
      const bloodWorkspace = new BloodWorkspaceClient(wsBackend);
      tasksClients.push(bloodTasks);
      workspaceClients.push(bloodWorkspace);

      const worktree = await prepareWorktree(hostGit, {
        projectPath: repoDir,
        projectId: "proj-1",
        root: worktreesRoot,
        number: 131,
      });
      const nowMs = Date.now();
      const oldDoneAt = nowMs - 10 * 86_400_000;
      const taskId = "task-pm131";
      const pm131Task: TaskRecord = {
        ...makeTaskRecord(taskId, 131, "done", worktree.path, directoryId),
        updatedAt: oldDoneAt,
      };
      const pm131Project = makeProjectRecord(directoryId, repoDir);

      let takeCalls = 0;
      let clearedWorktree = false;
      const takeEntered = Promise.withResolvers<void>();
      const takeGate = Promise.withResolvers<void>();

      const machine: WorkspaceMachine = {
        id: "primary-blood-cp1",
        name: "Primary",
        online: true,
        inspect: async (inp) => inspectWorktree(hostGit, inp),
        leftovers: async () => ({ leftovers: [] }),
        take: async (inp) => {
          takeCalls += 1;
          takeEntered.resolve();
          await takeGate.promise;
          const res = await bloodWorkspace.safeTakeAway({
            taskId,
            directoryId,
            worktreePath: inp.path,
            ...(inp.projectPath !== undefined
              ? { projectPath: inp.projectPath }
              : {}),
            ...(inp.branch !== undefined ? { branch: inp.branch } : {}),
            discardChanges: inp.discardChanges === true,
            keepIgnoredFiles: inp.keepIgnoredFiles === true,
            deleteBranch: inp.deleteBranch === true,
          });
          return mapBloodTakeOutcome(res, inp.deleteBranch === true);
        },
        removeDead: async () => undefined,
      };

      const cleanup = new WorkspaceCleanup({
        machines: () => [machine],
        tasks: () => (clearedWorktree ? [] : [pm131Task]),
        projects: () => [pm131Project],
        running: () => false,
        hasChildren: () => false,
        letGo: () => undefined,
        clearWorktree: () => {
          clearedWorktree = true;
          return true;
        },
        settings: {
          get: () => ({
            finished: true,
            merged: null,
            idle: null,
            keepIgnoredFiles: true,
            deleteMergedBranch: true,
          }),
          set: () => undefined,
        },
        store: host.store,
        localRoot: worktreesRoot,
        bloodTasks,
        bloodWorkspace,
      });

      const key = `task:${taskId}:${directoryId}`;
      const manualRemove = cleanup.remove([key]);
      await takeEntered.promise;

      // Both Host `#taking` and Blood `TaskCleanupLock` are held right now.
      expect(cleanup.taking(taskId)).toBe(true);
      expect(await bloodTasks.lockIsTaking(taskId)).toBe(true);

      // Concurrent auto cleanup run is rejected synchronously without releasing holder's lock.
      const autoContended = await cleanup.run("run-now", [taskId]);
      expect(autoContended.counts.removed).toBe(0);
      expect(autoContended.rows[0]).toMatchObject({
        key,
        outcome: "kept",
        cause: "run-going",
      });
      // Direct Blood lock acquisition and wrong-token release both fail while lock is held.
      expect(await bloodTasks.lockTryAcquire(taskId)).toEqual({
        acquired: false,
        token: null,
      });
      expect(await bloodTasks.lockRelease(taskId, 999_999)).toBe(false);
      expect(cleanup.taking(taskId)).toBe(true);
      expect(await bloodTasks.lockIsTaking(taskId)).toBe(true);
      expect(takeCalls).toBe(1);

      // Release gate: only the true holder completes removal and releases the Blood lock.
      takeGate.resolve();
      const firstResult = await manualRemove;
      expect(firstResult.rows[0]).toMatchObject({
        key,
        outcome: "removed",
      });
      expect(cleanup.taking(taskId)).toBe(false);
      expect(await bloodTasks.lockIsTaking(taskId)).toBe(false);
      expect(clearedWorktree).toBe(true);
      expect(existsSync(worktree.path)).toBe(false);

      // Part 2: LayerFS ghost branch in `reclaimMachineLayerSlots` wired to Blood `workspace-serve`
      // re-queries live claims across `await unmountLayer` and refuses to unmount a freshly
      // claimed running task!
      const ghostPath1 = join(worktreesRoot, "task-ghost-1");
      const ghostPath2 = join(worktreesRoot, "task-ghost-2");
      const newlyClaimedRunning = makeTaskRecord(
        "t-ghost-reclaimed",
        202,
        "in_progress",
        ghostPath2,
        directoryId,
      );
      const liveClaimedList: {
        task: TaskRecord;
        directoryId: string;
        path: string;
        branch: string | null;
      }[] = [];
      const unmountCalls: string[] = [];

      const reclaimRes = await reclaimMachineLayerSlots({
        machine: {
          id: "primary-pm131",
          unmountLayer: async (path) => {
            unmountCalls.push(path);
            if (path === ghostPath1) {
              // Simulate a brand-new running task claiming ghostPath2 during the async unmount of ghostPath1.
              liveClaimedList.push({
                task: newlyClaimedRunning,
                directoryId,
                path: ghostPath2,
                branch: "yuki/task-202",
              });
            }
            return { outcome: "unmounted" };
          },
        },
        tasks: [],
        getTasks: () =>
          liveClaimedList.length > 0 ? [newlyClaimedRunning] : [],
        claimed: [],
        getClaimed: () => liveClaimedList,
        inventory: {
          leftovers: [],
          layerSlotEntries: [
            {
              workspace: "host:g1",
              branch: "g1",
              path: ghostPath1,
              directoryId,
              ghost: true,
              retained: false,
            },
            {
              workspace: "host:g2",
              branch: "g2",
              path: ghostPath2,
              directoryId,
              ghost: true,
              retained: false,
            },
          ],
        },
        stopAfterFreeingOne: false,
        hasDirectory: (dirId) => dirId === directoryId,
        running: (tid) => tid === newlyClaimedRunning.id,
        isTaking: () => false,
        beginTake: () => undefined,
        endTake: () => undefined,
        onUnmountedClaimed: () => undefined,
        onClearMountedFlag: () => undefined,
        warn: () => undefined,
        bloodWorkspace,
      });

      expect(unmountCalls).toEqual([ghostPath1]);
      expect(reclaimRes.rows).toEqual([
        {
          key: `leftover:primary-pm131:${ghostPath1}`,
          machineId: "primary-pm131",
          outcome: "unmounted",
        },
        {
          key: `task:${newlyClaimedRunning.id}:${directoryId}`,
          machineId: "primary-pm131",
          outcome: "skipped",
          reason: "running",
        },
      ]);

      // Also verify `tasks.recheckLayerfsGhost` directly agrees on the same ghost claim.
      const ghostVerdict = await bloodTasks.recheckLayerfsGhost({
        slot: {
          path: ghostPath2,
          directoryId,
          ghost: true,
          retained: false,
        },
        initialClaimed: [],
        liveClaimed: [
          {
            taskId: newlyClaimedRunning.id,
            directoryId,
            path: ghostPath2,
            finished: false,
            running: true,
          },
        ],
        hostHasDir: true,
      });
      expect(ghostVerdict).toEqual({ action: "skip", reason: "running" });
    },
    45_000,
  );

  bloodBinTest(
    "Postmortem 132: swarm stop-all fences at board tail, invalid worker refuses project root fallback, and rollback preserves replacement draft",
    async () => {
      const sandbox = new Cp1Sandbox();
      sandboxes.push(sandbox);
      const root = sandbox.makeTempDir("ys-pm132-");
      const repoDir = join(root, "project-root");
      const wtDir = join(root, "task-wt");
      const dbPath = join(root, "host.sqlite");

      mkdirSync(repoDir, { recursive: true });
      mkdirSync(wtDir, { recursive: true });
      const host = sandbox.openHost(root, dbPath, "fp-pm132");
      const nowMs = Date.now();
      const swarmId = "sw_pm132_001";
      const workerConvId = "conv-pm132-worker-a";

      host.store.run(
        "INSERT INTO conversation (id, kind, name, project_id, swarm_id, created_at, updated_at) VALUES (?, 'group', ?, 'proj-1', ?, ?, ?)",
        workerConvId,
        "Worker A",
        swarmId,
        nowMs,
        nowMs,
      );
      host.store.run(
        "INSERT INTO participant (conversation_id, agent_id, invited_at) VALUES (?, 'agent-acp', ?)",
        workerConvId,
        nowMs,
      );

      const tasksBackend = resolveBloodTasksBackend({
        backend: "blood",
        binPath: bloodServerBin,
        dbPath,
      });
      const wsBackend = resolveBloodWorkspaceBackend({
        backend: "blood",
        binPath: bloodServerBin,
      });
      if (tasksBackend.kind !== "blood" || wsBackend.kind !== "blood") {
        throw new Error("Expected resolved blood backends");
      }
      const bloodTasks = new BloodTasksClient(tasksBackend);
      const bloodWorkspace = new BloodWorkspaceClient(wsBackend);
      tasksClients.push(bloodTasks);
      workspaceClients.push(bloodWorkspace);

      // Register active swarm with pre-stop mentions (seqs 1 and 2) + invalid/killed/cwd-less workers.
      const reg = await bloodTasks.swarmRegister({
        id: swarmId,
        taskId: "task-132",
        title: "PM132 Swarm",
        projectCwd: repoDir,
        taskCwd: "",
        nextSeq: 3,
        members: [
          {
            name: "coordinator",
            role: "coordinator",
            conversationId: "conv-coord-132",
            agentId: "agent-acp",
            cwd: wtDir,
            lastReadSeq: 2,
          },
          {
            name: "worker-a",
            role: "worker",
            conversationId: workerConvId,
            agentId: "agent-acp",
            cwd: wtDir,
            workdir: wtDir,
            lastReadSeq: 0,
          },
          {
            name: "worker-killed",
            role: "worker",
            conversationId: "conv-pm132-killed",
            agentId: "agent-acp",
            cwd: wtDir,
            killed: true,
          },
          {
            name: "worker-nocwd",
            role: "worker",
            conversationId: "conv-pm132-nocwd",
            agentId: "agent-acp",
            cwd: "",
            workdir: null,
          },
        ],
        posts: [
          { seq: 1, agent: "coordinator", to: ["worker-a"], text: "old 1" },
          { seq: 2, agent: "coordinator", to: ["worker-a"], text: "old 2" },
        ],
      });
      expect(reg.currentSwarmId).toBe(swarmId);

      // 1. Stop-all fences synchronously at board tail = 2.
      const stopPlan = await bloodTasks.swarmStopAll(swarmId);
      expect(stopPlan).toEqual({
        boardTail: 2,
        stopEpoch: 1,
        paused: true,
        activeWorkerConvIds: [workerConvId, "conv-pm132-nocwd"],
      });
      // Old mentions never re-wake while paused.
      expect(await bloodTasks.swarmPendingFor(swarmId, "worker-a")).toEqual([]);
      // Stale delivery commit for old mentions is rejected.
      expect(
        await bloodTasks.swarmCommitDeliveryTx({
          swarmId,
          expectedStopEpoch: 1,
          memberName: "worker-a",
          kind: "wake",
          text: "stale old mention",
          postSeqs: [1, 2],
          sender: "coordinator",
        }),
      ).toEqual({ committed: false });

      // Human resumes with post seq 3 -> old mentions (1, 2) stay fenced; ONLY seq 3 delivers!
      const resumed = await bloodTasks.swarmAppendPost({
        swarmId,
        agent: "you",
        text: "@worker-a resume with new work",
        to: ["worker-a"],
      });
      expect(resumed).toEqual({ seq: 3, paused: false });
      expect(await bloodTasks.swarmPendingFor(swarmId, "worker-a")).toEqual([
        3,
      ]);

      // Injected rollback writes 0 rows in SQLite `swarm_delivery`.
      expect(
        await bloodTasks.swarmCommitDeliveryTx({
          swarmId,
          expectedStopEpoch: 1,
          memberName: "worker-a",
          kind: "wake",
          text: "@worker-a resume with new work",
          postSeqs: [3],
          sender: "you",
          injectFailure: true,
        }),
      ).toEqual({ committed: false });
      expect(
        host.store.get(
          "SELECT woke_at FROM swarm_delivery WHERE swarm_id = ? AND conversation_id = ?",
          swarmId,
          workerConvId,
        ),
      ).toBeUndefined();

      // Real single-writer SQLite tx commits notice + queue + cursor atomically.
      expect(
        await bloodTasks.swarmCommitDeliveryTx({
          swarmId,
          expectedStopEpoch: 1,
          memberName: "worker-a",
          kind: "wake",
          text: "@worker-a resume with new work",
          postSeqs: [3],
          sender: "you",
        }),
      ).toEqual({ committed: true });
      const committedRow = host.store.get(
        "SELECT woke_at, nudged_at FROM swarm_delivery WHERE swarm_id = ? AND conversation_id = ?",
        swarmId,
        workerConvId,
      );
      expect(committedRow).toEqual({ woke_at: 3, nudged_at: 0 });
      const restored = await bloodTasks.swarmRestoreDeliveries(swarmId);
      expect(
        restored.members.find((m) => m.name === "worker-a")?.lastReadSeq,
      ).toBe(3);

      // 2. Invalid/killed/cwd-less/unbound workers NEVER fall back to project root dir!
      expect(
        await bloodTasks.swarmResolveWorkerRoute(workerConvId, true),
      ).toEqual({
        kind: "routed",
        swarmId,
        memberName: "worker-a",
        cwd: wtDir,
      });
      const killedRoute = await bloodTasks.swarmResolveWorkerRoute(
        "conv-pm132-killed",
        true,
      );
      expect(killedRoute).toMatchObject({
        kind: "rejected",
        code: "swarm_worker_unbound",
      });
      const nocwdRoute = await bloodTasks.swarmResolveWorkerRoute(
        "conv-pm132-nocwd",
        true,
      );
      expect(nocwdRoute).toMatchObject({
        kind: "rejected",
        code: "no_workspace",
      });
      const orphanRoute = await bloodTasks.swarmResolveWorkerRoute(
        "conv-orphan-removed",
        true,
      );
      expect(orphanRoute).toMatchObject({
        kind: "rejected",
        code: "swarm_worker_unbound",
      });
      // Stale panel op targeting pre-stop epoch is rejected.
      expect(
        await bloodTasks.swarmVerifyPanelOp({
          swarmId,
          taskId: "task-132",
          expectedStopEpoch: 0,
          expectedNextSeq: 3,
        }),
      ).toMatchObject({ allowed: false, code: "swarm_inactive" });

      // 3. Rollback guarded by live `(dev, ino)` NEVER deletes a replacement draft or trailing-slash symlink.
      const wcDir = join(root, "working-copy");
      const movedDir = join(root, "working-copy-moved");
      mkdirSync(wcDir, { recursive: true });
      const origSwarmId = requireNonNull(
        await bloodTasks.swarmReadDirIdentity(wcDir),
        "origSwarmId",
      );
      const origWsId = requireNonNull(
        await bloodWorkspace.dirIdentity(wcDir),
        "origWsId",
      );

      // Move original away and put a user's replacement draft at the exact same path.
      renameSync(wcDir, movedDir);
      mkdirSync(wcDir, { recursive: true });
      const draftPath = join(wcDir, "draft.txt");
      writeFileSync(draftPath, "precious user draft\n");

      expect(await bloodTasks.swarmSafeRollbackDir(wcDir, origSwarmId)).toBe(
        "preserved_identity_mismatch",
      );
      expect(await bloodWorkspace.safeRollbackDir(wcDir, origWsId)).toBe(
        "aborted_identity_changed",
      );
      expect(readFileSync(draftPath, "utf8")).toBe("precious user draft\n");

      // Trailing-slash symlink pointing to real dir must also be refused.
      const symPath = join(root, "sym-wc");
      symlinkSync(wcDir, symPath);
      const newSwarmId = requireNonNull(
        await bloodTasks.swarmReadDirIdentity(wcDir),
        "newSwarmId",
      );
      expect(
        await bloodTasks.swarmSafeRollbackDir(`${symPath}/`, newSwarmId),
      ).toBe("preserved_unverifiable");
      expect(existsSync(draftPath)).toBe(true);
    },
    30_000,
  );

  bloodBinTest(
    "Postmortem 147: pre-delete live recheck catches late .env.local under keepIgnoredFiles=true, rejects mid-scan consent revocation, and fails closed on EIO/unreadable state",
    async () => {
      const sandbox = new Cp1Sandbox();
      sandboxes.push(sandbox);
      const root = sandbox.makeTempDir("ys-pm147-");
      const repoDir = join(root, "repo");
      const worktreesRoot = join(root, "worktrees");
      const dbPath = join(root, "host.sqlite");

      initTempGitRepo(repoDir);
      writeFileSync(join(repoDir, ".gitignore"), ".env.local\nnode_modules/\n");
      execFileSync(
        "git",
        [
          "-C",
          repoDir,
          "-c",
          "user.name=Tests",
          "-c",
          "user.email=tests@example.invalid",
          "add",
          ".gitignore",
        ],
        { encoding: "utf8" },
      );
      execFileSync(
        "git",
        [
          "-C",
          repoDir,
          "-c",
          "user.name=Tests",
          "-c",
          "user.email=tests@example.invalid",
          "commit",
          "--quiet",
          "-m",
          "ignore node_modules",
        ],
        { encoding: "utf8" },
      );
      const host = sandbox.openHost(root, dbPath, "fp-pm147");
      const directoryId = bindProjectDirectory(host.store, repoDir);

      const wsBackend = resolveBloodWorkspaceBackend({
        backend: "blood",
        binPath: bloodServerBin,
      });
      const tasksBackend = resolveBloodTasksBackend({
        backend: "blood",
        binPath: bloodServerBin,
      });
      if (wsBackend.kind !== "blood" || tasksBackend.kind !== "blood") {
        throw new Error("Expected resolved blood backends");
      }
      const bloodWorkspace = new BloodWorkspaceClient(wsBackend);
      const bloodTasks = new BloodTasksClient(tasksBackend);
      workspaceClients.push(bloodWorkspace);
      tasksClients.push(bloodTasks);

      const worktree = await prepareWorktree(hostGit, {
        projectPath: repoDir,
        projectId: "proj-1",
        root: worktreesRoot,
        number: 147,
      });
      const wtId = requireNonNull(
        await bloodWorkspace.dirIdentity(worktree.path),
        "wtId",
      );
      const wtStatBefore = statSync(worktree.path);

      // Initial check sees 0 at-risk ignored files.
      expect(
        await bloodWorkspace.atRiskIgnoredFiles(worktree.path, repoDir),
      ).toEqual({ count: 0, samplePaths: [], complete: true });

      // Wire real `WorkspaceCleanup` using Blood `workspace.safeTakeAway`.
      const nowMs = Date.now();
      const oldDoneAt = nowMs - 10 * 86_400_000;
      const taskId = "task-pm147";
      const pm147Task: TaskRecord = {
        ...makeTaskRecord(taskId, 147, "done", worktree.path, directoryId),
        updatedAt: oldDoneAt,
      };
      const pm147Project = makeProjectRecord(directoryId, repoDir);

      let clearedWorktree = false;
      let injectLateEnvOnInspect = true;
      const machine: WorkspaceMachine = {
        id: "primary-blood-cp1",
        name: "Primary",
        online: true,
        inspect: async (inp) => {
          const facts = await inspectWorktree(hostGit, inp);
          if (injectLateEnvOnInspect) {
            injectLateEnvOnInspect = false;
            // Create late `.env.local` + regenerable `node_modules/` AFTER initial inspect!
            writeFileSync(
              join(worktree.path, ".env.local"),
              "API_SECRET=late-added\n",
            );
            mkdirSync(join(worktree.path, "node_modules"), { recursive: true });
            writeFileSync(
              join(worktree.path, "node_modules", "index.js"),
              "export default 1;\n",
            );
          }
          return facts;
        },
        leftovers: async () => ({ leftovers: [] }),
        take: async (inp) => {
          const res = await bloodWorkspace.safeTakeAway({
            taskId,
            directoryId,
            worktreePath: inp.path,
            ...(inp.projectPath !== undefined
              ? { projectPath: inp.projectPath }
              : {}),
            expectedDirIdentity: wtId,
            ...(inp.branch !== undefined ? { branch: inp.branch } : {}),
            discardChanges: inp.discardChanges === true,
            keepIgnoredFiles: inp.keepIgnoredFiles === true,
            deleteBranch: inp.deleteBranch === true,
          });
          return mapBloodTakeOutcome(res, inp.deleteBranch === true);
        },
        removeDead: async () => undefined,
      };

      const cleanup = new WorkspaceCleanup({
        machines: () => [machine],
        tasks: () => (clearedWorktree ? [] : [pm147Task]),
        projects: () => [pm147Project],
        running: () => false,
        hasChildren: () => false,
        letGo: () => undefined,
        clearWorktree: () => {
          clearedWorktree = true;
          return true;
        },
        settings: {
          get: () => ({
            finished: true,
            merged: null,
            idle: null,
            keepIgnoredFiles: true,
            deleteMergedBranch: true,
          }),
          set: () => undefined,
        },
        store: host.store,
        localRoot: worktreesRoot,
        bloodTasks,
        bloodWorkspace,
      });

      const key = `task:${taskId}:${directoryId}`;

      // 1. Late `.env.local` added after inspect MUST be caught by Blood live pre-delete recheck.
      const keepRes = await cleanup.remove([key]);
      expect(keepRes.rows).toEqual([
        { key, outcome: "kept", cause: "ignored-files" },
      ]);
      expect(clearedWorktree).toBe(false);
      expect(existsSync(join(worktree.path, ".env.local"))).toBe(true);
      const wtStatAfterKeep = statSync(worktree.path);
      expect(wtStatAfterKeep.dev).toBe(wtStatBefore.dev);
      expect(wtStatAfterKeep.ino).toBe(wtStatBefore.ino);

      // 2. Postmortem 147: dirty worktree where discardChanges consent is revoked during ignored
      //    re-scan MUST refuse forced deletion and preserve the dirty file!
      //    Copy `.env.local` to main checkout first so the supplementary ignored scan passes
      //    and execution reaches the post-scan consent revocation check.
      copyFileSync(
        join(worktree.path, ".env.local"),
        join(repoDir, ".env.local"),
      );
      const dirtyFile = join(worktree.path, "dirty-draft.txt");
      writeFileSync(dirtyFile, "unsaved dirty work\n");
      const revoked = await bloodWorkspace.safeTakeAway({
        taskId,
        directoryId,
        worktreePath: worktree.path,
        projectPath: repoDir,
        expectedDirIdentity: wtId,
        discardChanges: true,
        keepIgnoredFiles: false,
        liveSnapshots: [
          { claims: [], keepIgnoredFiles: false, discardChanges: true },
          { claims: [], keepIgnoredFiles: true, discardChanges: true },
          { claims: [], keepIgnoredFiles: true, discardChanges: false },
        ],
      });
      expect(revoked).toEqual({ outcome: "kept_uncommitted" });
      expect(existsSync(dirtyFile)).toBe(true);

      // 3. EIO / indeterminate state fails closed (preserves workspace!).
      // 3a: Corrupt `.git` pointer inside worktree so `git status` fails -> `kept_unreadable`.
      const gitPointerPath = join(worktree.path, ".git");
      const savedGitPointer = readFileSync(gitPointerPath, "utf8");
      try {
        writeFileSync(
          gitPointerPath,
          "gitdir: /nonexistent/corrupted/eio/gitdir\n",
        );
        const eioGit = await bloodWorkspace.safeTakeAway({
          taskId,
          directoryId,
          worktreePath: worktree.path,
          projectPath: repoDir,
          expectedDirIdentity: wtId,
          discardChanges: true,
          keepIgnoredFiles: false,
        });
        expect(eioGit).toEqual({ outcome: "kept_unreadable" });
        expect(existsSync(worktree.path)).toBe(true);
        expect(existsSync(join(worktree.path, ".env.local"))).toBe(true);
      } finally {
        writeFileSync(gitPointerPath, savedGitPointer);
      }

      // 3b: Unreadable ignored file (`chmod 000`) when non-root produces `complete: false` -> fail closed!
      if (process.getuid?.() !== 0) {
        const secretPath = join(worktree.path, ".env.local");
        chmodSync(secretPath, 0o000);
        try {
          const unreadableRisk = await bloodWorkspace.atRiskIgnoredFiles(
            worktree.path,
            repoDir,
          );
          expect(unreadableRisk.complete).toBe(false);
          const failClosed = await bloodWorkspace.safeTakeAway({
            taskId,
            directoryId,
            worktreePath: worktree.path,
            projectPath: repoDir,
            expectedDirIdentity: wtId,
            discardChanges: true,
            keepIgnoredFiles: true,
          });
          expect(failClosed).toMatchObject({
            outcome: "kept_ignored_files",
            complete: false,
          });
          expect(existsSync(worktree.path)).toBe(true);
        } finally {
          chmodSync(secretPath, 0o600);
        }
      }

      // 4. Finally, with explicit `discardChanges: true` and `discardIgnoredFiles: true`
      //    (and restored valid `.git`), removal succeeds cleanly!
      const finalRes = await cleanup.remove([key], {
        discardChanges: true,
        discardIgnoredFiles: true,
        deleteBranches: true,
      });
      expect(finalRes.rows[0]).toMatchObject({
        key,
        outcome: "removed",
      });
      expect(clearedWorktree).toBe(true);
      expect(existsSync(worktree.path)).toBe(false);
    },
    45_000,
  );

  bloodBinTest(
    "High-fan-in task dependency gate (250+ deps / 400+ edges) runs in O(E) and pre-launch requireDone dep blocks stale dispatch",
    async () => {
      const tasksBackend = resolveBloodTasksBackend({
        backend: "blood",
        binPath: bloodServerBin,
      });
      if (tasksBackend.kind !== "blood") {
        throw new Error("Expected resolved blood tasks backend");
      }
      const bloodTasks = new BloodTasksClient(tasksBackend);
      tasksClients.push(bloodTasks);

      // Build 400 edges referencing 250 unique dependencies (`in_review` = 3).
      // All direct edges have `requireDone = 0` EXCEPT one inherited duplicate edge #325
      // targeting dep #75 with `requireDone = 1` (V-51 OR-merge must keep requireDone=1!).
      const edges: [number, number, number, number][] = [];
      for (let i = 0; i < 400; i += 1) {
        const targetIdx = i % 250;
        const requireDone = i === 325 ? 1 : 0;
        const inherited = i >= 250 ? 1 : 0;
        edges.push([targetIdx, 3 /* in_review */, requireDone, inherited]);
      }

      const t0 = performance.now();
      const gateResult = await bloodTasks.gate(edges);
      const elapsedMs = performance.now() - t0;

      expect(gateResult.uniqueCount).toBe(250);
      expect(gateResult.gateState).toBe(1 /* TASK_GATE_WAITING */);
      expect(gateResult.edges).toHaveLength(250);
      // Dep #75 was OR-merged with requireDone=1 -> waiting (1).
      expect(gateResult.edges[75]).toEqual([75, 1, 1]);
      // Dep #0 has requireDone=0 and status=in_review -> resolved (0).
      expect(gateResult.edges[0]).toEqual([0, 0, 0]);
      // O(E) Blood gate + NDJSON roundtrip stays well below O(E^2) budget.
      expect(elapsedMs).toBeLessThan(2000);

      // Pre-launch check: a mandatory `requireDone: true` dependency added while run is `starting`
      // flips gate to WAITING -> `verifyPreLaunch` blocks launch, defers with `requeue(WAIT_DEPS)`,
      // and preserves pending user inputs.
      const deferred = await bloodTasks.verifyPreLaunch({
        expectedRunId: "run-99",
        expectedTaskId: "task-99",
        current: {
          runId: "run-99",
          taskId: "task-99",
          status: 1 /* TASK_RUN_STARTING */,
          role: 0 /* TASK_ROLE_EXECUTOR */,
          isDeliveryRun: false,
          isInterruptedContinuation: false,
        },
        check: {
          derivesStatus: false,
          waitsForDeps: true,
          depGate: gateResult.gateState /* TASK_GATE_WAITING */,
          laneBusy: false,
          reviewGuarded: false,
          cleanupTaking: false,
          machineKnown: true,
          isRemote: false,
          standing: 0 /* TASK_STANDING_ONLINE */,
        },
        pendingInputs: ["user msg 1", "user msg 2"],
        hasOtherOpenInLane: false,
      });
      expect(deferred).toEqual({
        action: "requeue",
        reason: 2 /* TASK_QUEUE_WAIT_DEPS */,
        defer: {
          finishAsInterrupted: true,
          createQueuedReplacement: true,
          queueReason: 2,
          blockOnCancelled: false,
          preservedInputs: ["user msg 1", "user msg 2"],
        },
      });

      // Stale run identity (run was superseded while awaiting probes) returns `stale` without requeuing.
      const stale = await bloodTasks.verifyPreLaunch({
        expectedRunId: "run-99",
        expectedTaskId: "task-99",
        current: {
          runId: "run-100-newer",
          taskId: "task-99",
          status: 1,
          role: 0,
          isDeliveryRun: false,
          isInterruptedContinuation: false,
        },
        check: {
          derivesStatus: false,
          waitsForDeps: true,
          depGate: 0 /* TASK_GATE_RESOLVED */,
          laneBusy: false,
          reviewGuarded: false,
          cleanupTaking: false,
          machineKnown: true,
          isRemote: false,
          standing: 0,
        },
        pendingInputs: ["user msg 1"],
      });
      expect(stale).toEqual({
        action: "stale",
        defer: {
          finishAsInterrupted: false,
          createQueuedReplacement: false,
          queueReason: 0,
          blockOnCancelled: false,
          preservedInputs: ["user msg 1"],
        },
      });

      // Once dep #75 moves to `done` (5), gate resolves and `verifyPreLaunch` proceeds!
      const resolvedEdges = edges.map(
        ([t, s, r, inh]): [number, number, number, number] => [
          t,
          t === 75 ? 5 /* done */ : s,
          r,
          inh,
        ],
      );
      const resolvedGate = await bloodTasks.gate(resolvedEdges);
      expect(resolvedGate.gateState).toBe(0 /* TASK_GATE_RESOLVED */);

      const proceed = await bloodTasks.verifyPreLaunch({
        expectedRunId: "run-99",
        expectedTaskId: "task-99",
        current: {
          runId: "run-99",
          taskId: "task-99",
          status: 1,
          role: 0,
          isDeliveryRun: false,
          isInterruptedContinuation: false,
        },
        check: {
          derivesStatus: false,
          waitsForDeps: true,
          depGate: resolvedGate.gateState,
          laneBusy: false,
          reviewGuarded: false,
          cleanupTaking: false,
          machineKnown: true,
          isRemote: false,
          standing: 0,
        },
      });
      expect(proceed.action).toBe("proceed");
    },
    30_000,
  );

  bloodBinTest(
    "Regression #460: preserves cleanup locks + monotonic tokens across SIGKILL respawn, keeps DELETE/read-only DB zero-mutation on startup, and deduplicates shared claimedPath LayerFS slots",
    async () => {
      const sandbox = new Cp1Sandbox();
      sandboxes.push(sandbox);
      const root = sandbox.makeTempDir("ys-reg460-");

      // 1. [P0] Cleanup lock durability & monotonic token fencing across SIGKILL respawn.
      const tasksBackend = resolveBloodTasksBackend({
        backend: "blood",
        binPath: bloodServerBin,
      });
      const wsBackend = resolveBloodWorkspaceBackend({
        backend: "blood",
        binPath: bloodServerBin,
      });
      if (tasksBackend.kind !== "blood" || wsBackend.kind !== "blood") {
        throw new Error("Expected resolved blood backends");
      }
      const bloodTasks = new BloodTasksClient(tasksBackend);
      const bloodWorkspace = new BloodWorkspaceClient(wsBackend);
      tasksClients.push(bloodTasks);
      workspaceClients.push(bloodWorkspace);

      const l1 = await bloodTasks.lockTryAcquire("task-crash-1");
      expect(l1).toEqual({ acquired: true, token: 1 });
      const tPid1 = requireNonNull(bloodTasks.pid, "bloodTasks pid1");
      process.kill(tPid1, "SIGKILL");
      expect(await waitPidGone(tPid1, 3000)).toBe(true);

      // Next RPC respawns child and re-hydrates "task-crash-1" lock BEFORE answering!
      expect(await bloodTasks.lockIsTaking("task-crash-1")).toBe(true);
      expect(bloodTasks.pid).not.toBe(tPid1);
      // Ghost recheck sees the re-hydrated lock and skips as busy!
      const ghostBusy = await bloodTasks.recheckLayerfsGhost({
        slot: {
          path: "/layer/crash-1",
          directoryId: "d1",
          ghost: true,
          retained: false,
        },
        initialClaimed: [],
        liveClaimed: [
          {
            taskId: "task-crash-1",
            directoryId: "d1",
            path: "/layer/crash-1",
            finished: true,
            running: false,
          },
        ],
        hostHasDir: true,
      });
      expect(ghostBusy).toEqual({ action: "skip", reason: "busy" });
      // Concurrent Caller B cannot acquire a duplicate lock!
      expect(await bloodTasks.lockTryAcquire("task-crash-1")).toEqual({
        acquired: false,
        token: null,
      });
      // Caller A releases with original token -> succeeds on respawned child.
      const l1Token = requireNonNull(l1.token, "l1.token");
      expect(await bloodTasks.lockRelease("task-crash-1", l1Token)).toBe(true);
      expect(await bloodTasks.lockIsTaking("task-crash-1")).toBe(false);
      // Caller B now acquires a strictly monotonic token (2 !== 1); stale l1.token cannot release it!
      const l2 = await bloodTasks.lockTryAcquire("task-crash-1");
      expect(l2.acquired).toBe(true);
      expect(l2.token).not.toBeNull();
      expect(l2.token).not.toBe(l1Token);
      expect(await bloodTasks.lockRelease("task-crash-1", l1Token)).toBe(false);
      expect(await bloodTasks.lockIsTaking("task-crash-1")).toBe(true);
      expect(
        await bloodTasks.lockRelease(
          "task-crash-1",
          requireNonNull(l2.token, "l2.token"),
        ),
      ).toBe(true);

      // Same durability check on `BloodWorkspaceClient`.
      expect(await bloodWorkspace.lockTryAcquire("task-ws-crash")).toBe(true);
      const wPid1 = requireNonNull(bloodWorkspace.pid, "bloodWorkspace pid1");
      process.kill(wPid1, "SIGKILL");
      expect(await waitPidGone(wPid1, 3000)).toBe(true);
      expect(await bloodWorkspace.lockIsTaking("task-ws-crash")).toBe(true);
      expect(bloodWorkspace.pid).not.toBe(wPid1);
      expect(await bloodWorkspace.lockTryAcquire("task-ws-crash")).toBe(false);
      expect(await bloodWorkspace.lockRelease("task-ws-crash")).toBe(true);
      expect(await bloodWorkspace.lockIsTaking("task-ws-crash")).toBe(false);

      // 2. [P1] Zero-mutation `tasks-serve --db` on DELETE-journal DB & read-only chmod 444/555 DB.
      const roDir = join(root, "ro-db-dir");
      mkdirSync(roDir, { recursive: true });
      const delDbPath = join(roDir, "delete-mode.sqlite");
      const roHost = sandbox.openHost(roDir, delDbPath, "fp-reg460");
      roHost.store.run("PRAGMA journal_mode = DELETE");
      const jmBefore = roHost.store.get("PRAGMA journal_mode");
      expect(jmBefore).toEqual({ journal_mode: "delete" });
      roHost.db.close();

      const bytesBefore = readFileSync(delDbPath);
      const delRun = await runProcessExit(
        bloodServerBin,
        ["tasks-serve", "--db", delDbPath],
        (p) => {
          p.stdin?.write(
            '{"jsonrpc":"2.0","id":1,"method":"status"}\n{"jsonrpc":"2.0","id":2,"method":"shutdown"}\n',
          );
          p.stdin?.end();
        },
      );
      expect(delRun.code).toBe(0);
      expect(delRun.stdout).toContain('"hasDb":true');
      expect(existsSync(`${delDbPath}-wal`)).toBe(false);
      expect(existsSync(`${delDbPath}-shm`)).toBe(false);
      expect(readFileSync(delDbPath).equals(bytesBefore)).toBe(true);

      if (process.getuid?.() !== 0) {
        chmodSync(delDbPath, 0o444);
        chmodSync(roDir, 0o555);
        try {
          const roRun = await runProcessExit(
            bloodServerBin,
            ["tasks-serve", "--db", delDbPath],
            (p) => {
              p.stdin?.write(
                '{"jsonrpc":"2.0","id":10,"method":"status"}\n{"jsonrpc":"2.0","id":11,"method":"swarm.register","params":{"id":"sw_ro","taskId":"t_ro","title":"RO","projectCwd":"/p","taskCwd":"/w","members":[{"name":"w1","role":"worker","conversationId":"c1","agentId":"a1","cwd":"/w"}]}}\n{"jsonrpc":"2.0","id":12,"method":"swarm.restoreDeliveries","params":{"swarmId":"sw_ro"}}\n{"jsonrpc":"2.0","id":13,"method":"shutdown"}\n',
              );
              p.stdin?.end();
            },
          );
          expect(roRun.code).toBe(0);
          expect(roRun.stdout).toContain('"id":10');
          expect(roRun.stdout).toContain('"id":12');
          expect(roRun.stdout).toContain('"members"');
        } finally {
          chmodSync(roDir, 0o755);
          chmodSync(delDbPath, 0o644);
        }
      }

      // 3. [P1] `reclaimMachineLayerSlots` + `workspace.reclaimLayerStep` never re-emits
      //    an already-handled finished task when a second slot shares `claimedPath`.
      const dupPath = join(root, "layer-t1");
      const twoPath = join(root, "layer-t2");
      const tDup = makeTaskRecord("t-dup", 1, "done", dupPath, "d1");
      const tTwo = makeTaskRecord("t-two", 2, "done", twoPath, "d1");
      const unmountCalls: string[] = [];

      const dedupRes = await reclaimMachineLayerSlots({
        machine: {
          id: "m-dedup",
          unmountLayer: async (path) => {
            unmountCalls.push(path);
            return { outcome: "unmounted" };
          },
        },
        tasks: [tDup, tTwo],
        getTasks: () => [tDup, tTwo],
        claimed: [
          { task: tDup, directoryId: "d1", path: dupPath, branch: "yuki/1" },
          { task: tTwo, directoryId: "d1", path: twoPath, branch: "yuki/2" },
        ],
        getClaimed: () => [
          { task: tDup, directoryId: "d1", path: dupPath, branch: "yuki/1" },
          { task: tTwo, directoryId: "d1", path: twoPath, branch: "yuki/2" },
        ],
        inventory: {
          leftovers: [],
          layerMounted: { [dupPath]: true, [twoPath]: true },
          layerSlotEntries: [
            {
              workspace: "host:g1",
              branch: "g1",
              path: dupPath,
              claimedPath: dupPath,
              directoryId: "d1",
              ghost: true,
              retained: false,
            },
            {
              workspace: "host:g1-dup",
              branch: "g1-dup",
              path: dupPath,
              claimedPath: dupPath,
              directoryId: "d1",
              ghost: false,
              retained: false,
            },
          ],
        },
        stopAfterFreeingOne: false,
        hasDirectory: (d) => d === "d1",
        running: () => false,
        isTaking: (tid) => tid === "t-dup",
        beginTake: () => undefined,
        endTake: () => undefined,
        onUnmountedClaimed: () => undefined,
        onClearMountedFlag: () => undefined,
        warn: () => undefined,
        bloodWorkspace,
      });

      expect(unmountCalls).toEqual([twoPath]);
      expect(dedupRes.rows).toEqual([
        {
          key: "task:t-dup:d1",
          machineId: "m-dedup",
          outcome: "skipped",
          reason: "busy",
        },
        {
          key: "task:t-two:d1",
          machineId: "m-dedup",
          outcome: "unmounted",
        },
      ]);
    },
    45_000,
  );
});
