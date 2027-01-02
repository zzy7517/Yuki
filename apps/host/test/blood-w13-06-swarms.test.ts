/**
 * Wave 13-06 Task Swarm Coordinator, Multi-Worker Execution, Full-Stop Fence
 * & Lost-Dir Reporting End-to-End Integration Suite.
 *
 * Uses real `@yuki/client-transport` Wire + compiled `yuki-server host`
 * + `mock-acp-agent.mjs` + real SQLite (84 migrations, ZERO DDL drift).
 * Strictly isolated temp HOME & dataDir only. NEVER touches `~/.yuki`.
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { openDatabase } from "./host-database";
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
const tempBaseDir = process.env.TMPDIR ?? "/tmp";
const mockAcpPath = new URL("fixtures/mock-acp-agent.mjs", import.meta.url)
  .pathname;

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

function asStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNum(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object, got: ${raw.slice(0, 120)}`);
  }
  return parsed;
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

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 10_000,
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

async function wireCallRecord(
  client: LiveWireClient,
  target: string,
  action: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res: unknown = await client.wire.call(target, action, args);
  if (!isRecord(res)) {
    throw new Error(`Expected object result from ${target}.${action}`);
  }
  return res;
}

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: LiveWireClient[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

function isolatedEnv(homeDir: string): NodeJS.ProcessEnv {
  const sqliteLib = resolveTestSqliteLib();
  return {
    ...process.env,
    HOME: homeDir,
    ...(sqliteLib !== undefined ? { YUKI_SQLITE_LIB: sqliteLib } : {}),
  };
}

async function startTestHost(
  dataDir: string,
  homeDir: string,
): Promise<StandaloneBloodHostHandle> {
  const handle = await launchStandaloneBloodHost({
    dataDir,
    port: 0,
    bloodServerBin,
    sqliteLib: resolveTestSqliteLib(),
    env: isolatedEnv(homeDir),
    acpCmd: process.execPath,
    acpArgs: [mockAcpPath, "--unique-session", "--load-session"],
  });
  hosts.push(handle);
  return handle;
}

async function seedSwarmTask(
  client: LiveWireClient,
  repoDir: string,
  title: string,
): Promise<{
  agentId: string;
  projectId: string;
  taskId: string;
  swarmId: string;
  taskRunId: string;
  coordConvId: string;
  coordSessionId: string;
}> {
  const resolved = await wireCallRecord(client, "agents", "resolveRuntime", {
    runtime: "codex",
  });
  const agentObj = isRecord(resolved.agent) ? resolved.agent : {};
  const agentId = asStr(agentObj.id);
  expect(agentId).not.toBe("");

  const projRes = await wireCallRecord(client, "projects", "create", {
    name: `Proj-${title}`,
    path: repoDir,
  });
  const projObj = isRecord(projRes.project) ? projRes.project : {};
  const projectId = asStr(projObj.id);
  const dirId =
    Array.isArray(projObj.directories) && isRecord(projObj.directories[0])
      ? asStr(projObj.directories[0].id)
      : undefined;
  expect(projectId).not.toBe("");

  const taskCreate = await wireCallRecord(client, "tasks", "create", {
    projectId,
    tasks: [
      {
        projectId,
        directoryId: dirId,
        workspaceMode: "direct",
        title,
        description: `Swarm task: ${title}`,
        assignee: agentId,
      },
    ],
  });
  const taskId =
    Array.isArray(taskCreate.tasks) && isRecord(taskCreate.tasks[0])
      ? asStr(taskCreate.tasks[0].id)
      : "";
  expect(taskId).not.toBe("");

  await wireCallRecord(client, "tasks", "enableSwarm", { taskId });

  const bound = await wireCallRecord(client, "swarms", "bindCoordinator", {
    taskId,
    taskRunId: `trun-${taskId}`,
  });
  const swarmId = asStr(bound.swarmId);
  const taskRunId = asStr(bound.taskRunId);
  const coordConvId = asStr(bound.coordinatorConversationId);
  const coordSessionId = asStr(bound.coordinatorSessionId);
  expect(swarmId).toMatch(/^sw_/u);
  expect(taskRunId).toBe(`trun-${taskId}`);
  expect(coordConvId).not.toBe("");
  expect(coordSessionId).not.toBe("");

  return {
    agentId,
    projectId,
    taskId,
    swarmId,
    taskRunId,
    coordConvId,
    coordSessionId,
  };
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

const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

describe.skipIf(!hasBloodBin)(
  "W13-06 Task Swarm Coordinator, Multi-Worker Execution, Full-Stop Fence & Lost-Dir Reporting",
  () => {
    it("runs full ADR-0014 multi-worker parallel ACP execution, @member/@group/@all mention routing, subtask aggregation & preserves 0084 downgradeSafe", async () => {
      const homeDir = makeTempDir("yuki-w13-06-home-");
      const dataDir = makeTempDir("yuki-w13-06-data-");
      const repoDir = makeTempDir("yuki-w13-06-repo-");
      const groupWorkDir = mkdtempSync(join(repoDir, "yuki-w13-06-group-"));
      const reviewerWorkDir = mkdtempSync(join(repoDir, "yuki-w13-06-rev-"));
      writeFileSync(join(repoDir, "README.md"), "# W13-06 Swarm\n", "utf8");

      const host = await startTestHost(dataDir, homeDir);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const { agentId, taskId, swarmId, taskRunId, coordConvId } =
        await seedSwarmTask(client, repoDir, "Parallel Swarm");

      await expect(
        client.wire.call("swarms", "add", {
          swarmId,
          name: "outside",
          agentId,
          workdir: homeDir,
        }),
      ).rejects.toThrow();

      // Spawn numbered worker group `worker-1`, `worker-2` + single worker `reviewer`.
      const spawnGroup = await wireCallRecord(client, "swarms", "add", {
        swarmId,
        name: "worker",
        n: 2,
        agentId,
        workdir: groupWorkDir,
      });
      const groupMembers = Array.isArray(spawnGroup.members)
        ? spawnGroup.members.map(asStr)
        : [];
      const groupSessions = Array.isArray(spawnGroup.sessionIds)
        ? spawnGroup.sessionIds.map(asStr)
        : [];
      const groupConvs = Array.isArray(spawnGroup.conversationIds)
        ? spawnGroup.conversationIds.map(asStr)
        : [];
      const groupRunRefs = Array.isArray(spawnGroup.runRefs)
        ? spawnGroup.runRefs
        : [];
      expect(groupMembers).toEqual(["worker-1", "worker-2"]);
      expect(new Set(groupSessions).size).toBe(2);
      expect(new Set(groupConvs).size).toBe(2);
      expect(groupRunRefs.length).toBe(2);
      for (const rr of groupRunRefs) {
        expect(isRecord(rr)).toBe(true);
        if (isRecord(rr)) {
          expect(rr.sourceKind).toBe("task");
          expect(rr.sourceId).toBe(taskRunId);
        }
      }

      const spawnReviewer = await wireCallRecord(client, "swarms", "add", {
        swarmId,
        name: "reviewer",
        agentId,
        workdir: reviewerWorkDir,
      });
      const revConvs = Array.isArray(spawnReviewer.conversationIds)
        ? spawnReviewer.conversationIds.map(asStr)
        : [];
      const revSessions = Array.isArray(spawnReviewer.sessionIds)
        ? spawnReviewer.sessionIds.map(asStr)
        : [];
      expect(revConvs.length).toBe(1);
      expect(revSessions.length).toBe(1);
      const w1Conv = groupConvs[0] ?? "";
      const w2Conv = groupConvs[1] ?? "";
      const revConv = revConvs[0] ?? "";
      const w1Sess = groupSessions[0] ?? "";
      const w2Sess = groupSessions[1] ?? "";
      const revSess = revSessions[0] ?? "";

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        // ADR-0014 §6: Worker conversations are hidden (swarm_id = swarmId, task_id IS NULL, own_context = 1).
        for (const cid of [w1Conv, w2Conv, revConv]) {
          const crow = db
            .prepare(
              "SELECT swarm_id, task_id, own_context FROM conversation WHERE id = ?",
            )
            .get(cid);
          expect(crow?.swarm_id).toBe(swarmId);
          expect(crow?.task_id).toBeNull();
          expect(crow?.own_context).toBe(1);
        }

        // 1. `@group` routing (`@worker`): wakes BOTH `worker-1` and `worker-2` in parallel, NOT `reviewer`!
        const groupPost = await wireCallRecord(client, "swarms", "post", {
          swarmId,
          text: "@worker delayed-turn:150:12:18:parallel-group-ok",
        });
        const postObj = isRecord(groupPost.post) ? groupPost.post : {};
        expect(postObj.agent).toBe("you");
        expect(postObj.to).toEqual(["worker-1", "worker-2"]);

        await waitUntil(() => {
          const m1 = db
            .prepare(
              "SELECT status, text FROM message WHERE conversation_id = ? AND author = 'agent' ORDER BY seq DESC LIMIT 1",
            )
            .get(w1Conv);
          const m2 = db
            .prepare(
              "SELECT status, text FROM message WHERE conversation_id = ? AND author = 'agent' ORDER BY seq DESC LIMIT 1",
            )
            .get(w2Conv);
          return m1?.status === "done" && m2?.status === "done";
        }, "both group workers finish parallel ACP execution");

        const w1Reply = db
          .prepare(
            "SELECT text FROM message WHERE conversation_id = ? AND author = 'agent' ORDER BY seq DESC LIMIT 1",
          )
          .get(w1Conv);
        const w2Reply = db
          .prepare(
            "SELECT text FROM message WHERE conversation_id = ? AND author = 'agent' ORDER BY seq DESC LIMIT 1",
          )
          .get(w2Conv);
        expect(asStr(w1Reply?.text)).toContain("parallel-group-ok");
        expect(asStr(w2Reply?.text)).toContain("parallel-group-ok");

        // Distinct Yuki sessions & distinct ACP native_ids, running in worker workdirs!
        const s1 = db
          .prepare("SELECT native_id, cwd FROM session WHERE id = ?")
          .get(w1Sess);
        const s2 = db
          .prepare("SELECT native_id, cwd FROM session WHERE id = ?")
          .get(w2Sess);
        expect(asStr(s1?.native_id)).not.toBe("");
        expect(asStr(s2?.native_id)).not.toBe("");
        expect(s1?.native_id).not.toBe(s2?.native_id);
        expect(s1?.cwd).toBe(groupWorkDir);
        expect(s2?.cwd).toBe(groupWorkDir);

        // `reviewer` was NOT addressed by `@worker` -> ZERO agent replies!
        expect(
          Number(
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM message WHERE conversation_id = ? AND author = 'agent'",
              )
              .get(revConv)?.n ?? 0,
          ),
        ).toBe(0);

        // 2. `@member` routing (`@reviewer`): wakes ONLY `reviewer` in `reviewerWorkDir`.
        await wireCallRecord(client, "swarms", "post", {
          swarmId,
          text: "@reviewer delayed-turn:80:7:9:reviewer-only-ok",
        });
        await waitUntil(
          () =>
            db
              .prepare(
                "SELECT status FROM message WHERE conversation_id = ? AND author = 'agent' ORDER BY seq DESC LIMIT 1",
              )
              .get(revConv)?.status === "done",
          "reviewer completes ACP turn",
        );
        const sRev = db
          .prepare("SELECT native_id, cwd FROM session WHERE id = ?")
          .get(revSess);
        expect(sRev?.cwd).toBe(reviewerWorkDir);
        expect(asStr(sRev?.native_id)).not.toBe("");

        // 3. Workers post subtask `[done]` reports -> Coordinator woken & subtask aggregation complete!
        await wireCallRecord(client, "swarms", "memberPost", {
          swarmId,
          conversationId: w1Conv,
          text: "@coordinator [done] part-1 implemented",
        });
        await wireCallRecord(client, "swarms", "memberPost", {
          swarmId,
          conversationId: w2Conv,
          text: "@coordinator [done] part-2 verified",
        });
        await wireCallRecord(client, "swarms", "memberPost", {
          swarmId,
          conversationId: revConv,
          text: "@coordinator [done] review approved",
        });

        const statusRes = await wireCallRecord(client, "swarms", "status", {
          swarmId,
        });
        expect(statusRes.totalWorkers).toBe(3);
        expect(statusRes.doneWorkers).toBe(3);
        expect(statusRes.failedWorkers).toBe(0);
        expect(statusRes.allWorkersDone).toBe(true);
        expect(statusRes.coordinatorDone).toBe(false);

        // Verify coordinator received durable swarm_delivery + conversation_input wake.
        const coordDeliv = db
          .prepare(
            "SELECT woke_at FROM swarm_delivery WHERE swarm_id = ? AND conversation_id = ?",
          )
          .get(swarmId, coordConvId);
        expect(asNum(coordDeliv?.woke_at)).toBeGreaterThanOrEqual(3);

        await waitUntil(() => {
          const completed = db
            .prepare(
              "SELECT COUNT(*) AS n FROM task_run r JOIN session s ON s.id=r.session_id WHERE r.task_id=? AND r.status='completed' AND s.native_id IS NOT NULL",
            )
            .get(taskId);
          return asNum(completed?.n) >= 1;
        }, "coordinator received board message through task ACP");
        expect(
          db.prepare("SELECT status FROM task WHERE id=?").get(taskId)?.status,
        ).toBe("in_progress");
        // Verify snapshot `plan.tasks` exposes aggregated subtask summaries.
        const snap = await wireCallRecord(client, "swarms", "get", { swarmId });
        const planObj = isRecord(snap.plan) ? snap.plan : {};
        const planTasks = isRecord(planObj.tasks) ? planObj.tasks : {};
        expect(asStr(planTasks["worker-1"])).toContain("part-1 implemented");
        expect(asStr(planTasks["worker-2"])).toContain("part-2 verified");
        expect(asStr(planTasks.reviewer)).toContain("review approved");

        // 4. Coordinator posts bare `[done]` summary -> Swarm done & task transitions to `in_review`!
        const coordDone = await wireCallRecord(client, "swarms", "memberPost", {
          swarmId,
          conversationId: coordConvId,
          text: "[done] All 3 worker subtasks aggregated",
        });
        expect(coordDone.coordinatorCompletedTask).toBe(true);
        expect(
          db.prepare("SELECT status FROM task WHERE id = ?").get(taskId)
            ?.status,
        ).toBe("in_review");

        // 5. Verify ZERO DDL drift (`0084` downgradeSafe: true).
        const snapPath = join(dataDir, "w13-06-db.snap.json");
        const writeSnap = spawnSync(
          bloodServerBin,
          [
            "db-check",
            "--db",
            join(dataDir, "yuki.sqlite"),
            "--write-snapshot",
            snapPath,
          ],
          { encoding: "utf8", env: isolatedEnv(homeDir) },
        );
        expect(writeSnap.status).toBe(0);
        const verifySnap = spawnSync(
          bloodServerBin,
          [
            "db-check",
            "--db",
            join(dataDir, "yuki.sqlite"),
            "--snapshot",
            snapPath,
          ],
          { encoding: "utf8", env: isolatedEnv(homeDir) },
        );
        expect(verifySnap.status).toBe(0);
        const report = parseJsonRecord(verifySnap.stdout.trim());
        expect(report.ok).toBe(true);
        expect(report.downgradeSafe).toBe(true);
      } finally {
        db.close();
      }
    }, 35_000);

    it("enforces full-stop fence (stop_epoch + board_tail in swarm_delivery BEFORE termination) across real host restarts with ZERO re-wakes", async () => {
      const homeDir = makeTempDir("yuki-w13-06-stop-home-");
      const dataDir = makeTempDir("yuki-w13-06-stop-data-");
      const repoDir = makeTempDir("yuki-w13-06-stop-repo-");
      const workerDir = mkdtempSync(join(repoDir, "yuki-w13-06-stop-wd-"));
      writeFileSync(join(repoDir, "README.md"), "# W13-06 Stop\n", "utf8");

      // Host #1: create swarm, spawn worker-1 & worker-2, run pre-stop message, then full-stop!
      const host1 = await startTestHost(dataDir, homeDir);
      const client1 = connectRealWire(host1.wsUrl);
      clients.push(client1);
      await client1.greeted;

      const { agentId, taskId, swarmId } = await seedSwarmTask(
        client1,
        repoDir,
        "Full-Stop Swarm",
      );
      const spawned = await wireCallRecord(client1, "swarms", "add", {
        swarmId,
        name: "worker",
        n: 2,
        agentId,
        workdir: workerDir,
      });
      const convs = Array.isArray(spawned.conversationIds)
        ? spawned.conversationIds.map(asStr)
        : [];
      const w1Conv = convs[0] ?? "";
      const w2Conv = convs[1] ?? "";

      await wireCallRecord(client1, "swarms", "post", {
        swarmId,
        text: "@worker delayed-turn:120:5:7:pre-stop-work",
      });
      const db1 = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        await waitUntil(() => {
          const c1 = Number(
            db1
              .prepare(
                "SELECT COUNT(*) AS n FROM message WHERE conversation_id = ? AND author = 'agent' AND status = 'done'",
              )
              .get(w1Conv)?.n ?? 0,
          );
          const c2 = Number(
            db1
              .prepare(
                "SELECT COUNT(*) AS n FROM message WHERE conversation_id = ? AND author = 'agent' AND status = 'done'",
              )
              .get(w2Conv)?.n ?? 0,
          );
          return c1 === 1 && c2 === 1;
        }, "pre-stop turns complete on both workers");
      } finally {
        db1.close();
      }

      // Use the same public stop operation as the task panel.
      const stopRes = await wireCallRecord(client1, "tasks", "stop", {
        taskId,
      });
      expect(stopRes.stoppedWorkers).toEqual(["worker-1", "worker-2"]);

      // Shut down Host #1 completely to simulate a real process restart!
      client1.close();
      await host1.stop();
      hosts.pop();

      // Host #2: cold restart against the EXACT same dataDir!
      const host2 = await startTestHost(dataDir, homeDir);
      const client2 = connectRealWire(host2.wsUrl);
      clients.push(client2);
      await client2.greeted;

      const afterRestartSnap = await wireCallRecord(client2, "swarms", "get", {
        swarmId,
      });
      const membersAfterRestart = Array.isArray(afterRestartSnap.members)
        ? afterRestartSnap.members
        : [];
      expect(membersAfterRestart.length).toBe(3);
      for (const m of membersAfterRestart) {
        if (isRecord(m)) {
          expect(m.state).toBe("stopped");
          expect(m.unread).toBe(0);
        }
      }

      // Attempting wake dispatch after restart MUST suppress old messages (`seq <= board_tail`) with ZERO re-wakes!
      const replayWake = await wireCallRecord(
        client2,
        "swarms",
        "dispatchWakes",
        { swarmId },
      );
      expect(replayWake.suppressedByFence).toBe(true);
      expect(replayWake.wokenMembers).toEqual([]);

      const db2 = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        // Verify durable fence + swarm_delivery persisted cleanly across restart.
        const fenceRow = db2
          .prepare(
            "SELECT stop_epoch, paused, stop_board_tail FROM swarm WHERE id = ?",
          )
          .get(swarmId);
        expect(isRecord(fenceRow)).toBe(true);
        if (isRecord(fenceRow)) {
          expect(fenceRow.stop_epoch).toBe(1);
          expect(fenceRow.paused).toBe(1);
          expect(asNum(fenceRow.stop_board_tail)).toBeGreaterThanOrEqual(1);
        }

        expect(
          Number(
            db2
              .prepare(
                "SELECT COUNT(*) AS n FROM message WHERE conversation_id = ? AND author = 'agent'",
              )
              .get(w1Conv)?.n ?? 0,
          ),
        ).toBe(1);
        expect(
          Number(
            db2
              .prepare(
                "SELECT COUNT(*) AS n FROM message WHERE conversation_id = ? AND author = 'agent'",
              )
              .get(w2Conv)?.n ?? 0,
          ),
        ).toBe(1);

        // A NEW post-stop human mention to `@worker-1` unpauses and delivers ONLY the new message (never old)!
        await wireCallRecord(client2, "swarms", "post", {
          swarmId,
          text: "@worker-1 delayed-turn:80:6:8:post-stop-fresh",
        });
        await waitUntil(
          () =>
            Number(
              db2
                .prepare(
                  "SELECT COUNT(*) AS n FROM message WHERE conversation_id = ? AND author = 'agent' AND status = 'done'",
                )
                .get(w1Conv)?.n ?? 0,
            ) === 2,
          "worker-1 runs fresh post-stop turn",
        );
        // `worker-2` MUST still have ONLY 1 reply (old pre-stop message never re-delivered!).
        expect(
          Number(
            db2
              .prepare(
                "SELECT COUNT(*) AS n FROM message WHERE conversation_id = ? AND author = 'agent'",
              )
              .get(w2Conv)?.n ?? 0,
          ),
        ).toBe(1);

        // Now call `swarms.end` (full-stop + done fence) and restart into Host #3!
        const endRes = await wireCallRecord(client2, "swarms", "end", {
          swarmId,
          summary: "Ended cleanly with fence",
        });
        const doneObj = isRecord(endRes.done) ? endRes.done : {};
        const doneSeq = asNum(doneObj.seq);
        expect(doneSeq).toBeGreaterThanOrEqual(2);
        expect(
          db2.prepare("SELECT status FROM task WHERE id = ?").get(taskId)
            ?.status,
        ).toBe("in_review");
        const w1Deliv = db2
          .prepare(
            "SELECT woke_at FROM swarm_delivery WHERE swarm_id = ? AND conversation_id = ?",
          )
          .get(swarmId, w1Conv);
        expect(asNum(w1Deliv?.woke_at)).toBeGreaterThanOrEqual(doneSeq);
      } finally {
        db2.close();
      }

      // Stop Host #2 and launch Host #3 to verify `swarms.end` fence survives restart with ZERO re-wakes!
      client2.close();
      await host2.stop();
      hosts.pop();

      const host3 = await startTestHost(dataDir, homeDir);
      const client3 = connectRealWire(host3.wsUrl);
      clients.push(client3);
      await client3.greeted;

      const wakeAfterEnd = await wireCallRecord(
        client3,
        "swarms",
        "dispatchWakes",
        { swarmId },
      );
      expect(wakeAfterEnd.suppressedByFence).toBe(true);
      expect(wakeAfterEnd.wokenMembers).toEqual([]);
    }, 40_000);

    it("detects lost worker directories (deleted, replaced dev:ino, symlink swap), stops affected workers cleanly, and posts explicit board failure reports", async () => {
      const homeDir = makeTempDir("yuki-w13-06-dir-home-");
      const dataDir = makeTempDir("yuki-w13-06-dir-data-");
      const repoDir = makeTempDir("yuki-w13-06-dir-repo-");
      const liveDir = mkdtempSync(join(repoDir, "yuki-w13-06-live-"));
      const delDir = mkdtempSync(join(repoDir, "yuki-w13-06-del-"));
      const swapDir = mkdtempSync(join(repoDir, "yuki-w13-06-swap-"));
      const linkDir = mkdtempSync(join(repoDir, "yuki-w13-06-link-"));
      const decoyDir = makeTempDir("yuki-w13-06-decoy-");
      writeFileSync(join(repoDir, "README.md"), "# W13-06 LostDir\n", "utf8");

      const host = await startTestHost(dataDir, homeDir);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const { agentId, swarmId } = await seedSwarmTask(
        client,
        repoDir,
        "Lost-Dir Swarm",
      );

      const sLive = await wireCallRecord(client, "swarms", "add", {
        swarmId,
        name: "worker-live",
        agentId,
        workdir: liveDir,
      });
      const sDel = await wireCallRecord(client, "swarms", "add", {
        swarmId,
        name: "worker-del",
        agentId,
        workdir: delDir,
      });
      const sSwap = await wireCallRecord(client, "swarms", "add", {
        swarmId,
        name: "worker-swap",
        agentId,
        workdir: swapDir,
      });
      const sLink = await wireCallRecord(client, "swarms", "add", {
        swarmId,
        name: "worker-link",
        agentId,
        workdir: linkDir,
      });

      const liveConv = Array.isArray(sLive.conversationIds)
        ? asStr(sLive.conversationIds[0])
        : "";
      const delConv = Array.isArray(sDel.conversationIds)
        ? asStr(sDel.conversationIds[0])
        : "";
      const swapConv = Array.isArray(sSwap.conversationIds)
        ? asStr(sSwap.conversationIds[0])
        : "";
      const linkConv = Array.isArray(sLink.conversationIds)
        ? asStr(sLink.conversationIds[0])
        : "";

      // Corrupt 3 worker directories BEFORE waking:
      // 1. Delete `delDir` completely.
      rmSync(delDir, { recursive: true, force: true });
      // 2. Rename `swapDir` away and create a brand-new directory at the same path (different inode!).
      const movedSwap = `${swapDir}-orig`;
      renameSync(swapDir, movedSwap);
      tempDirs.push(movedSwap);
      mkdirSync(swapDir);
      // 3. Replace `linkDir` with a symlink pointing to `decoyDir`.
      rmSync(linkDir, { recursive: true, force: true });
      symlinkSync(decoyDir, linkDir);

      // Post `@all` — ONLY `worker-live` may execute; all 3 corrupted workers MUST stop cleanly & report!
      await wireCallRecord(client, "swarms", "post", {
        swarmId,
        text: "@all delayed-turn:80:4:6:live-only-exec",
      });

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        await waitUntil(
          () =>
            db
              .prepare(
                "SELECT status FROM message WHERE conversation_id = ? AND author = 'agent' ORDER BY seq DESC LIMIT 1",
              )
              .get(liveConv)?.status === "done",
          "healthy worker-live executes ACP turn",
        );

        // ZERO ACP replies executed for any of the 3 lost-dir workers!
        for (const badConv of [delConv, swapConv, linkConv]) {
          expect(
            Number(
              db
                .prepare(
                  "SELECT COUNT(*) AS n FROM message WHERE conversation_id = ? AND author = 'agent'",
                )
                .get(badConv)?.n ?? 0,
            ),
          ).toBe(0);
        }

        const statusRes = await wireCallRecord(client, "swarms", "status", {
          swarmId,
        });
        expect(statusRes.failedWorkers).toBe(3);
        const reports = Array.isArray(statusRes.reports)
          ? statusRes.reports
          : [];
        const byName = new Map<string, Record<string, unknown>>();
        for (const r of reports) {
          if (isRecord(r)) {
            byName.set(asStr(r.member), r);
          }
        }
        expect(byName.get("worker-live")?.lostDir).toBe(false);
        expect(byName.get("worker-del")?.lostDir).toBe(true);
        expect(asStr(byName.get("worker-del")?.lostDirReason)).toContain(
          "missing",
        );
        expect(byName.get("worker-swap")?.lostDir).toBe(true);
        expect(asStr(byName.get("worker-swap")?.lostDirReason)).toContain(
          "changed identity",
        );
        expect(byName.get("worker-link")?.lostDir).toBe(true);
        expect(asStr(byName.get("worker-link")?.lostDirReason)).toContain(
          "symlink",
        );

        // Explicit `[lost-dir]` board reports posted for all 3 stopped workers!
        const snap = await wireCallRecord(client, "swarms", "get", { swarmId });
        const posts = Array.isArray(snap.posts) ? snap.posts : [];
        const lostDirPosts = posts.filter(
          (p) =>
            isRecord(p) &&
            p.kind === "system" &&
            asStr(p.text).includes("[lost-dir]"),
        );
        expect(lostDirPosts.length).toBe(3);
        const joinedReports = lostDirPosts
          .map((p) => (isRecord(p) ? asStr(p.text) : ""))
          .join("\n");
        expect(joinedReports).toContain("@worker-del");
        expect(joinedReports).toContain("@worker-swap");
        expect(joinedReports).toContain("@worker-link");

        // Attempting to continue via `memberPost` from a lost-dir worker is rejected!
        await expect(
          client.wire.call("swarms", "memberPost", {
            swarmId,
            conversationId: swapConv,
            text: "trying to continue in wrong dir",
          }),
        ).rejects.toThrow(/lost its working directory|swarm_dir_lost/iu);
      } finally {
        db.close();
      }
    }, 35_000);

    it("persists tasks.enableSwarm across Blood restart and rolls up worker + coordinator usage into swarms.get and tasks.usage without double-counting", async () => {
      const homeDir = makeTempDir("yuki-p0-swarm-home-");
      const dataDir = makeTempDir("yuki-p0-swarm-data-");
      const repoDir = makeTempDir("yuki-p0-swarm-repo-");
      const workerDir = mkdtempSync(join(repoDir, "yuki-p0-swarm-wd-"));
      writeFileSync(join(repoDir, "README.md"), "# Phase 0 Swarm\n", "utf8");

      // Host #1: create task and call `tasks.enableSwarm` ONLY (no `swarms.bindCoordinator`), then cold-restart!
      const host1 = await startTestHost(dataDir, homeDir);
      const client1 = connectRealWire(host1.wsUrl);
      clients.push(client1);
      await client1.greeted;

      const resolved = await wireCallRecord(
        client1,
        "agents",
        "resolveRuntime",
        { runtime: "codex" },
      );
      const agentId = isRecord(resolved.agent) ? asStr(resolved.agent.id) : "";
      expect(agentId).not.toBe("");

      const projRes = await wireCallRecord(client1, "projects", "create", {
        name: "Phase0-Live-Swarm",
        path: repoDir,
      });
      const projObj = isRecord(projRes.project) ? projRes.project : {};
      const projectId = asStr(projObj.id);
      const dirId =
        Array.isArray(projObj.directories) && isRecord(projObj.directories[0])
          ? asStr(projObj.directories[0].id)
          : undefined;
      expect(projectId).not.toBe("");

      const taskCreate = await wireCallRecord(client1, "tasks", "create", {
        projectId,
        tasks: [
          {
            projectId,
            directoryId: dirId,
            workspaceMode: "direct",
            title: "Phase 0 Live Swarm Task",
            description:
              "Verify tasks.enableSwarm restart persistence and usage rollup",
            assignee: agentId,
          },
        ],
      });
      const taskId =
        Array.isArray(taskCreate.tasks) && isRecord(taskCreate.tasks[0])
          ? asStr(taskCreate.tasks[0].id)
          : "";
      expect(taskId).not.toBe("");

      await wireCallRecord(client1, "tasks", "enableSwarm", { taskId });

      const listedBefore = await wireCallRecord(client1, "swarms", "list", {});
      const listArrBefore = Array.isArray(listedBefore.swarms)
        ? listedBefore.swarms
        : [];
      const createdSwarm: unknown = listArrBefore.find(
        (entry) => isRecord(entry) && entry.taskId === taskId,
      );
      expect(isRecord(createdSwarm)).toBe(true);
      const swarmId = isRecord(createdSwarm) ? asStr(createdSwarm.id) : "";
      const coordConvId = isRecord(createdSwarm)
        ? asStr(createdSwarm.coordinatorConversationId)
        : "";
      expect(swarmId).toMatch(/^sw_/u);
      expect(coordConvId).not.toBe("");

      // Shut down Host #1 completely and cold-restart Host #2 against the same dataDir.
      client1.close();
      await host1.stop();
      hosts.pop();

      // Quiesce any auto-queued initial mock-acp executor run and clear its zero-token live usage
      // row while no host is running, so Host #2 boots deterministically idle for exact usage math.
      const prepDb = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        prepDb
          .prepare(
            "UPDATE task_run SET status = 'cancelled', queue_reason = NULL WHERE task_id = ? AND status IN ('queued', 'starting', 'running')",
          )
          .run(taskId);
        prepDb.prepare("DELETE FROM usage").run();
      } finally {
        prepDb.close();
      }

      const host2 = await startTestHost(dataDir, homeDir);
      const client2 = connectRealWire(host2.wsUrl);
      clients.push(client2);
      await client2.greeted;

      // 1. `tasks.enableSwarm` persisted across real Blood server cold restart!
      const afterRestart = await wireCallRecord(client2, "swarms", "get", {
        swarmId,
      });
      const restartSwarm = isRecord(afterRestart.swarm)
        ? afterRestart.swarm
        : {};
      expect(restartSwarm.id).toBe(swarmId);
      expect(restartSwarm.taskId).toBe(taskId);
      expect(restartSwarm.coordinatorConversationId).toBe(coordConvId);
      expect(restartSwarm.usage).toBeNull();
      const etagBefore = asStr(afterRestart.etag);
      expect(etagBefore).not.toBe("");

      // 2. Spawn two workers (`alpha`, `beta`) and kill `beta` to prove killed workers still roll up.
      const addAlpha = await wireCallRecord(client2, "swarms", "add", {
        swarmId,
        name: "alpha",
        agentId,
        workdir: workerDir,
      });
      const addBeta = await wireCallRecord(client2, "swarms", "add", {
        swarmId,
        name: "beta",
        agentId,
        workdir: workerDir,
      });
      const alphaConv = Array.isArray(addAlpha.conversationIds)
        ? asStr(addAlpha.conversationIds[0])
        : "";
      const alphaSess = Array.isArray(addAlpha.sessionIds)
        ? asStr(addAlpha.sessionIds[0])
        : "";
      const betaConv = Array.isArray(addBeta.conversationIds)
        ? asStr(addBeta.conversationIds[0])
        : "";
      const betaSess = Array.isArray(addBeta.sessionIds)
        ? asStr(addBeta.sessionIds[0])
        : "";
      expect(alphaConv).not.toBe("");
      expect(alphaSess).not.toBe("");
      expect(betaConv).not.toBe("");
      expect(betaSess).not.toBe("");

      await wireCallRecord(client2, "swarms", "kill", {
        swarmId,
        name: "beta",
      });

      // Seed deterministic usage rows exercising PM 200 cost precedence, unpriced rows,
      // session-only worker attribution, killed worker retention, and zero double-counting.
      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        const now = Date.now();
        const insertUsage = db.prepare(
          `INSERT INTO usage (
            at, session_id, agent_id, conversation_id, task_id, task_run_id,
            provider, model, input, output, cache_read, cache_write, cache_write_1h,
            reasoning, total, cache_reported, cost, price_known, provider_cost,
            status, usage_source
          ) VALUES (?, ?, ?, ?, ?, NULL, 'openai', 'gpt-5', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', 'native')`,
        );
        // Coordinator row (priced via catalog price_known=1, cost=0.12)
        insertUsage.run(
          now,
          null,
          agentId,
          coordConvId,
          taskId,
          1000,
          500,
          200,
          100,
          50,
          120,
          1800,
          1,
          0.12,
          1,
          null,
        );
        // Worker `alpha` row 1 (PM 200: explicit provider_cost=0.0 beats cost=9.99)
        insertUsage.run(
          now + 10,
          alphaSess,
          agentId,
          alphaConv,
          null,
          400,
          200,
          0,
          0,
          0,
          null,
          600,
          0,
          9.99,
          1,
          0,
        );
        // Worker `alpha` row 2 (session-only worker attribution + unpriced)
        insertUsage.run(
          now + 20,
          alphaSess,
          agentId,
          null,
          null,
          300,
          100,
          50,
          0,
          0,
          null,
          450,
          1,
          0.05,
          0,
          null,
        );
        // Killed worker `beta` row (PM 200: provider_cost=0.25 beats cost=0.01)
        insertUsage.run(
          now + 30,
          betaSess,
          agentId,
          betaConv,
          null,
          500,
          250,
          0,
          0,
          0,
          30,
          750,
          0,
          0.01,
          1,
          0.25,
        );
      } finally {
        db.close();
      }

      // 3. `swarms.get` invalidates stale ETag and rolls up `swarm.usage` + per-member `members[i].usage`!
      const snapWithUsage = await wireCallRecord(client2, "swarms", "get", {
        swarmId,
        etag: etagBefore,
      });
      expect(snapWithUsage.unchanged).not.toBe(true);
      const etagAfter = asStr(snapWithUsage.etag);
      expect(etagAfter).not.toBe("");
      expect(etagAfter).not.toBe(etagBefore);

      const swarmObj = isRecord(snapWithUsage.swarm) ? snapWithUsage.swarm : {};
      const swarmUsage = isRecord(swarmObj.usage) ? swarmObj.usage : {};
      expect(swarmUsage.input).toBe(2200);
      expect(swarmUsage.output).toBe(1050);
      expect(swarmUsage.cacheRead).toBe(250);
      expect(swarmUsage.cacheWrite).toBe(100);
      expect(swarmUsage.cacheWrite1h).toBe(50);
      expect(swarmUsage.reasoning).toBe(150);
      expect(swarmUsage.total).toBe(3600);
      expect(swarmUsage.requests).toBe(4);
      expect(swarmUsage.unpriced).toBe(1);
      expect(asNum(swarmUsage.cost)).toBeCloseTo(0.37, 6);

      const membersArr = Array.isArray(snapWithUsage.members)
        ? snapWithUsage.members
        : [];
      const memberUsageByName = new Map<string, Record<string, unknown>>();
      for (const m of membersArr) {
        if (isRecord(m) && isRecord(m.usage)) {
          memberUsageByName.set(asStr(m.name), m.usage);
        }
      }
      const coordUsage = memberUsageByName.get("coordinator") ?? {};
      expect(coordUsage.requests).toBe(1);
      expect(coordUsage.total).toBe(1800);
      expect(coordUsage.reasoning).toBe(120);
      expect(coordUsage.unpriced).toBe(0);
      expect(asNum(coordUsage.cost)).toBeCloseTo(0.12, 6);

      const alphaUsage = memberUsageByName.get("alpha") ?? {};
      expect(alphaUsage.requests).toBe(2);
      expect(alphaUsage.total).toBe(1050);
      expect(alphaUsage.reasoning).toBeNull();
      expect(alphaUsage.unpriced).toBe(1);
      expect(asNum(alphaUsage.cost)).toBeCloseTo(0, 6);

      const betaUsage = memberUsageByName.get("beta") ?? {};
      expect(betaUsage.requests).toBe(1);
      expect(betaUsage.total).toBe(750);
      expect(betaUsage.reasoning).toBe(30);
      expect(betaUsage.unpriced).toBe(0);
      expect(asNum(betaUsage.cost)).toBeCloseTo(0.25, 6);

      // Re-fetching with the updated ETag returns `{ unchanged: true }`.
      const unchangedRes = await wireCallRecord(client2, "swarms", "get", {
        swarmId,
        etag: etagAfter,
      });
      expect(unchangedRes.unchanged).toBe(true);
      expect(unchangedRes.etag).toBe(etagAfter);

      // 4. `swarms.list` reflects the same rolled-up usage totals.
      const listedAfter = await wireCallRecord(client2, "swarms", "list", {});
      const listArrAfter = Array.isArray(listedAfter.swarms)
        ? listedAfter.swarms
        : [];
      const listedEntry: unknown = listArrAfter.find(
        (entry) => isRecord(entry) && entry.id === swarmId,
      );
      expect(isRecord(listedEntry)).toBe(true);
      const listUsage =
        isRecord(listedEntry) && isRecord(listedEntry.usage)
          ? listedEntry.usage
          : {};
      expect(listUsage.total).toBe(3600);
      expect(listUsage.requests).toBe(4);
      expect(asNum(listUsage.cost)).toBeCloseTo(0.37, 6);

      // 5. `tasks.usage` rolls up coordinator + worker usage with ZERO double-counting!
      const taskUsageRes = await wireCallRecord(client2, "tasks", "usage", {
        taskId,
      });
      const taskUsageObj = isRecord(taskUsageRes.usage)
        ? taskUsageRes.usage
        : {};
      expect(taskUsageObj.taskId).toBe(taskId);
      const taskTotals = isRecord(taskUsageObj.totals)
        ? taskUsageObj.totals
        : {};
      const taskTokens = isRecord(taskTotals.tokens) ? taskTotals.tokens : {};
      expect(taskTokens.input).toBe(2200);
      expect(taskTokens.output).toBe(1050);
      expect(taskTokens.cacheRead).toBe(250);
      expect(taskTokens.cacheWrite).toBe(100);
      expect(taskTokens.reasoning).toBe(150);
      expect(taskTokens.total).toBe(3600);
      expect(taskTokens.requests).toBe(4);
      expect(taskTokens.unpriced).toBe(1);
      expect(asNum(taskTokens.cost)).toBeCloseTo(0.37, 6);
    }, 45_000);
  },
);
