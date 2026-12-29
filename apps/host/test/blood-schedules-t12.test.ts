/*
 * Wave 5 Track 2 (T12): Blood ACP Schedules E2E Regression Suite (Postmortem 163).
 *
 * Proves that local Blood-managed schedules (`acp` / Blood Broker) execute end-to-end
 * through real `startHost()` -> `Sessions` -> compiled Blood `yuki-server broker` ->
 * Blood Native ACP (`mock-acp-agent.mjs`) WITHOUT requiring OAR and WITHOUT touching
 * legacy TS `Sessions.open`, while preserving:
 * - single-writer discipline (T12 submits prompt + runId, consumes explicit completion
 *   receipt, never mutates session tables directly),
 * - once-only commit & inbox/conversation delivery (0 tasks, 0 duplicate runs),
 * - isolated Git worktree execution and clean Blood process disposal before worktree cleanup,
 * - immediate headless rejection of interactive tool approval requests,
 * - restart / catchup idempotency (completed & recurring schedules never fire twice),
 * - ADR-0013 `machine_offline` refusal when remote SSH verification is unavailable.
 *
 * Clean-checkout safe: skips Blood binary cases when `native/server/dist/yuki-server` is
 * absent unless `YUKI_REQUIRE_BLOOD_BIN=1` or `YUKI_TEST_SERVER_BIN` is set. Never touches `~/.yuki`.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHost, type Host } from "../src/host";
import { connect, until } from "./client";
import { repository, scratchDirectory, yard } from "./sshyard";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(
    repoRoot,
    "native",
    "server",
    "dist",
    process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
  );
const mockAcpAgentPath = join(
  repoRoot,
  "apps/host/test/fixtures/mock-acp-agent.mjs",
);
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const posixBloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);
const posixTest = it.skipIf(process.platform === "win32");

type JsonRecord = Record<string, unknown>;

function forbidLegacy(): never {
  throw new Error(
    "LEGACY TS SESSIONS.OPEN INVOKED DURING BLOOD SCHEDULE E2E RUN",
  );
}

type HostRuntimes = NonNullable<Parameters<typeof startHost>[0]["runtimes"]>;

/** Empty OAR registry that can be armed to throw on any `acp` lookup during schedule execution. */
function emptyOarRegistry(): {
  readonly registry: HostRuntimes;
  readonly armPoison: () => void;
} {
  let armed = false;
  const registry: HostRuntimes = {
    list: () => [],
    get(id: string) {
      if (armed && (id === "acp" || id.startsWith("acp."))) {
        throw new Error(
          `OAR REGISTRY MUST NOT BE CONSULTED FOR BLOOD RUNTIME '${id}'`,
        );
      }
      return undefined;
    },
  };
  return {
    registry,
    armPoison: () => {
      armed = true;
    },
  };
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecord(
  obj: JsonRecord | undefined,
  key: string,
  label: string,
): JsonRecord {
  const value = obj?.[key];
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${label}`);
  }
  return value;
}

function readString(
  obj: JsonRecord | undefined,
  key: string,
  label: string,
): string {
  const value = obj?.[key];
  if (typeof value !== "string") {
    throw new TypeError(`Expected string at ${label}`);
  }
  return value;
}

async function openClient(host: Host): Promise<ReturnType<typeof connect>> {
  const client = connect(
    `ws://127.0.0.1:${String(host.port)}/ws`,
    host.token === undefined ? {} : { authorization: `Bearer ${host.token}` },
  );
  await client.greeted;
  return client;
}

describe("Wave 5 Track 2 (T12): Blood ACP HostSchedules E2E", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
  }, 60_000);

  posixBloodTest(
    "runs Blood ACP schedules end-to-end with OAR absent/poisoned, commits once, delivers once, cleans up worktree, and rejects headless interactive approvals",
    async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = scratchDirectory("yuki-blood-sched-t12-");
      const isolatedHome = join(dir, "home");
      const dataDir = join(dir, "data");
      const worktreesDir = join(dir, "worktrees");
      const repoDir = join(dir, "repo");
      const brokerRoot = join(dir, "brokers");
      mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      vi.stubEnv("HOME", isolatedHome);
      repository(repoDir);

      const oar = emptyOarRegistry();
      const host = await startHost({
        dataDir,
        worktreesDir,
        port: 0,
        timer: false,
        runtimes: oar.registry,
        localDaemon: {
          backend: "blood",
          bloodServerBin,
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--unique-session"],
          root: brokerRoot,
          fingerprint: "fp-t12-e2e-1",
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 5000, requestMs: 10_000 },
        },
      });
      const openSpy = vi
        .spyOn(host.product.sessions, "open")
        .mockImplementation(forbidLegacy);
      const client = await openClient(host);

      cleanups.push(async () => {
        client.close();
        await host.localDaemon?.stopBroker(true).catch(() => undefined);
        await host.stop().catch(() => undefined);
        rmSync(dir, { recursive: true, force: true });
      });

      const addedProj = await client.call<JsonRecord>("projects", "add", {
        path: repoDir,
        name: "BloodSchedRepo",
      });
      const projectId = readString(
        readRecord(addedProj, "project", "project"),
        "id",
        "project.id",
      );

      const createdAgent = await client.call<JsonRecord>("agents", "create", {
        name: "BloodSchedAcp",
        runtime: "acp",
      });
      const agentId = readString(
        readRecord(createdAgent, "agent", "agent"),
        "id",
        "agent.id",
      );

      // 1. Create a Blood ACP schedule with worktree isolation and run it via real wire op `schedules.runNow`.
      const created = await client.call<JsonRecord>("schedules", "create", {
        name: "Blood Nightly Audit",
        prompt: "delayed-turn:20:75:25:blood-schedule-ok",
        projectId,
        agentId,
        cron: "0 9 * * *",
        timezone: "UTC",
        isolation: "worktree",
        archiveOnFinish: true,
      });
      const schedule = readRecord(created, "schedule", "schedule");
      const scheduleId = readString(schedule, "id", "schedule.id");
      expect(schedule.runtimeId).toBe("acp");
      expect(schedule.status).toBe("active");

      // 2. Also verify creating by `runtimeId: "acp"` (without explicit agentId) works on Blood.
      const byRuntime = await client.call<JsonRecord>("schedules", "create", {
        name: "By Runtime ACP",
        prompt: "delayed-turn:10:15:5:by-runtime-ok",
        projectId,
        runtimeId: "acp",
        cron: "30 9 * * *",
        timezone: "UTC",
      });
      const byRuntimeId = readString(
        readRecord(byRuntime, "schedule", "byRuntime.schedule"),
        "id",
        "byRuntime.id",
      );

      // 3. Headless interactive permission request schedule.
      const interactive = await client.call<JsonRecord>("schedules", "create", {
        name: "Interactive Tool Schedule",
        prompt: "create-file:should-not-be-created.txt",
        projectId,
        agentId,
        cron: "0 10 * * *",
        timezone: "UTC",
      });
      const interactiveId = readString(
        readRecord(interactive, "schedule", "interactive.schedule"),
        "id",
        "interactive.id",
      );

      // Arm OAR poison before executing: schedule execution must never consult OAR.
      oar.armPoison();
      const ran = await client.call<JsonRecord>("schedules", "runNow", {
        id: scheduleId,
      });
      const run = readRecord(ran, "run", "runNow.run");
      expect(run.status).toBe("succeeded");
      expect(run.runtimeId).toBe("acp");
      expect(run.error).toBeNull();
      expect(run.output).toBe("working:blood-schedule-ok");
      const runConvId = readString(run, "conversationId", "run.conversationId");
      const runCwd = readString(run, "cwd", "run.cwd");
      expect(runCwd).toContain("schedule-worktrees");
      // Blood session was disposed before worktree cleanup, so the isolated worktree is gone.
      expect(existsSync(runCwd)).toBe(false);

      // Legacy TS Sessions.open was never called; OAR was absent/poisoned.
      expect(openSpy).not.toHaveBeenCalled();

      // Committed once in Blood session + usage tables, retired cleanly.
      expect(
        host.store.value(
          "SELECT COUNT(*) FROM session WHERE runtime = 'acp' AND purpose = 'naming' AND retired = 1 AND native_id IS NOT NULL AND remote_seq > 0",
        ),
      ).toBe(1);
      expect(
        host.store.value("SELECT COUNT(*) FROM usage WHERE provider = 'acp'"),
      ).toBe(1);
      expect(
        Number(
          host.store.value(
            "SELECT SUM(input) FROM usage WHERE provider = 'acp'",
          ) ?? 0,
        ),
      ).toBe(75);
      expect(
        Number(
          host.store.value(
            "SELECT SUM(output) FROM usage WHERE provider = 'acp'",
          ) ?? 0,
        ),
      ).toBe(25);

      // Delivered once: 1 schedule_run, 1 standalone archived conversation, 1 unread Inbox item, 0 tasks.
      expect(
        host.store.value(
          "SELECT COUNT(*) FROM schedule_run WHERE schedule_id = ?",
          scheduleId,
        ),
      ).toBe(1);
      expect(host.store.value("SELECT COUNT(*) FROM task")).toBe(0);

      const chat = host.product.engine.conversations.get(runConvId);
      expect(chat).toBeDefined();
      expect(chat?.taskId).toBeUndefined();
      expect(chat?.ownContext).toBe(true);
      expect(chat?.archived).toBe(true);
      const msgs = host.product.engine.timeline.window(runConvId, 10).messages;
      expect(msgs.map((m) => [m.author, m.text])).toEqual([
        ["user", "delayed-turn:20:75:25:blood-schedule-ok"],
        ["agent", "working:blood-schedule-ok"],
      ]);

      const openInbox = host.product.tasks.inbox.list("open");
      expect(openInbox).toHaveLength(1);
      expect(openInbox[0]).toMatchObject({
        kind: "schedule",
        taskId: null,
        conversationId: runConvId,
        unread: true,
        title: "Blood Nightly Audit",
        status: "succeeded",
      });

      const byRuntimeRun = await client.call<JsonRecord>(
        "schedules",
        "runNow",
        { id: byRuntimeId },
      );
      expect(readRecord(byRuntimeRun, "run", "byRuntimeRun.run")).toMatchObject(
        {
          status: "succeeded",
          runtimeId: "acp",
          output: "working:by-runtime-ok",
          error: null,
        },
      );

      // Headless interactive permission request aborts immediately without hanging or writing files.
      const interactiveRes = await client.call<JsonRecord>(
        "schedules",
        "runNow",
        { id: interactiveId },
      );
      expect(
        readRecord(interactiveRes, "run", "interactiveRes.run"),
      ).toMatchObject({
        status: "failed",
        runtimeId: "acp",
        error: "Scheduled session requested interactive input",
      });
      expect(existsSync(join(repoDir, "should-not-be-created.txt"))).toBe(
        false,
      );
    },
    60_000,
  );

  posixBloodTest(
    "does not fire a completed or caught-up Blood ACP schedule twice across Host restart",
    async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = scratchDirectory("yuki-blood-sched-restart-");
      const isolatedHome = join(dir, "home");
      const dataDir = join(dir, "data");
      const worktreesDir = join(dir, "worktrees");
      const repoDir = join(dir, "repo");
      const brokerRoot = join(dir, "brokers");
      mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      vi.stubEnv("HOME", isolatedHome);
      repository(repoDir);

      let clock = Date.parse("2026-06-01T08:59:00.000Z");
      const activeHosts: Host[] = [];
      cleanups.push(async () => {
        for (const host of activeHosts.splice(0).toReversed()) {
          await host.localDaemon?.stopBroker(true).catch(() => undefined);
          await host.stop().catch(() => undefined);
        }
        rmSync(dir, { recursive: true, force: true });
      });

      const bootHost = async (): Promise<{
        readonly host: Host;
        readonly armPoison: () => void;
      }> => {
        const oar = emptyOarRegistry();
        const host = await startHost({
          dataDir,
          worktreesDir,
          port: 0,
          now: () => clock,
          timer: false,
          runtimes: oar.registry,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            acpCommand: process.execPath,
            acpArgs: [mockAcpAgentPath, "--unique-session"],
            root: brokerRoot,
            fingerprint: "fp-t12-restart",
            idleMs: 60_000,
            unattendedMs: 60_000,
            remote: { helloMs: 5000, requestMs: 10_000 },
          },
        });
        activeHosts.push(host);
        vi.spyOn(host.product.sessions, "open").mockImplementation(
          forbidLegacy,
        );
        return { host, armPoison: oar.armPoison };
      };

      const { host: host1, armPoison: armPoison1 } = await bootHost();
      const client1 = await openClient(host1);
      cleanups.push(() => {
        client1.close();
      });

      const addedProj = await client1.call<JsonRecord>("projects", "add", {
        path: repoDir,
        name: "RestartSchedRepo",
      });
      const projectId = readString(
        readRecord(addedProj, "project", "project"),
        "id",
        "project.id",
      );
      const createdAgent = await client1.call<JsonRecord>("agents", "create", {
        name: "RestartBloodAcp",
        runtime: "acp",
      });
      const agentId = readString(
        readRecord(createdAgent, "agent", "agent"),
        "id",
        "agent.id",
      );

      const onceRes = await client1.call<JsonRecord>("schedules", "create", {
        name: "One-Shot Blood Check",
        prompt: "delayed-turn:20:40:10:once-done",
        projectId,
        agentId,
        cron: "0 9 * * *",
        timezone: "UTC",
        maxRuns: 1,
      });
      const onceId = readString(
        readRecord(onceRes, "schedule", "once.schedule"),
        "id",
        "once.id",
      );

      const dailyRes = await client1.call<JsonRecord>("schedules", "create", {
        name: "Daily Blood Check",
        prompt: "delayed-turn:20:40:10:daily-done",
        projectId,
        agentId,
        cron: "0 9 * * *",
        timezone: "UTC",
      });
      const dailyId = readString(
        readRecord(dailyRes, "schedule", "daily.schedule"),
        "id",
        "daily.id",
      );

      // Advance past 09:00 UTC and tick twice synchronously: each schedule must fire only once.
      armPoison1();
      clock = Date.parse("2026-06-01T09:00:05.000Z");
      host1.product.schedules.tick(clock);
      host1.product.schedules.tick(clock);
      await host1.product.schedules.waitForIdle();

      expect(host1.product.schedules.getView(onceId)).toMatchObject({
        status: "completed",
        nextRunAt: null,
        runCount: 1,
        lastRunStatus: "succeeded",
      });
      expect(host1.product.schedules.getView(dailyId)).toMatchObject({
        status: "active",
        nextRunAt: Date.parse("2026-06-02T09:00:00.000Z"),
        runCount: 1,
        lastRunStatus: "succeeded",
      });
      expect(host1.store.value("SELECT COUNT(*) FROM schedule_run")).toBe(2);
      expect(host1.product.tasks.inbox.list("open")).toHaveLength(2);

      // Stop Host 1 (Broker + SQLite remain intact), advance clock past two missed daily windows.
      client1.close();
      await host1.stop();
      activeHosts.pop();
      clock = Date.parse("2026-06-03T10:00:00.000Z");

      // Restart Host 2 -> startup recovery + tick must NOT replay completed or missed runs.
      const { host: host2, armPoison: armPoison2 } = await bootHost();
      armPoison2();
      host2.product.schedules.tick(clock);
      await host2.product.schedules.waitForIdle();

      expect(host2.product.schedules.getView(onceId)).toMatchObject({
        status: "completed",
        nextRunAt: null,
        runCount: 1,
        lastRunStatus: "succeeded",
      });
      expect(host2.product.schedules.getView(dailyId)).toMatchObject({
        status: "active",
        nextRunAt: Date.parse("2026-06-04T09:00:00.000Z"),
        runCount: 1,
        lastRunStatus: "succeeded",
      });
      expect(
        host2.store.value(
          "SELECT COUNT(*) FROM schedule_run WHERE schedule_id = ?",
          onceId,
        ),
      ).toBe(1);
      expect(
        host2.store.value(
          "SELECT COUNT(*) FROM schedule_run WHERE schedule_id = ?",
          dailyId,
        ),
      ).toBe(1);
      expect(host2.product.tasks.inbox.list("open")).toHaveLength(2);
      expect(host2.store.value("SELECT COUNT(*) FROM task")).toBe(0);
    },
    60_000,
  );

  posixTest(
    "ADR-0013: refuses schedule pause, delete, update transfer, and runNow with machine_offline when remote SSH verification is unavailable",
    async () => {
      const lab = await yard({ runs: false });
      cleanups.push(async () => {
        await lab.close();
      });

      const { host: sshTarget } = await lab.lab();
      await lab.connect(sshTarget.id);
      await lab.standing(sshTarget.id, "connected");

      const localProjectDir = join(lab.home, "local-repo");
      const remoteProjectDir = join(lab.home, "remote-repo");
      mkdirSync(localProjectDir, { recursive: true });
      mkdirSync(remoteProjectDir, { recursive: true });

      const localProjRes = await lab.world.call<JsonRecord>("projects", "add", {
        path: localProjectDir,
        name: "LocalGuardRepo",
      });
      const localProjectId = readString(
        readRecord(localProjRes, "project", "localProject"),
        "id",
        "localProject.id",
      );
      const localAgentRes = await lab.world.call<JsonRecord>(
        "agents",
        "create",
        {
          name: "LocalWorker",
          runtime: "claude",
        },
      );
      const localAgentId = readString(
        readRecord(localAgentRes, "agent", "localAgent"),
        "id",
        "localAgent.id",
      );

      const { project: remoteProject } = await lab.addProject(
        sshTarget.machineId,
        remoteProjectDir,
        "RemoteGuardRepo",
      );
      const remoteAgentRes = await lab.world.call<JsonRecord>(
        "agents",
        "create",
        {
          name: "RemoteWorker",
          runtime: "claude",
          machineId: sshTarget.machineId,
        },
      );
      const remoteAgentId = readString(
        readRecord(remoteAgentRes, "agent", "remoteAgent"),
        "id",
        "remoteAgent.id",
      );

      const created = await lab.world.call<JsonRecord>("schedules", "create", {
        name: "Remote ADR-0013 Guarded Plan",
        prompt: "Audit remote repo",
        projectId: remoteProject.id,
        agentId: remoteAgentId,
        cron: "0 9 * * *",
        timezone: "UTC",
      });
      const scheduleId = readString(
        readRecord(created, "schedule", "remoteSchedule"),
        "id",
        "remoteSchedule.id",
      );
      await until(
        () =>
          lab.world.host.product.schedules.getView(scheduleId)
            ?.remoteSyncedAt !== null,
        "remote schedule synced to SSH daemon",
        10_000,
      );

      // Disconnect SSH so remote verification is unavailable.
      await lab.disconnect(sshTarget.id);
      await lab.standing(sshTarget.id, "disconnected");

      await expect(
        lab.world.call("schedules", "pause", { id: scheduleId }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      await expect(
        lab.world.call("schedules", "delete", { id: scheduleId }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      await expect(
        lab.world.call("schedules", "update", {
          id: scheduleId,
          projectId: localProjectId,
          agentId: localAgentId,
        }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });
      await expect(
        lab.world.call("schedules", "runNow", { id: scheduleId }),
      ).rejects.toMatchObject({ problem: { code: "machine_offline" } });

      // State stayed intact while offline.
      expect(
        lab.world.host.product.schedules.getView(scheduleId),
      ).toMatchObject({
        status: "active",
        machineId: sshTarget.machineId,
        projectId: remoteProject.id,
      });

      // Reconnect SSH -> online verification permits pause and delete.
      await lab.connect(sshTarget.id);
      await lab.standing(sshTarget.id, "connected");

      const paused = await lab.world.call<JsonRecord>("schedules", "pause", {
        id: scheduleId,
      });
      expect(readRecord(paused, "schedule", "paused.schedule").status).toBe(
        "paused",
      );
      const deleted = await lab.world.call<{ deleted: boolean }>(
        "schedules",
        "delete",
        { id: scheduleId },
      );
      expect(deleted.deleted).toBe(true);
    },
    60_000,
  );
});
