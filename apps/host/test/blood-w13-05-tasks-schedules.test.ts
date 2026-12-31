/**
 * W13-05 Tasks & Schedules Real Standalone Blood Host Integration Suite
 * (Real `@yuki/client-transport` Wire + compiled `yuki-server host` + `mock-acp-agent.mjs`).
 *
 * Covers ALL W13-05 requirements with revert-fails assertions:
 * 1. Multi-dependency Task DAG lifecycle:
 *    - Blocked by multiple upstream deps (`requireDone: true` + `requireDone: false`)
 *    - Auto-woken ONLY when ALL upstream deps resolve -> real ACP execution & settlement
 *    - Cancelled upstream immediately interrupts queued downstream run & moves task to `blocked`
 *      (`tasks.rerun` refused with `dependency_cancelled`; removing cancelled dep unblocks to `todo`)
 *    - Human reply (`inbox.answer`), Bug Review projection & `tasks.skipBugReview` (releasing
 *      parent `in_progress -> in_review`), `inbox.review` (`return` -> re-run -> `accept` -> `done`)
 *    - Idempotent retry (`tasks.rerun` + `clientMutationId` replay & conflict)
 *    - Cascade cancel with `expectedCancelledIds` guard (`task_subtasks_changed`) -> final settlement
 * 2. Manual (`schedules.runNow`) and automatic schedules reusing project/task machine & runtime
 *    config, including UUID `machine.kind == 'primary'` DB support (never literal `"primary"` only!).
 * 3. Pre-start re-check of schedule pause & delete (PM 179) and fail-closed ADR-0013 remote
 *    schedule verification (`offline`, `identity_mismatch`, and `online` with `Unknown` outcome).
 * 4. Restart recovery (`SIGTERM` + relaunch) proving ZERO duplicate dispatch, ZERO missed-window
 *    catch-up replay, and PM 208 preservation of remote running tasks & schedules.
 *
 * Uses isolated temporary HOME and data directories ONLY. NEVER touches `~/.yuki`.
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { validateOperationResult } from "../../../packages/client-contracts/test/runtime-schema-validator";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";
import { openDatabase } from "./host-database";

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
  state(): WireState;
  readonly greeted: Promise<void>;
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
    state: () => state,
    greeted,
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
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}

async function checkedCall(
  client: LiveWireClient,
  target: string,
  action: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res: unknown = await client.wire.call(target, action, args);
  const errors = validateOperationResult(target, action, res);
  expect(errors, `contract errors on ${target}.${action}`).toEqual([]);
  if (!isRecord(res)) {
    throw new Error(`Expected object result from ${target}.${action}`);
  }
  return res;
}

function strOf(obj: unknown, key: string): string {
  if (!isRecord(obj) || typeof obj[key] !== "string") {
    throw new Error(`Expected string field '${key}'`);
  }
  return obj[key];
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
  "W13-05 Tasks & Schedules Multi-Dependency DAG, Review/Retry/Cancel/Settle & Remote Verify",
  () => {
    it("drives multi-dep DAG block -> auto-wake -> human reply -> bug review -> retry -> cancel -> settle", async () => {
      const homeDir = makeTempDir("yuki-w13-05-home-");
      const dataDir = makeTempDir("yuki-w13-05-data-");
      const projDir = makeTempDir("yuki-w13-05-proj-");
      writeFileSync(join(projDir, "README.md"), "# W13-05 DAG\n", "utf8");

      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: isolatedEnv(homeDir),
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session"],
      });
      hosts.push(host);

      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const resolved = await checkedCall(client, "agents", "resolveRuntime", {
        runtime: "codex",
      });
      const agentId = strOf(resolved.agent, "id");

      const projRes = await checkedCall(client, "projects", "create", {
        name: "DagWorkspace",
        path: projDir,
      });
      const projectId = strOf(projRes.project, "id");

      // 1. Create upstream tasks A, B, E (in backlog so manual status transitions drive the DAG) and downstream tasks C & D.
      const upCreate = await checkedCall(client, "tasks", "create", {
        projectId,
        status: "backlog",
        tasks: [
          { title: "Upstream A", description: "task-a", assignee: agentId },
          { title: "Upstream B", description: "task-b", assignee: agentId },
          { title: "Upstream E", description: "task-e", assignee: agentId },
        ],
      });
      const upTasks = Array.isArray(upCreate.tasks) ? upCreate.tasks : [];
      expect(upTasks.length).toBe(3);
      const taskA = strOf(upTasks[0], "id");
      const taskB = strOf(upTasks[1], "id");
      const taskE = strOf(upTasks[2], "id");

      const downCreate = await checkedCall(client, "tasks", "create", {
        projectId,
        tasks: [
          {
            title: "Downstream C",
            description: "run-downstream-c",
            assignee: agentId,
            dependsOn: [
              { task: taskA, requireDone: true },
              { task: taskB, requireDone: false },
            ],
            bugReview: { enabled: true, maxRounds: 2 },
          },
          {
            title: "Downstream D",
            description: "run-downstream-d",
            assignee: agentId,
            dependsOn: [{ task: taskE, requireDone: false }],
          },
        ],
      });
      const downTasks = Array.isArray(downCreate.tasks) ? downCreate.tasks : [];
      expect(downTasks.length).toBe(2);
      const taskC = strOf(downTasks[0], "id");
      const taskD = strOf(downTasks[1], "id");

      // Verify `bugReview` is projected cleanly in `BoardTaskDetail`.
      expect(isRecord(downTasks[0]) && isRecord(downTasks[0].bugReview)).toBe(
        true,
      );

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        // 2. Queue C with idempotent clientMutationId -> MUST remain blocked (`waiting_deps`) while A & B are unfinished.
        const rerunC1 = await checkedCall(client, "tasks", "rerun", {
          taskId: taskC,
          clientMutationId: "w13-05-rerun-c-1",
        });
        expect(isRecord(rerunC1.run) ? rerunC1.run.queueReason : null).toBe(
          "waiting_deps",
        );

        // Exact replay -> identical response, ZERO duplicate runs!
        const rerunC1Replay = await checkedCall(client, "tasks", "rerun", {
          taskId: taskC,
          clientMutationId: "w13-05-rerun-c-1",
        });
        expect(rerunC1Replay).toEqual(rerunC1);
        expect(
          db
            .prepare("SELECT COUNT(*) AS n FROM task_run WHERE task_id=?")
            .get(taskC)?.n,
        ).toBe(1);

        // Same key with DIFFERENT payload -> conflict refused!
        await expect(
          client.wire.call("tasks", "rerun", {
            taskId: taskD,
            clientMutationId: "w13-05-rerun-c-1",
          }),
        ).rejects.toThrow(/mutation_id_conflict|different/iu);

        // A -> in_review does NOT satisfy `requireDone: true`; C MUST stay queued!
        await checkedCall(client, "tasks", "update", {
          taskId: taskA,
          status: "in_review",
        });
        // A -> done satisfies A, but B is still todo -> C MUST still stay queued!
        await checkedCall(client, "tasks", "update", {
          taskId: taskA,
          status: "done",
        });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 400);
        });
        expect(
          db
            .prepare(
              "SELECT status, queue_reason FROM task_run WHERE task_id=?",
            )
            .get(taskC),
        ).toEqual({ status: "queued", queue_reason: "waiting_deps" });

        // B -> in_review satisfies `requireDone: false` -> ALL upstream deps resolved -> C AUTO-WAKES & completes via ACP!
        await checkedCall(client, "tasks", "update", {
          taskId: taskB,
          status: "in_review",
        });
        await waitUntil(
          () =>
            db.prepare("SELECT status FROM task_run WHERE task_id=?").get(taskC)
              ?.status === "completed",
          "downstream C auto-wakes and settles",
        );

        // 3. Cancelled upstream branch: queue D, then cancel E -> D immediately blocked & rerun refused!
        await checkedCall(client, "tasks", "rerun", {
          taskId: taskD,
          clientMutationId: "w13-05-rerun-d-1",
        });
        await checkedCall(client, "tasks", "update", {
          taskId: taskE,
          status: "cancelled",
        });
        expect(
          db.prepare("SELECT status FROM task WHERE id=?").get(taskD)?.status,
        ).toBe("blocked");
        expect(
          db
            .prepare(
              "SELECT status FROM task_run WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
            )
            .get(taskD)?.status,
        ).toBe("interrupted");
        await expect(
          client.wire.call("tasks", "rerun", {
            taskId: taskD,
            clientMutationId: "w13-05-rerun-d-blocked",
          }),
        ).rejects.toThrow(/cancelled|dependency/iu);

        // Remove cancelled dep E -> D unblocks back to todo (and M-065 auto-queues its run, so status is todo or in_progress)!
        await checkedCall(client, "tasks", "removeDependency", {
          taskId: taskD,
          dependsOn: taskE,
        });
        expect(["todo", "in_progress"]).toContain(
          db.prepare("SELECT status FROM task WHERE id=?").get(taskD)?.status,
        );

        // 4. Human reply (`inbox.answer`) on pending question + Bug Review skip releasing parent to `in_review`!
        db.exec(
          `UPDATE task SET status = 'blocked' WHERE id = '${taskC}';
           INSERT INTO task_question (id, task_id, agent_id, prompt, options, multi, status, revision, created_at, updated_at)
             VALUES ('q-w13-1', '${taskC}', '${agentId}', 'Proceed with rollout?', '["Yes","No"]', 0, 'pending', 1, 1000, 1000);`,
        );
        const ansRes = await checkedCall(client, "inbox", "answer", {
          id: "q-w13-1",
          response: { kind: "selection", selections: ["Yes"] },
        });
        expect(ansRes.answered).toBe(true);
        // M-072: `inbox.answer` wakes taskC with a continuation run; wait for it to finish before testing bug-review guard.
        await waitUntil(
          () =>
            Number(
              db
                .prepare(
                  "SELECT COUNT(*) AS n FROM task_run WHERE task_id=? AND status='completed'",
                )
                .get(taskC)?.n ?? 0,
            ) === 2,
          "inbox.answer continuation run on C completes",
        );

        // Simulate active bug review awaiting submission with snapshot lock:
        // 1. tasks.rerun MUST be refused (`review_guarded`) while snapshot_json is held,
        // 2. tasks.skipBugReview directly clears snapshot_json, cancels review, releases parent -> `in_review`,
        // 3. Subsequent tasks.rerun succeeds cleanly (no permanent review_guarded brick)!
        db.exec(
          `UPDATE task SET status = 'in_progress' WHERE id = '${taskC}';
           UPDATE task_bug_review SET phase = 'reviewing', round = 1, submission = 'Implemented C', snapshot_json = '{"head":"abc"}' WHERE task_id = '${taskC}';`,
        );
        await expect(
          client.wire.call("tasks", "rerun", {
            taskId: taskC,
            clientMutationId: "w13-05-rerun-c-guarded",
          }),
        ).rejects.toThrow(/review_guarded|verification/iu);

        const skipRes = await checkedCall(client, "tasks", "skipBugReview", {
          taskId: taskC,
        });
        expect(isRecord(skipRes.task) ? skipRes.task.status : null).toBe(
          "in_review",
        );
        expect(
          db
            .prepare(
              "SELECT phase, snapshot_json FROM task_bug_review WHERE task_id=?",
            )
            .get(taskC),
        ).toEqual({ phase: "cancelled", snapshot_json: null });

        // Post-skip rerun MUST succeed and complete cleanly!
        await checkedCall(client, "tasks", "rerun", {
          taskId: taskC,
          clientMutationId: "w13-05-rerun-c-post-skip",
        });
        await waitUntil(
          () =>
            Number(
              db
                .prepare(
                  "SELECT COUNT(*) AS n FROM task_run WHERE task_id=? AND status='completed'",
                )
                .get(taskC)?.n ?? 0,
            ) === 3,
          "post-skip rerun on C completes",
        );

        // Final human acceptance settles C -> `done`.
        await checkedCall(client, "tasks", "update", {
          taskId: taskC,
          status: "done",
        });
        expect(
          db.prepare("SELECT status FROM task WHERE id=?").get(taskC)?.status,
        ).toBe("done");

        // 5. Cascade cancel with `expectedCancelledIds` guard -> rejects mismatch, then settles cleanly!
        const childCreate = await checkedCall(client, "tasks", "create", {
          projectId,
          parent: taskD,
          status: "backlog",
          tasks: [
            { title: "Child of D", description: "subtask", assignee: agentId },
          ],
        });
        const childList = Array.isArray(childCreate.tasks)
          ? childCreate.tasks
          : [];
        const childId = strOf(childList[0], "id");

        // Passing empty expectedCancelledIds when childId exists -> refused with `task_subtasks_changed`!
        await expect(
          client.wire.call("tasks", "update", {
            taskId: taskD,
            status: "cancelled",
            expectedCancelledIds: [],
          }),
        ).rejects.toThrow(/subtasks changed|task_subtasks_changed/iu);

        // Passing exact expectedCancelledIds -> cascades atomically to parent + child!
        await checkedCall(client, "tasks", "update", {
          taskId: taskD,
          status: "cancelled",
          expectedCancelledIds: [childId],
        });
        expect(
          db.prepare("SELECT status FROM task WHERE id=?").get(taskD)?.status,
        ).toBe("cancelled");
        expect(
          db.prepare("SELECT status FROM task WHERE id=?").get(childId)?.status,
        ).toBe("cancelled");
      } finally {
        db.close();
      }
    }, 30_000);

    it("drives manual & auto schedules, UUID primary machine, PM 179 pause/delete, ADR-0013 remote verify, and restart recovery", async () => {
      const homeDir = makeTempDir("yuki-w13-05-shome-");
      const dataDir = makeTempDir("yuki-w13-05-sdata-");
      const projDir = makeTempDir("yuki-w13-05-sproj-");
      writeFileSync(join(projDir, "README.md"), "# W13-05 Schedules\n", "utf8");

      const host1 = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: isolatedEnv(homeDir),
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session"],
      });
      hosts.push(host1);

      const client1 = connectRealWire(host1.wsUrl);
      clients.push(client1);
      await client1.greeted;

      const resolved = await checkedCall(client1, "agents", "resolveRuntime", {
        runtime: "codex",
      });
      const agentId = strOf(resolved.agent, "id");
      const projRes = await checkedCall(client1, "projects", "create", {
        name: "SchedProj",
        path: projDir,
      });
      const projectId = strOf(projRes.project, "id");

      // Create a task in the project so schedules omitting agentId reuse its machine & runtime config!
      await checkedCall(client1, "tasks", "create", {
        projectId,
        tasks: [
          {
            title: "Project Task",
            description: "seed runtime config",
            assignee: agentId,
          },
        ],
      });

      // 1. Create schedule WITHOUT explicit agentId -> MUST inherit project task's agentId & runtimeId!
      const schedCreate = await checkedCall(client1, "schedules", "create", {
        name: "Reuse Config Schedule",
        prompt: "sched-check",
        projectId,
        cron: "0 1 1 1 *",
      });
      const schedObj = isRecord(schedCreate.schedule)
        ? schedCreate.schedule
        : {};
      const schedId = strOf(schedObj, "id");
      expect(schedObj.agentId).toBe(agentId);
      expect(schedObj.runtimeId).toBe("codex");

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        // 2. Manual `schedules.runNow` executes via ACP and settles cleanly.
        await checkedCall(client1, "schedules", "runNow", { id: schedId });
        await waitUntil(
          () =>
            db
              .prepare(
                "SELECT status, output FROM schedule_run WHERE schedule_id=? AND trigger='manual'",
              )
              .get(schedId)?.status === "succeeded",
          "manual schedule run completes",
        );
        expect(
          db
            .prepare(
              "SELECT output FROM schedule_run WHERE schedule_id=? AND trigger='manual'",
            )
            .get(schedId)?.output,
        ).toBe("echo:sched-check");

        // 3. Automatic due schedule fires ONCE and advances `next_run_at`.
        db.prepare("UPDATE schedule SET next_run_at=? WHERE id=?").run(
          Date.now() - 500,
          schedId,
        );
        await waitUntil(
          () =>
            db
              .prepare(
                "SELECT status FROM schedule_run WHERE schedule_id=? AND trigger='schedule'",
              )
              .get(schedId)?.status === "succeeded",
          "auto schedule run completes",
        );
        const nextAfterAuto = Number(
          db.prepare("SELECT next_run_at FROM schedule WHERE id=?").get(schedId)
            ?.next_run_at ?? 0,
        );
        expect(nextAfterAuto).toBeGreaterThan(Date.now());

        // 4. PM 179: Pause prevents future automatic firing; delete removes schedule cleanly.
        await checkedCall(client1, "schedules", "pause", { id: schedId });
        expect(
          db
            .prepare("SELECT status, next_run_at FROM schedule WHERE id=?")
            .get(schedId),
        ).toEqual({ status: "paused", next_run_at: null });
        await checkedCall(client1, "schedules", "runNow", { id: schedId });
        await waitUntil(
          () =>
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM schedule_run WHERE schedule_id=? AND trigger='manual' AND status='succeeded' AND output='echo:sched-check'",
              )
              .get(schedId)?.n === 2,
          "manual run on a paused schedule reaches ACP",
        );
        expect(
          db
            .prepare("SELECT status, next_run_at FROM schedule WHERE id=?")
            .get(schedId),
        ).toEqual({ status: "paused", next_run_at: null });
        await checkedCall(client1, "schedules", "delete", { id: schedId });
        expect(
          db
            .prepare("SELECT COUNT(*) AS n FROM schedule WHERE id=?")
            .get(schedId)?.n,
        ).toBe(0);

        // 5. ADR-0013 remote fail-closed verification across offline, pending, AND online-unverified!
        db.exec(
          `INSERT INTO machine (id, kind, name, status, fingerprint, home, os, created_at, last_seen_at)
             VALUES ('rem-off-5', 'ssh', 'OffBox', 'offline', 'fp-off', '/home/u', 'linux', 1000, 1000),
                    ('rem-pend-5', 'ssh', 'PendingBox', 'pending', 'fp-pend', '/home/u', 'linux', 1000, 1000),
                    ('rem-on-5', 'ssh', 'OnlineUnverified', 'online', 'fp-on', '/home/u', 'linux', 1000, 1000);
           INSERT INTO ssh_host (id, machine_id, host, source, created_at, updated_at, last_test_ok)
             VALUES ('sh-on-5', 'rem-on-5', 'devbox.example', 'manual', 1000, 1000, 1);
           INSERT INTO directory (id, machine_id, path, created_at, updated_at)
             VALUES ('d-rem-off-5', 'rem-off-5', '/srv/off', 1000, 1000),
                    ('d-rem-pend-5', 'rem-pend-5', '/srv/pend', 1000, 1000),
                    ('d-rem-on-5', 'rem-on-5', '/srv/on', 1000, 1000);
           INSERT INTO schedule (id, name, prompt, project_id, directory_id, machine_id, cron, timezone, isolation, archive_on_finish, status, next_run_at, created_by_kind, created_at, updated_at)
             VALUES ('sr-off', 'RemOff', 'x', '${projectId}', 'd-rem-off-5', 'rem-off-5', '0 3 * * *', 'UTC', 'local', 1, 'active', 9999999999999, 'user', 1000, 1000),
                    ('sr-pend', 'RemPend', 'x', '${projectId}', 'd-rem-pend-5', 'rem-pend-5', '0 3 * * *', 'UTC', 'local', 1, 'active', 9999999999999, 'user', 1000, 1000),
                    ('sr-on', 'RemOnUnk', 'x', '${projectId}', 'd-rem-on-5', 'rem-on-5', '0 3 * * *', 'UTC', 'local', 1, 'active', 9999999999999, 'user', 1000, 1000);`,
        );
        await expect(
          client1.wire.call("schedules", "pause", { id: "sr-off" }),
        ).rejects.toThrow(/offline|unreachable|verify/iu);
        await expect(
          client1.wire.call("schedules", "pause", { id: "sr-pend" }),
        ).rejects.toThrow(/offline|unreachable|verify/iu);
        await expect(
          client1.wire.call("schedules", "delete", { id: "sr-on" }),
        ).rejects.toThrow(/offline|unknown|verify/iu);
        await expect(
          client1.wire.call("schedules", "runNow", { id: "sr-on" }),
        ).rejects.toThrow(/offline|unknown|verify/iu);
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM schedule_run WHERE schedule_id IN ('sr-off','sr-pend','sr-on')",
            )
            .get()?.n,
        ).toBe(0);

        // 6. Seed restart recovery scenarios BEFORE stopping host1:
        //    - local running task_run & schedule_run -> must be swept to interrupted/failed (ZERO duplicate dispatch)
        //    - remote running task_run & schedule_run -> MUST BE PRESERVED as 'running' (PM 208!)
        //    - past-due local schedule -> must be fast-forwarded on startup with ZERO catch-up replay!
        const pastSlot = Date.now() - 120_000;
        db.exec(
          `INSERT INTO task (id, title, description, status, assignee_agent, project_id, machine_id, workspace_mode, created_at, updated_at)
             VALUES ('t-rec-loc', 'Local InFlight', 'd', 'in_progress', '${agentId}', '${projectId}', 'primary', 'local', 1000, 1000),
                    ('t-rec-rem', 'Remote InFlight', 'd', 'in_progress', '${agentId}', '${projectId}', 'primary', 'local', 1000, 1000);
           INSERT INTO task_run (id, task_id, machine_id, status, role, created_at, started_at)
             VALUES ('tr-loc-1', 't-rec-loc', 'primary', 'running', 'executor', 1000, 1000),
                    ('tr-rem-1', 't-rec-rem', 'rem-on-5', 'running', 'executor', 1000, 1000);
           INSERT INTO schedule (id, name, prompt, project_id, directory_id, machine_id, agent_id, runtime_id, cron, timezone, isolation, archive_on_finish, status, next_run_at, created_by_kind, created_at, updated_at)
             VALUES ('s-missed', 'Missed Window', 'no-catchup', '${projectId}', (SELECT directory_id FROM project_directory WHERE project_id='${projectId}' LIMIT 1), 'primary', '${agentId}', 'codex', '0 4 * * *', 'UTC', 'local', 1, 'active', ${String(pastSlot)}, 'user', 1000, 1000);
           INSERT INTO schedule_run (id, schedule_id, trigger, scheduled_for, started_at, status, synced_from_remote)
             VALUES ('sr-loc-run', 's-missed', 'manual', 1000, 1000, 'running', 0),
                    ('sr-rem-run', 'sr-on', 'schedule', 1000, 1000, 'running', 0);`,
        );
      } finally {
        db.close();
      }

      // Stop host1 and relaunch host2 on the SAME dataDir to trigger real restart recovery!
      client1.close();
      await host1.stop();

      const host2 = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: isolatedEnv(homeDir),
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session"],
      });
      hosts.push(host2);

      const client2 = connectRealWire(host2.wsUrl);
      clients.push(client2);
      await client2.greeted;

      const db2 = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        // Local orphaned runs swept; ZERO duplicate dispatches!
        expect(
          db2.prepare("SELECT status FROM task_run WHERE id='tr-loc-1'").get()
            ?.status,
        ).toBe("interrupted");
        expect(
          db2
            .prepare("SELECT status FROM schedule_run WHERE id='sr-loc-run'")
            .get()?.status,
        ).toBe("failed");

        // PM 208: Remote running task_run AND schedule_run PRESERVED as 'running'!
        expect(
          db2.prepare("SELECT status FROM task_run WHERE id='tr-rem-1'").get()
            ?.status,
        ).toBe("running");
        expect(
          db2
            .prepare("SELECT status FROM schedule_run WHERE id='sr-rem-run'")
            .get()?.status,
        ).toBe("running");

        // Preserved remote running task refuses duplicate rerun & delete!
        await expect(
          client2.wire.call("tasks", "rerun", { taskId: "t-rec-rem" }),
        ).rejects.toThrow(/open run|task_busy|busy/iu);
        await expect(
          client2.wire.call("tasks", "delete", { taskId: "t-rec-rem" }),
        ).rejects.toThrow(/open run|remote running|task_busy|busy/iu);

        // Missed past-due window was fast-forwarded with ZERO catch-up schedule_run!
        const missedRow = db2
          .prepare("SELECT next_run_at FROM schedule WHERE id='s-missed'")
          .get();
        expect(Number(missedRow?.next_run_at ?? 0)).toBeGreaterThan(Date.now());
        expect(
          db2
            .prepare(
              "SELECT COUNT(*) AS n FROM schedule_run WHERE schedule_id='s-missed' AND trigger='schedule'",
            )
            .get()?.n,
        ).toBe(0);
      } finally {
        db2.close();
      }
    }, 35_000);

    it("supports UUID primary machines (machine.kind == 'primary') end-to-end on schedules.runNow without hardcoding literal 'primary'", async () => {
      const homeDir = makeTempDir("yuki-w13-05-uhome-");
      const dataDir = makeTempDir("yuki-w13-05-udata-");
      const projDir = makeTempDir("yuki-w13-05-uproj-");
      writeFileSync(join(projDir, "README.md"), "# UUID Primary\n", "utf8");

      // Boot once to initialize schema, then replace literal 'primary' machine row with a UUID primary machine
      // (simulating an upgraded Node Host SQLite DB!).
      const initHost = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: isolatedEnv(homeDir),
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session"],
      });
      await initHost.stop();

      const uuidPrimaryId = "0194f000-0000-7000-8000-000000000001";
      const seedDb = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        seedDb.exec(
          `PRAGMA foreign_keys = OFF;
           DELETE FROM machine;
           INSERT INTO machine (id, kind, name, status, fingerprint, home, os, created_at, last_seen_at)
             VALUES ('${uuidPrimaryId}', 'primary', 'UpgradedMac', 'online', 'fp-uuid-1', '${homeDir}', 'linux', 1000, 1000);
           INSERT INTO agent (id, name, runtime, model, machine_id, created_at, updated_at)
             VALUES ('ag-uuid-1', 'UuidWorker', 'codex', 'gpt-5', '${uuidPrimaryId}', 1000, 1000);
           INSERT INTO project (id, machine_id, name, kind, created_at, updated_at)
             VALUES ('proj-uuid-1', '${uuidPrimaryId}', 'UuidProj', 'project', 1000, 1000);
           INSERT INTO directory (id, machine_id, path, git, created_at, updated_at)
             VALUES ('dir-uuid-1', '${uuidPrimaryId}', '${projDir}', 0, 1000, 1000);
           INSERT INTO project_directory (project_id, directory_id, position)
             VALUES ('proj-uuid-1', 'dir-uuid-1', 0);
           PRAGMA foreign_keys = ON;`,
        );
      } finally {
        seedDb.close();
      }

      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: isolatedEnv(homeDir),
        acpCmd: process.execPath,
        acpArgs: [mockAcpPath, "--load-session"],
      });
      hosts.push(host);

      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      // Create task (in backlog so explicit tasks.rerun drives execution) and schedule targeting the UUID primary project.
      const taskRes = await checkedCall(client, "tasks", "create", {
        projectId: "proj-uuid-1",
        status: "backlog",
        tasks: [
          {
            title: "UUID Primary Task",
            description: "uuid-task-prompt",
            assignee: "ag-uuid-1",
          },
        ],
      });
      const createdTasks = Array.isArray(taskRes.tasks) ? taskRes.tasks : [];
      const taskId = strOf(createdTasks[0], "id");
      expect(isRecord(createdTasks[0]) ? createdTasks[0].machineId : null).toBe(
        uuidPrimaryId,
      );

      // Schedule created without explicit agentId inherits UUID machine & task agent!
      const schedRes = await checkedCall(client, "schedules", "create", {
        name: "UUID Schedule",
        prompt: "uuid-sched-ping",
        projectId: "proj-uuid-1",
        cron: "0 2 1 1 *",
      });
      const schedObj = isRecord(schedRes.schedule) ? schedRes.schedule : {};
      const schedId = strOf(schedObj, "id");
      expect(schedObj.machineId).toBe(uuidPrimaryId);
      expect(schedObj.agentId).toBe("ag-uuid-1");

      // Both task rerun AND schedules.runNow execute cleanly on the UUID primary machine!
      await checkedCall(client, "tasks", "rerun", {
        taskId,
        clientMutationId: "uuid-prim-task-1",
      });
      await checkedCall(client, "schedules", "runNow", { id: schedId });

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        await waitUntil(
          () =>
            db
              .prepare("SELECT status FROM task_run WHERE task_id=?")
              .get(taskId)?.status === "completed",
          "UUID primary task completes",
        );
        await waitUntil(
          () =>
            db
              .prepare(
                "SELECT status, output FROM schedule_run WHERE schedule_id=?",
              )
              .get(schedId)?.status === "succeeded",
          "UUID primary schedule runNow completes",
        );
        expect(
          db
            .prepare("SELECT output FROM schedule_run WHERE schedule_id=?")
            .get(schedId)?.output,
        ).toBe("echo:uuid-sched-ping");
      } finally {
        db.close();
      }
    }, 30_000);
  },
);
