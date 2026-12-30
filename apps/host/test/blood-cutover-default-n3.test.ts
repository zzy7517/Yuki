/*
 * Wave 5 Track 3 (`w5-n1-n3-cutover`) Acceptance Suite:
 * Verifies default Blood broker selection (`auto` policy), explicit
 * `YUKI_BROKER_BACKEND=node|blood|auto` override semantics, clean Node fallback
 * on unsupported platforms and clean checkouts without `yuki-server`, fail-closed
 * rejection for explicit `blood` with missing binary or Windows, and `releaseProject`
 * Blood session disposal.
 *
 * Headless only; isolated temp dirs; NEVER touches live `~/.yuki`.
 */
import type {
  AgentResults,
  ConversationResults,
  MessageView,
  ProjectResults,
  TaskResults,
  TimelineSection,
} from "@yuki/client-contracts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHost } from "../src/host";
import {
  bloodBrokerAutoSupported,
  resolveBloodBrokerBinary,
  resolveBrokerBackend,
} from "../src/local-daemon";
import {
  BLOOD_COMMIT_BATCH_CAPABILITY,
  BLOOD_ENGINE_CAPABILITY,
  Live,
} from "../src/sessions";
import { Fold } from "../src/sessions/fold";
import { SessionStore } from "../src/sessions/store";
import { connect, section, until } from "./client";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const tempRoot = process.env.TMPDIR ?? "/tmp";
const defaultBloodBin = join(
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
const testBin = process.env.YUKI_TEST_SERVER_BIN ?? defaultBloodBin;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const defaultBloodTest = it.skipIf(
  !bloodBrokerAutoSupported() ||
    (!requireBloodBin && !existsSync(defaultBloodBin)),
);

function forbidLegacy(): never {
  throw new Error(
    "LEGACY TS FOLD / LIVE / APPEND / OPEN INVOKED DURING DEFAULT LINUX X64 BLOOD RUN",
  );
}

describe("resolveBrokerBackend default cutover & platform policy", () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeFakeBin(): { dir: string; bin: string; missing: string } {
    const dir = mkdtempSync(join(tempRoot, "yuki-n3-cutover-policy-"));
    dirs.push(dir);
    const bin = join(dir, "yuki-server");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return { dir, bin, missing: join(dir, "missing-yuki-server") };
  }

  it("defaults to Blood on linux/x64 when YUKI_BROKER_BACKEND is unset or auto and binary exists", () => {
    const { bin } = makeFakeBin();
    expect(bloodBrokerAutoSupported("linux", "x64")).toBe(true);
    expect(
      resolveBrokerBackend(
        {},
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toEqual({ kind: "blood", bin });
    expect(
      resolveBrokerBackend(
        {},
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BROKER_BACKEND: "auto", YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toEqual({ kind: "blood", bin });
  });

  it("honors YUKI_BROKER_BACKEND=node emergency rollback and explicit options.backend precedence", () => {
    const { bin } = makeFakeBin();
    expect(
      resolveBrokerBackend(
        {},
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BROKER_BACKEND: "node", YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toEqual({ kind: "node" });
    expect(
      resolveBrokerBackend(
        { backend: "node" },
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BROKER_BACKEND: "blood", YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toEqual({ kind: "node" });
    expect(
      resolveBrokerBackend(
        { backend: "blood" },
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BROKER_BACKEND: "node", YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toEqual({ kind: "blood", bin });
  });

  it("falls back cleanly to Node on clean checkouts without yuki-server and on unverified platforms under auto", () => {
    const { bin, missing } = makeFakeBin();
    // Clean linux/x64 checkout without binary -> Node fallback
    expect(
      resolveBrokerBackend(
        {},
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BLOOD_SERVER_BIN: missing },
        },
      ),
    ).toEqual({ kind: "node" });

    for (const path of [bin, missing]) {
      expect(
        resolveBrokerBackend(
          {},
          {
            platform: "darwin",
            arch: "arm64",
            env: { YUKI_BLOOD_SERVER_BIN: path },
          },
        ),
      ).toEqual(path === bin ? { kind: "blood", bin } : { kind: "node" });
    }
    for (const [platform, arch] of [
      ["win32", "x64"],
      ["darwin", "x64"],
      ["linux", "arm64"],
    ] as const) {
      expect(bloodBrokerAutoSupported(platform, arch)).toBe(false);
      expect(
        resolveBrokerBackend(
          {},
          {
            platform,
            arch,
            env: { YUKI_BROKER_BACKEND: "auto", YUKI_BLOOD_SERVER_BIN: bin },
          },
        ),
      ).toEqual({ kind: "node" });
    }

    // Node CJS --with-runtimes fixtures stay on Node under auto, but honor explicit blood
    expect(
      resolveBrokerBackend(
        { withRuntimes: "/tmp/fixture-runtime.cjs" },
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toEqual({ kind: "node" });
    expect(
      resolveBrokerBackend(
        { backend: "blood", withRuntimes: "/tmp/fixture-runtime.cjs" },
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toEqual({ kind: "blood", bin });
  });

  it("fails closed on explicit blood with missing binary, Windows, or invalid YUKI_BROKER_BACKEND", () => {
    const { bin, missing } = makeFakeBin();
    expect(() =>
      resolveBrokerBackend(
        {},
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BROKER_BACKEND: "blood", YUKI_BLOOD_SERVER_BIN: missing },
        },
      ),
    ).toThrow(/Blood local broker binary not found/u);

    expect(() =>
      resolveBrokerBackend(
        {},
        {
          platform: "win32",
          arch: "x64",
          env: { YUKI_BROKER_BACKEND: "blood", YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toThrow(/not supported on Windows/u);

    expect(() =>
      resolveBrokerBackend(
        {},
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BROKER_BACKEND: "typo", YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toThrow(/Invalid YUKI_BROKER_BACKEND/u);

    // Explicit blood opt-in on non-Windows POSIX still works when binary exists
    expect(
      resolveBrokerBackend(
        {},
        {
          platform: "darwin",
          arch: "arm64",
          env: { YUKI_BROKER_BACKEND: "blood", YUKI_BLOOD_SERVER_BIN: bin },
        },
      ),
    ).toEqual({ kind: "blood", bin });
  });

  it("ignores empty YUKI_BLOOD_SERVER_BIN and rejects directory paths in YUKI_BLOOD_SERVER_BIN", () => {
    const { dir } = makeFakeBin();
    const resolved = resolveBloodBrokerBinary(
      undefined,
      { YUKI_BLOOD_SERVER_BIN: "   " },
      process.platform,
    );
    expect(resolved).toBe(
      existsSync(defaultBloodBin) ? resolvePath(defaultBloodBin) : null,
    );

    expect(resolveBloodBrokerBinary(dir)).toBeNull();
    expect(() =>
      resolveBrokerBackend(
        { backend: "blood", bloodServerBin: dir },
        { platform: "linux", arch: "x64", env: {} },
      ),
    ).toThrow(/Blood local broker binary not found/u);
    expect(
      resolveBrokerBackend(
        {},
        {
          platform: "linux",
          arch: "x64",
          env: { YUKI_BLOOD_SERVER_BIN: dir },
        },
      ),
    ).toEqual({ kind: "node" });
    expect(() =>
      resolveBrokerBackend(
        {},
        {
          platform: "linux",
          arch: "x64",
          env: {
            YUKI_BROKER_BACKEND: "blood",
            YUKI_BLOOD_SERVER_BIN: dir,
          },
        },
      ),
    ).toThrow(/Blood local broker binary not found/u);
  });
});

describe("Default Blood broker selection (startHost)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
  }, 60_000);

  defaultBloodTest(
    "boots Blood yuki-server broker by default on supported platforms with YUKI_BROKER_BACKEND unset, runs ACP turn without legacy TS Fold/Live, and disposes sessions on releaseProject",
    async () => {
      expect(existsSync(testBin)).toBe(true);
      vi.stubEnv("YUKI_BROKER_BACKEND", "");
      vi.stubEnv(
        "YUKI_BLOOD_SERVER_BIN",
        process.env.YUKI_TEST_SERVER_BIN ?? "",
      );

      const dir = mkdtempSync(join(tempRoot, "yuki-n3-default-blood-"));
      const dataDir = join(dir, "data");
      const projectDir = join(dir, "project");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      vi.spyOn(Fold.prototype, "see").mockImplementation(forbidLegacy);
      vi.spyOn(Fold.prototype, "user").mockImplementation(forbidLegacy);
      vi.spyOn(Fold.prototype, "end").mockImplementation(forbidLegacy);
      vi.spyOn(Live.prototype, "prompt").mockImplementation(forbidLegacy);
      vi.spyOn(SessionStore.prototype, "append").mockImplementation(
        forbidLegacy,
      );

      // Exercise automatic selection without an explicit backend or binary.
      const host = await startHost({
        dataDir,
        port: 0,
        timer: false,
        taskRuns: false,
        localDaemon: {
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--unique-session"],
          root: join(dir, "brokers"),
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 5000, requestMs: 10_000 },
        },
      });
      cleanups.push(async () => {
        await host.localDaemon?.stopBroker(true).catch(() => undefined);
        await host.stop().catch(() => undefined);
      });
      vi.spyOn(host.product.sessions, "open").mockImplementation(forbidLegacy);

      expect(host.localDaemon?.backendKind).toBe("blood");
      expect(host.localDaemon?.fingerprint.startsWith("blood-")).toBe(true);

      const program = await host.localDaemon?.ensureConnected();
      expect(program?.hello.name).toBe("yuki-broker-blood");
      expect(program?.hello.capabilities).toContain(BLOOD_ENGINE_CAPABILITY);
      expect(program?.hello.capabilities).toContain(
        BLOOD_COMMIT_BATCH_CAPABILITY,
      );

      const client = connect(
        `ws://127.0.0.1:${String(host.port)}/ws`,
        host.token === undefined
          ? {}
          : { authorization: `Bearer ${host.token}` },
      );
      cleanups.push(() => {
        client.close();
      });
      await client.greeted;

      const { project } = await client.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: projectDir, name: "DefaultBloodProject" },
      );
      const { agent } = await client.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "DefaultBloodAcp", runtime: "acp" },
      );
      const { conversation: chat } = await client.call<
        ConversationResults["create"]
      >("conversations", "create", {
        projectId: project.id,
        name: "DefaultBloodChat",
        agentIds: [agent.id],
      });
      client.wire.subscribe(`conversations.${chat.id}`);
      await until(
        () =>
          (client.state().targets[`conversations.${chat.id}`]?.version ?? 0) >
          0,
        "conversation followed",
      );

      const sent = await client.call<ConversationResults["send"]>(
        "conversations",
        "send",
        { conversationId: chat.id, text: "hello default blood" },
      );
      const replyId = sent.replies[0]?.id;
      expect(replyId).toBeTruthy();
      await until(
        () =>
          (
            section<TimelineSection>(
              client,
              `conversations.${chat.id}`,
              "timeline",
            )?.messages ?? []
          ).some((m: MessageView) => m.id === replyId && m.status === "done"),
        "default blood reply done",
        15_000,
      );

      const statusBeforeRelease = await host.localDaemon?.runtimes.sessionsOf();
      expect(
        statusBeforeRelease?.filter((s) => s.live).length,
      ).toBeGreaterThanOrEqual(1);

      await host.product.sessions.releaseProject(project.id);
      await vi.waitFor(
        async () => {
          const status = await host.localDaemon?.runtimes.sessionsOf();
          expect(status?.filter((s) => s.live).length).toBe(0);
        },
        { timeout: 10_000 },
      );
    },
    30_000,
  );

  defaultBloodTest(
    "supports YUKI_BROKER_BACKEND=node emergency rollback, clean-checkout fallback, and fail-closed YUKI_BROKER_BACKEND=blood",
    async () => {
      const dir = mkdtempSync(join(tempRoot, "yuki-n3-rollback-"));
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      // 1. Emergency rollback via YUKI_BROKER_BACKEND=node even though yuki-server exists
      vi.stubEnv("YUKI_BROKER_BACKEND", "node");
      vi.stubEnv("YUKI_BLOOD_SERVER_BIN", testBin);
      const nodeHost = await startHost({
        dataDir: join(dir, "node-data"),
        port: 0,
        timer: false,
        taskRuns: false,
        localDaemon: {
          root: join(dir, "node-brokers"),
          loginShell: false,
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 10_000, requestMs: 10_000 },
        },
      });
      cleanups.push(async () => {
        await nodeHost.localDaemon?.stopBroker(true).catch(() => undefined);
        await nodeHost.stop().catch(() => undefined);
      });
      expect(nodeHost.localDaemon?.backendKind).toBe("node");
      expect(nodeHost.localDaemon?.fingerprint.startsWith("blood-")).toBe(
        false,
      );
      const nodeProgram = await nodeHost.localDaemon?.ensureConnected();
      expect(nodeProgram?.hello.name).not.toBe("yuki-broker-blood");
      expect(nodeProgram?.hello.capabilities).not.toContain(
        BLOOD_ENGINE_CAPABILITY,
      );

      // 2. Fail-closed YUKI_BROKER_BACKEND=blood when binary is missing
      const missingBin = join(dir, "nonexistent-yuki-server");
      vi.stubEnv("YUKI_BROKER_BACKEND", "blood");
      vi.stubEnv("YUKI_BLOOD_SERVER_BIN", missingBin);
      await expect(
        startHost({
          dataDir: join(dir, "fail-data"),
          port: 0,
          timer: false,
          taskRuns: false,
          localDaemon: { root: join(dir, "fail-brokers") },
        }),
      ).rejects.toThrow(/Blood local broker binary not found/u);

      // 3. Clean-checkout fallback: YUKI_BROKER_BACKEND=auto with missing binary -> Node
      vi.stubEnv("YUKI_BROKER_BACKEND", "auto");
      vi.stubEnv("YUKI_BLOOD_SERVER_BIN", missingBin);
      const fallbackHost = await startHost({
        dataDir: join(dir, "fallback-data"),
        port: 0,
        timer: false,
        taskRuns: false,
        localDaemon: { root: join(dir, "fallback-brokers") },
      });
      cleanups.push(async () => {
        await fallbackHost.localDaemon?.stopBroker(true).catch(() => undefined);
        await fallbackHost.stop().catch(() => undefined);
      });
      expect(fallbackHost.localDaemon?.backendKind).toBe("node");
    },
    30_000,
  );

  defaultBloodTest(
    "disposes Blood sessions across clearConversation, remodel (reopening with new model), releaseAgent, clearContext, letGoTask, and cascade-deleted forgetTask",
    async () => {
      expect(existsSync(testBin)).toBe(true);
      vi.stubEnv("YUKI_BROKER_BACKEND", "");
      vi.stubEnv(
        "YUKI_BLOOD_SERVER_BIN",
        process.env.YUKI_TEST_SERVER_BIN ?? "",
      );

      const dir = mkdtempSync(join(tempRoot, "yuki-n3-retire-blood-"));
      const dataDir = join(dir, "data");
      const projectDir = join(dir, "project");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const host = await startHost({
        dataDir,
        port: 0,
        timer: false,
        taskRuns: true,
        localDaemon: {
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--unique-session"],
          root: join(dir, "brokers"),
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 5000, requestMs: 10_000 },
        },
      });
      cleanups.push(async () => {
        await host.localDaemon?.stopBroker(true).catch(() => undefined);
        await host.stop().catch(() => undefined);
      });

      const client = connect(
        `ws://127.0.0.1:${String(host.port)}/ws`,
        host.token === undefined
          ? {}
          : { authorization: `Bearer ${host.token}` },
      );
      cleanups.push(() => {
        client.close();
      });
      await client.greeted;

      const sessions = host.product.sessions;
      const expectZeroBloodSessions = async (): Promise<void> => {
        await vi.waitFor(
          async () => {
            const brokerLive = (
              (await host.localDaemon?.runtimes.sessionsOf()) ?? []
            ).filter((s) => s.live).length;
            expect(brokerLive).toBe(0);
            expect(sessions.blood.drivers.list()).toHaveLength(0);
          },
          { timeout: 10_000 },
        );
      };

      const { project } = await client.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: projectDir, name: "RetireBloodProject" },
      );
      const { agent } = await client.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "RetireBloodAcp", runtime: "acp" },
      );

      const sendAndWait = async (
        conversationId: string,
        text: string,
      ): Promise<void> => {
        client.wire.subscribe(`conversations.${conversationId}`);
        await until(
          () =>
            (client.state().targets[`conversations.${conversationId}`]
              ?.version ?? 0) > 0,
          `follow ${conversationId}`,
        );
        const sent = await client.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId, text },
        );
        const replyId = sent.replies[0]?.id;
        expect(replyId).toBeTruthy();
        await until(
          () =>
            (
              section<TimelineSection>(
                client,
                `conversations.${conversationId}`,
                "timeline",
              )?.messages ?? []
            ).some((m: MessageView) => m.id === replyId && m.status === "done"),
          `reply ${String(replyId)} done`,
          15_000,
        );
      };

      // 1. clearConversation disposes the live Blood session.
      const { conversation: chat1 } = await client.call<
        ConversationResults["create"]
      >("conversations", "create", {
        projectId: project.id,
        name: "ClearChat",
        agentIds: [agent.id],
      });
      await sendAndWait(chat1.id, "hello clear");
      expect(sessions.blood.drivers.list()).toHaveLength(1);
      await sessions.clearConversation(chat1.id);
      await expectZeroBloodSessions();

      // 2. remodel disposes idle Blood session and forces reopen with new model + new native_id.
      const { conversation: chat2 } = await client.call<
        ConversationResults["create"]
      >("conversations", "create", {
        projectId: project.id,
        name: "RemodelChat",
        agentIds: [agent.id],
      });
      await sendAndWait(chat2.id, "before remodel");
      const sessionId2 = String(
        host.store.value(
          "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
          chat2.id,
          agent.id,
        ),
      );
      const nativeIdBefore = sessions.get(sessionId2)?.nativeId;
      expect(nativeIdBefore).toBeTruthy();
      expect(sessions.blood.drivers.list()).toHaveLength(1);

      await sessions.remodel(agent.id, "new-model-v2");
      await expectZeroBloodSessions();

      await sendAndWait(chat2.id, "after remodel");
      const afterRemodel = sessions.get(sessionId2);
      expect(afterRemodel?.nativeId).toBeTruthy();
      expect(afterRemodel?.nativeId).not.toBe(nativeIdBefore);
      expect(afterRemodel?.model).toBe("new-model-v2");
      expect(sessions.blood.drivers.list()).toHaveLength(1);

      // 3. releaseAgent disposes Blood sessions for the agent.
      await sessions.releaseAgent(agent.id);
      await expectZeroBloodSessions();

      // 4. clearContext disposes shared project-context Blood sessions belonging to (projectId, agentId).
      const { record: ctxRecord } = sessions.forTurn(agent, project.id, {
        cwd: projectDir,
        marks: () => [],
      });
      const ctxRun = await sessions.run(
        ctxRecord,
        agent,
        "before clearContext",
        "ctx",
      );
      expect(ctxRun.end.status).toBe("completed");
      expect(sessions.blood.drivers.list()).toHaveLength(1);
      await sessions.clearContext(project.id, agent.id);
      await expectZeroBloodSessions();

      // 5. letGoTask and cascade-deleted forgetTask dispose Blood task sessions cleanly.
      const madeTasks = await client.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "LetGoTask",
              description: "delayed-turn:20:50:10:letgo-ok",
              assignee: agent.id,
            },
          ],
        },
      );
      const task1 = madeTasks.tasks[0];
      expect(task1).toBeTruthy();
      // Drivers are idle both before the first prompt and after settlement.
      const settledTaskSession = async (taskId: string) => {
        const entry = await vi.waitFor(
          () => {
            expect(
              host.store.value(
                "SELECT status FROM task_run WHERE task_id = ?",
                taskId,
              ),
            ).toBe("completed");
            const driver = sessions.blood.drivers
              .list()
              .find((s) => s.taskId === taskId);
            if (!driver) {
              throw new Error("Missing settled task driver");
            }
            expect(sessions.blood.isRunning(driver.sessionId)).toBe(false);
            return driver;
          },
          { timeout: 15_000 },
        );
        return entry.sessionId;
      };
      await settledTaskSession(String(task1?.id));
      sessions.letGoTask(String(task1?.id));
      await expectZeroBloodSessions();

      const madeTasks2 = await client.call<TaskResults["create"]>(
        "tasks",
        "create",
        {
          projectId: project.id,
          tasks: [
            {
              title: "ForgetTask",
              description: "delayed-turn:20:50:10:forget-ok",
              assignee: agent.id,
            },
          ],
        },
      );
      const task2 = madeTasks2.tasks[0];
      expect(task2).toBeTruthy();
      const task2SessionId = await settledTaskSession(String(task2?.id));
      // Simulate SQLite ON DELETE CASCADE removing the session row BEFORE forgetTask runs.
      host.store.run("DELETE FROM task WHERE id = ?", String(task2?.id));
      expect(sessions.get(task2SessionId)).toBeUndefined();
      sessions.forgetTask(String(task2?.id));
      await expectZeroBloodSessions();
    },
    45_000,
  );

  defaultBloodTest(
    "recovers uncommitted partial output when ACP child crashes while Host is down and frees hostId for subsequent turns",
    async () => {
      expect(existsSync(testBin)).toBe(true);
      vi.stubEnv("YUKI_BROKER_BACKEND", "");
      vi.stubEnv(
        "YUKI_BLOOD_SERVER_BIN",
        process.env.YUKI_TEST_SERVER_BIN ?? "",
      );

      const dir = mkdtempSync(join(tempRoot, "yuki-n3-crash-restart-"));
      const dataDir = join(dir, "data");
      const projectDir = join(dir, "project");
      const crashStartedMarker = join(dir, "crash-turn-started");
      const crashedMarker = join(dir, "crashed-42");
      const detachGoMarker = join(dir, "host-detached");
      const acpScript = join(dir, "crashing-acp-agent.mjs");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      writeFileSync(
        acpScript,
        `#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const sessionId = "crash-acp-" + randomUUID();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        agentInfo: { name: "crashing-acp", version: "1.0.0" },
      },
    });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
  } else if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt ?? []).map((b) => b.text ?? "").join("\\n");
    if (text.includes("crash-mid-turn")) {
      writeFileSync(${JSON.stringify(crashStartedMarker)}, "1");
      // Wait until Host #1 is detached before streaming the partial chunk & crashing!
      const deadline = Date.now() + 10_000;
      while (!existsSync(${JSON.stringify(detachGoMarker)}) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial-before-crash" } });
      await new Promise((r) => setTimeout(r, 60));
      writeFileSync(${JSON.stringify(crashedMarker)}, "42");
      process.exit(42);
    }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + text } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
        { mode: 0o755 },
      );

      const daemonOpts = {
        acpCommand: process.execPath,
        acpArgs: [acpScript],
        root: join(dir, "brokers"),
        idleMs: 60_000,
        unattendedMs: 60_000,
        remote: { helloMs: 5000, requestMs: 10_000 },
      };

      const host1 = await startHost({
        dataDir,
        port: 0,
        timer: false,
        taskRuns: false,
        localDaemon: daemonOpts,
      });
      cleanups.push(async () => {
        await host1.localDaemon?.stopBroker(true).catch(() => undefined);
        await host1.stop().catch(() => undefined);
      });
      const c1 = connect(
        `ws://127.0.0.1:${String(host1.port)}/ws`,
        host1.token === undefined
          ? {}
          : { authorization: `Bearer ${host1.token}` },
      );
      cleanups.push(() => {
        c1.close();
      });
      await c1.greeted;

      const { project } = await c1.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: projectDir, name: "CrashProject" },
      );
      const { agent } = await c1.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "CrashAgent", runtime: "acp" },
      );
      const { conversation: chat } = await c1.call<
        ConversationResults["create"]
      >("conversations", "create", {
        projectId: project.id,
        name: "CrashChat",
        agentIds: [agent.id],
      });
      c1.wire.subscribe(`conversations.${chat.id}`);
      await until(
        () =>
          (c1.state().targets[`conversations.${chat.id}`]?.version ?? 0) > 0,
        "follow crash chat",
      );

      // Turn 1: establish live Blood ACP session.
      const sent1 = await c1.call<ConversationResults["send"]>(
        "conversations",
        "send",
        { conversationId: chat.id, text: "warmup" },
      );
      const reply1Id = sent1.replies[0]?.id;
      await until(
        () =>
          (
            section<TimelineSection>(c1, `conversations.${chat.id}`, "timeline")
              ?.messages ?? []
          ).some((m: MessageView) => m.id === reply1Id && m.status === "done"),
        "warmup turn done",
        15_000,
      );
      const brokerPid = host1.localDaemon?.program?.hello.pid;
      expect(brokerPid).toBeGreaterThan(0);
      const sessionId = String(
        host1.store.value(
          "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
          chat.id,
          agent.id,
        ),
      );
      const oldNativeId = host1.product.sessions.get(sessionId)?.nativeId;
      expect(oldNativeId).toBeTruthy();

      // Turn 2: starts running, then Host #1 stops/detaches while Blood Broker + Agent keep running.
      const sent2 = await c1.call<ConversationResults["send"]>(
        "conversations",
        "send",
        { conversationId: chat.id, text: "crash-mid-turn" },
      );
      const reply2Id = sent2.replies[0]?.id;
      await until(
        () =>
          existsSync(crashStartedMarker) &&
          (
            section<TimelineSection>(c1, `conversations.${chat.id}`, "timeline")
              ?.messages ?? []
          ).some(
            (m: MessageView) => m.id === reply2Id && m.status === "working",
          ),
        "crash turn reached agent and reply is working",
        10_000,
      );
      // Let `program.control("prompt")` RPC reply arrive on Host #1 before detaching.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 100);
      });

      // Stop Host #1 ONLY (broker stays alive) and signal the agent to emit partial chunk + exit(42).
      c1.close();
      await host1.stop();
      writeFileSync(detachGoMarker, "1");
      await until(
        () => existsSync(crashedMarker),
        "agent emitted partial chunk and exited 42",
        10_000,
      );
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150);
      });

      // Host #2 restarts on same dataDir + broker root -> same Broker PID reattached!
      const host2 = await startHost({
        dataDir,
        port: 0,
        timer: false,
        taskRuns: false,
        localDaemon: daemonOpts,
      });
      cleanups.push(async () => {
        await host2.localDaemon?.stopBroker(true).catch(() => undefined);
        await host2.stop().catch(() => undefined);
      });
      expect(host2.localDaemon?.program?.hello.pid).toBe(brokerPid);

      const c2 = connect(
        `ws://127.0.0.1:${String(host2.port)}/ws`,
        host2.token === undefined
          ? {}
          : { authorization: `Bearer ${host2.token}` },
      );
      cleanups.push(() => {
        c2.close();
      });
      await c2.greeted;
      c2.wire.subscribe(`conversations.${chat.id}`);
      await until(
        () =>
          (c2.state().targets[`conversations.${chat.id}`]?.version ?? 0) > 0,
        "host2 follow crash chat",
      );

      // Wait for Turn 2 to settle AND confirm "partial-before-crash" was recovered into SQLite!
      await until(
        () =>
          (
            section<TimelineSection>(c2, `conversations.${chat.id}`, "timeline")
              ?.messages ?? []
          ).some(
            (m: MessageView) =>
              m.id === reply2Id &&
              (m.status === "failed" || m.status === "done"),
          ),
        "crashed turn settled on host2",
        15_000,
      );
      const entriesAfterCrash = host2.product.sessions.transcript(
        host2.product.sessions.require(sessionId),
      );
      expect(JSON.stringify(entriesAfterCrash.messages)).toContain(
        "partial-before-crash",
      );

      // Turn 3 on the SAME conversation MUST succeed on a fresh Blood session (NO already_exists)!
      const sent3 = await c2.call<ConversationResults["send"]>(
        "conversations",
        "send",
        { conversationId: chat.id, text: "after-crash-ok" },
      );
      const reply3Id = sent3.replies[0]?.id;
      await until(
        () =>
          (
            section<TimelineSection>(c2, `conversations.${chat.id}`, "timeline")
              ?.messages ?? []
          ).some((m: MessageView) => m.id === reply3Id && m.status === "done"),
        "post-crash turn 3 succeeded on fresh Blood session",
        15_000,
      );
      const reply3 = (
        section<TimelineSection>(c2, `conversations.${chat.id}`, "timeline")
          ?.messages ?? []
      ).find((m: MessageView) => m.id === reply3Id);
      expect(reply3?.text).toContain("ok:");
      expect(reply3?.text).toContain("after-crash-ok");
      expect(host2.product.sessions.get(sessionId)?.nativeId).not.toBe(
        oldNativeId,
      );
    },
    45_000,
  );
});
