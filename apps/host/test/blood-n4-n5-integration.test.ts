/*
 * Wave 4 N4/N5 Cross-Module Integration Suite (T04 + T05 + T07):
 * Drives a real isolated temporary Git repository + real Host SQLite database (migrated
 * through `0084-swarm-delivery.sql`) + real compiled Blood `yuki-server` (`broker`,
 * `pty-serve`, `tasks-probe`, `workspace-probe`) together across one business path:
 *
 *   1. Multi-dependency TaskGraph gate (T04) -> waiting -> resolved & cycle rejection
 *   2. Worktree creation on real Git repo (T05) + live `(dev, ino)` directory identity
 *   3. Real Host TerminalSet via Blood `yuki-server pty-serve` inside that worktree (T07)
 *      with legacy `@lydell/node-pty` disabled, creating an ignored `.env.local` & reaping
 *      HUP-immune background children with 0 orphans (`ESRCH`)
 *   4. Real Blood Broker `machine.resources` live ACP process-tree attribution (T07 / PM-155)
 *   5. Cleanup lock contention (PM-131) & pre-delete `keepIgnoredFiles` / `dev:ino` re-check
 *      (PM-143 / PM-147) across both Host `WorkspaceCleanup` + `@yuki/reposcan` and Blood
 *      `yuki-server workspace-probe`
 *   6. Swarm stop-all board-tail suppression & `0084` same-tx delivery / client notice parsing
 *      (PM-132 / PM-160) on the same migrated Host SQLite DB
 *   7. Clean teardown with 0 orphan processes
 *
 * Headless only; isolated temp dirs; NEVER touches live `~/.yuki`.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskGraph, type GraphEdge, type GraphTask } from "../src/tasks/graph";
import { bloodPtySupported, legacyNodePty } from "../src/terminal/pty";
import { TerminalSet } from "../src/terminal/set";
import {
  bloodServerBin,
  Cp1Sandbox,
  insertSessionRow,
  isPidAlive,
  mockAcpAgentPath,
  waitPidGone,
} from "./blood-cp1-harness";
import {
  isValidMachineResources,
  samplePrimaryResources,
  verifySwarm0084DeliveryAndStopAll,
} from "./fixtures/blood-n4-swarm-fixture";
import {
  bindProjectDirectory,
  hostGit,
  initTempGitRepo,
  inspectWorktree,
  prepareWorktree,
  runBloodProbe,
  runContendedWorktreeCleanup,
  takeAwayWorktree,
} from "./fixtures/blood-n5-workspace-fixture";

const requireBloodBin = process.env.YUKI_REQUIRE_BLOOD_BIN === "1";
const integrationTest = it.skipIf(
  !bloodPtySupported() || (!requireBloodBin && !existsSync(bloodServerBin)),
);

function makeGraphTask(
  id: string,
  number: number,
  status: GraphTask["status"],
): GraphTask {
  return {
    id,
    number,
    title: `Task ${String(number)}`,
    status,
    projectId: "proj-1",
    workspaceMode: "worktree",
    parentId: null,
  };
}

describe("Wave 4 N4/N5 Cross-Module Integration (T04 + T05 + T07)", () => {
  const savedEnv = new Map<string, string | undefined>();
  const sandboxes: Cp1Sandbox[] = [];

  function setEnv(key: string, value: string | undefined): void {
    if (!savedEnv.has(key)) {
      savedEnv.set(key, process.env[key]);
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const [key, prev] of savedEnv) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    savedEnv.clear();
    for (const sb of sandboxes.splice(0)) {
      await sb.cleanup();
    }
  }, 60_000);

  integrationTest(
    "runs T04 task gate -> T05 worktree -> T07 Blood PTY & broker resources -> PM-131/143/147 cleanup -> PM-132/160 0084 swarm delivery with 0 orphans",
    async () => {
      setEnv("YUKI_PTY_BACKEND", "blood");
      setEnv("YUKI_BLOOD_SERVER_BIN", bloodServerBin);
      const legacySpy = vi
        .spyOn(legacyNodePty, "open")
        .mockImplementation(() => {
          throw new Error(
            "LEGACY @lydell/node-pty INVOKED DURING N4/N5 INTEGRATION RUN",
          );
        });

      const sandbox = new Cp1Sandbox();
      sandboxes.push(sandbox);
      const root = sandbox.makeTempDir("ys-n4n5-");
      const repoDir = join(root, "repo");
      const worktreesRoot = join(root, "worktrees");
      const dbPath = join(root, "host.sqlite");

      initTempGitRepo(repoDir);
      const host = sandbox.openHost(root, dbPath, "fp-n4n5");
      const directoryId = bindProjectDirectory(host.store, repoDir);

      // Confirm migration 0084 (`swarm_delivery`) is applied on this isolated temp DB.
      const migration0084 = host.store.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'swarm_delivery'",
      );
      expect(migration0084).toBeDefined();

      // ------------------------------------------------------------------
      // Stage 1 (T04): Multi-dependency TaskGraph gate + Blood tasks-probe
      // ------------------------------------------------------------------
      const depA = makeGraphTask("t-dep-a", 1, "in_progress");
      const depB = makeGraphTask("t-dep-b", 2, "in_review");
      const taskMain = makeGraphTask("t-main", 3, "todo");
      const edges: GraphEdge[] = [
        { taskId: taskMain.id, dependsOnId: depA.id, requireDone: false },
        { taskId: taskMain.id, dependsOnId: depB.id, requireDone: true },
      ];
      const gatedBefore = new TaskGraph([depA, depB, taskMain], edges);
      expect(gatedBefore.gate(taskMain.id)).toMatchObject({
        state: "waiting",
        waitingOn: [
          expect.objectContaining({ id: depA.id }),
          expect.objectContaining({ id: depB.id }),
        ],
      });
      expect(() => {
        gatedBefore.checkEdge(depA.id, taskMain.id);
      }).toThrow(/cycle|waits for/iu);

      const gatedHalf = new TaskGraph(
        [{ ...depA, status: "done" }, depB, taskMain],
        edges,
      );
      expect(gatedHalf.gate(taskMain.id)).toMatchObject({
        state: "waiting",
        waitingOn: [expect.objectContaining({ id: depB.id })],
      });

      const gatedResolved = new TaskGraph(
        [{ ...depA, status: "done" }, { ...depB, status: "done" }, taskMain],
        edges,
      );
      expect(gatedResolved.gate(taskMain.id)).toEqual({ state: "resolved" });

      const tasksProbeOut = runBloodProbe(bloodServerBin, ["tasks-probe"]);
      expect(tasksProbeOut).toContain("ok tasks-probe");
      expect(tasksProbeOut).toContain("pm131=true/true/true");

      // ------------------------------------------------------------------
      // Stage 2 (T05): Real Git worktree creation & `(dev, ino)` identity
      // ------------------------------------------------------------------
      const worktree = await prepareWorktree(hostGit, {
        projectPath: repoDir,
        projectId: "proj-1",
        root: worktreesRoot,
        number: 3,
      });
      expect(existsSync(worktree.path)).toBe(true);
      expect(worktree.branch).toBe("yuki/task-3");
      const wtStatBefore = statSync(worktree.path);
      const initialFacts = await inspectWorktree(hostGit, {
        path: worktree.path,
        projectPath: repoDir,
        base: "main",
      });
      expect(initialFacts).toMatchObject({
        state: "present",
        branch: "yuki/task-3",
        changed: { staged: 0, unstaged: 0, untracked: 0 },
        ahead: 0,
      });

      // ------------------------------------------------------------------
      // Stage 3 (T07): Real Blood PTY Terminal inside the created worktree
      // ------------------------------------------------------------------
      const chunks: string[] = [];
      const terminalSet = new TerminalSet({
        onData: (_id, text) => {
          chunks.push(text);
        },
        onExit: () => undefined,
      });
      let ptyBgPid = 0;
      let ptyShPid = 0;
      try {
        const info = terminalSet.open({
          tag: taskMain.id,
          spawn: {
            file: "/bin/sh",
            args: [],
            cwd: worktree.path,
            env: {
              PATH: "/usr/bin:/bin",
              HOME: root,
              TERM: "xterm-256color",
            },
          },
          cols: 80,
          rows: 24,
        });
        const said = () => chunks.join("");
        terminalSet.resize(info.terminalId, 119, 37);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 150);
        });
        terminalSet.input(
          info.terminalId,
          `printf 'PWD:%s\\n' "$(pwd)"; printf 'SZ:%s\\n' "$(stty size)"; printf 'SECRET=from-blood-pty\\n' > .env.local; (trap '' HUP; exec sleep 90) & printf 'BG=%s SH=%s\\n' "$!" "$$"\n`,
        );
        await expect.poll(said, { timeout: 10_000 }).toMatch(/BG=\d+ SH=\d+/u);
        expect(said()).toContain(`PWD:${worktree.path}`);
        expect(said()).toContain("SZ:37 119");
        expect(readFileSync(join(worktree.path, ".env.local"), "utf8")).toBe(
          "SECRET=from-blood-pty\n",
        );
        const pids = /BG=(\d+) SH=(\d+)/u.exec(said());
        ptyBgPid = Number(pids?.[1]);
        ptyShPid = Number(pids?.[2]);
        expect(isPidAlive(ptyBgPid)).toBe(true);
        expect(isPidAlive(ptyShPid)).toBe(true);
        sandbox.trackPid(ptyBgPid);
        sandbox.trackPid(ptyShPid);

        await new Promise<void>((resolve) => {
          setTimeout(resolve, 200);
        });
        expect(terminalSet.close(info.terminalId)).toEqual({ closed: true });
        expect(await waitPidGone(ptyShPid, 3000)).toBe(true);
        expect(await waitPidGone(ptyBgPid, 3000)).toBe(true);
        expect(legacySpy).not.toHaveBeenCalled();
      } finally {
        terminalSet.dispose();
      }

      // ------------------------------------------------------------------
      // Stage 4 (T07 / PM-155): Blood broker `machine.resources` in worktree
      // ------------------------------------------------------------------
      const broker = await host.daemon.ensureConnected();
      sandbox.trackPid(broker.hello.pid);
      expect(broker.hello.capabilities).toContain("machine.resources");

      const sessionRec = insertSessionRow(host.store, {
        id: "s-n4n5-wt",
        agentId: "agent-acp",
        runtime: "acp.mock",
        cwd: worktree.path,
        purpose: "task",
        taskId: "task-1",
      });
      const started = await host.sessions.blood.drivers.start(sessionRec, {
        driverProtocol: "acp",
        acpCommand: process.execPath,
        acpArgs: [mockAcpAgentPath, "--session-id", "acp-n4n5-wt"],
      });
      sandbox.trackPid(started.childPid);

      const rawResources = await broker.request("machine.resources", {});
      expect(isValidMachineResources(rawResources.machine)).toBe(true);
      expect(rawResources.platform).toBe("linux");
      expect(rawResources.sessions).toHaveLength(1);
      expect(rawResources.sessions[0]).toMatchObject({
        sessionId: started.nativeId,
        hostId: sessionRec.id,
        runtimeId: sessionRec.runtime,
        cwd: worktree.path,
        memoryKind: "rss-sum",
        quality: "estimated-tree",
      });
      expect(rawResources.sessions[0]?.processCount).toBeGreaterThan(0);
      expect(rawResources.sessions[0]?.memoryBytes).toBeGreaterThan(0);

      const secondSample = await samplePrimaryResources({
        store: host.store,
        wire: host.wire,
        sessions: host.sessions,
        localDaemon: host.daemon,
        dataDir: root,
        sshConfigDir: join(root, "empty-ssh"),
        diskPath: worktree.path,
      });
      expect(secondSample.sessions).toHaveLength(1);
      expect(secondSample.sessions[0]?.cpuCores).toBeGreaterThanOrEqual(0);

      await host.sessions.blood.dispose(sessionRec);
      expect(await waitPidGone(started.childPid ?? 0, 3000)).toBe(true);
      const afterDispose = await broker.request("machine.resources", {});
      expect(afterDispose.totalLiveSessions).toBe(0);

      // ------------------------------------------------------------------
      // Stage 5 (T04 + T05 / PM-131, PM-143, PM-147):
      //   Pre-delete keepIgnoredFiles + dev:ino re-check + cleanup lock contention
      // ------------------------------------------------------------------
      const protectedTake = await takeAwayWorktree(hostGit, {
        path: worktree.path,
        projectPath: repoDir,
        branch: worktree.branch,
        base: "main",
        keepIgnoredFiles: true,
      });
      expect(protectedTake).toEqual({
        result: "kept",
        why: "ignored-files",
      });
      expect(existsSync(join(worktree.path, ".env.local"))).toBe(true);
      const wtStatProtected = statSync(worktree.path);
      expect(wtStatProtected.dev).toBe(wtStatBefore.dev);
      expect(wtStatProtected.ino).toBe(wtStatBefore.ino);

      const wsProbeDir = join(root, "ws-probe");
      mkdirSync(wsProbeDir, { recursive: true });
      const wsProbeOut = runBloodProbe(bloodServerBin, [
        "workspace-probe",
        "--dir",
        wsProbeDir,
      ]);
      expect(wsProbeOut).toContain("ok workspace");
      expect(wsProbeOut).toContain("late_env_preserved=true");
      expect(wsProbeOut).toContain("reclaimed_aborted=true");
      expect(wsProbeOut).toContain("identity_aborted=true");
      expect(wsProbeOut).toContain("rollback_guarded=true");
      expect(wsProbeOut).toContain("layerfs_ghost_protected=true");

      copyFileSync(
        join(worktree.path, ".env.local"),
        join(repoDir, ".env.local"),
      );
      const nowMs = Date.now();
      const cleanupResult = await runContendedWorktreeCleanup({
        store: host.store,
        taskId: taskMain.id,
        directoryId,
        worktreePath: worktree.path,
        branch: worktree.branch,
        worktreesRoot,
        nowMs,
      });
      expect(cleanupResult.contendedOutcome).not.toBe("removed");
      expect(cleanupResult.lockedDuringContention).toBe(true);
      expect(cleanupResult.takeCalls).toBe(1);
      expect(cleanupResult.firstOutcome).toBe("removed");
      expect(cleanupResult.unlockedAfter).toBe(true);
      expect(cleanupResult.clearedWorktree).toBe(true);
      expect(existsSync(worktree.path)).toBe(false);

      // ------------------------------------------------------------------
      // Stage 6 (T04 / PM-132 & PM-160): Swarm stop-all & 0084 same-tx delivery
      // ------------------------------------------------------------------
      const swarmProof = verifySwarm0084DeliveryAndStopAll({
        root,
        repoDir,
        store: host.store,
        nowMs,
      });
      expect(swarmProof.rolledBackCallbackRan).toBe(false);
      expect(swarmProof.rowAbsentAfterRollback).toBe(true);
      expect(swarmProof.deliveryCommitted).toBe(true);
      expect(swarmProof.notice).toEqual({
        kind: "swarmDelivery",
        swarmId: "sw_0000004507",
        swarmTitle: "N4N5 Integration Swarm",
        deliveryKind: "wake",
        postSeqs: [2, 3],
        from: "coordinator",
        body: "@worker-a handle post 2 and 3",
      });
      expect(swarmProof.participantFound).toBe(true);
      expect(swarmProof.queuedReplies).toBe(1);
      expect(swarmProof.pausedAfterReload).toBe(true);
      expect(swarmProof.lastReadAfterReload).toBe(3);
      expect(swarmProof.postStopPendingSeqs).toEqual([4]);

      // ------------------------------------------------------------------
      // Stage 7: Clean teardown with 0 orphans
      // ------------------------------------------------------------------
      const brokerPid = broker.hello.pid;
      await host.daemon.stopBroker(true);
      expect(await waitPidGone(brokerPid, 3000)).toBe(true);
      expect(isPidAlive(ptyShPid)).toBe(false);
      expect(isPidAlive(ptyBgPid)).toBe(false);
      expect(legacySpy).not.toHaveBeenCalled();
    },
    60_000,
  );
});
