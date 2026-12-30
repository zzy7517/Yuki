/*
 * Wave 5 Track 5 (N6 Production Wiring): End-to-End Proofs for Real Host Plugin
 * Manager (`host.product.plugins` + `attachBloodPluginHost`) wired to out-of-process
 * on-demand `BloodPluginHost` (T13) alongside Blood ACP sessions and adversarial
 * single-writer / EPIPE respawn regressions.
 */
import type {
  AgentResults,
  ConversationResults,
  MessageView,
  ProjectResults,
  TimelineSection,
} from "@yuki/client-contracts";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHost } from "../src/host";
import {
  BROWSER_MCP_SERVER,
  BROWSER_MCP_TOOL_NAMES,
  BloodLibraryClient,
  BloodLibrarySingleWriterError,
  assertTsLibraryWriteAllowed,
  createHostBloodLibrary,
  isBloodLibraryDbClaimed,
} from "../src/mcp";
import { attachBloodPluginHost } from "../src/plugins";
import { Fold } from "../src/sessions/fold";
import { connect, section, until } from "./client";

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
const bloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(process.env.TMPDIR ?? "/tmp", prefix));
}

function requirePresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function isProcessAliveOrZombie(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EPERM"
    ) {
      return true;
    }
  }
  if (process.platform === "linux") {
    return existsSync(`/proc/${String(pid)}/stat`);
  }
  const res = spawnSync("ps", ["-o", "state=", "-p", String(pid)], {
    encoding: "utf8",
  });
  return res.status === 0 && res.stdout.trim().length > 0;
}

function forbidLegacy(): never {
  throw new Error("LEGACY TS PATH INVOKED DURING N6 PROD WIRE TEST");
}

async function openPipeClient(
  port: number,
  token: string | undefined,
): Promise<ReturnType<typeof connect>> {
  const client = connect(
    `ws://127.0.0.1:${String(port)}/ws`,
    token === undefined ? {} : { authorization: `Bearer ${token}` },
  );
  await client.greeted;
  return client;
}

async function followTarget(
  client: ReturnType<typeof connect>,
  target: string,
): Promise<void> {
  client.wire.subscribe(target);
  await until(
    () => (client.state().targets[target]?.version ?? 0) > 0,
    `${target} to be followed`,
  );
}

describe("Wave 5 Track 5 (N6 Prod Wire): Isolated Plugin Host & Regressions", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
  }, 60_000);

  bloodTest(
    "Production HostPluginManager wired via attachBloodPluginHost proves lazy spawn, disable/reinstall monotonic gen with 0 residual subs, SIGKILL isolation alongside live Blood ACP session, 0 zombies after stop(), and browser MCP intact",
    async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = makeTempDir("yuki-w5-n6-plugins-");
      const dataDir = join(dir, "data");
      const projectDir = join(dir, "project");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      // Verify browser MCP surface remains deferred & intact.
      expect(BROWSER_MCP_SERVER).toBe("yuki-browser");
      expect(BROWSER_MCP_TOOL_NAMES).toContain("browser_open");

      // Hard-disable legacy TS Fold so ACP session MUST run through Blood.
      vi.spyOn(Fold.prototype, "see").mockImplementation(forbidLegacy);
      vi.spyOn(Fold.prototype, "user").mockImplementation(forbidLegacy);
      vi.spyOn(Fold.prototype, "end").mockImplementation(forbidLegacy);

      const host = await startHost({
        dataDir,
        port: 0,
        timer: false,
        localDaemon: {
          backend: "blood",
          bloodServerBin,
          acpCommand: process.execPath,
          acpArgs: [mockAcpAgentPath, "--unique-session"],
          root: join(dir, "brokers"),
          fingerprint: "fp-w5-n6-plugin-prod",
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

      // Attach BloodPluginHost directly to the REAL production HostPluginManager!
      const manager = host.product.plugins;
      const bridge = attachBloodPluginHost(manager, { cwd: dir });
      cleanups.push(async () => {
        await bridge.stop();
      });

      // 1. Register isolated plugins -> strictly LAZY (0 child process spawned before enable!).
      const echoPlug = bridge.register({
        pluginId: "ext.echo",
        name: "Isolated Echo",
        version: "1.0.0",
        behavior: "echo",
        subscriptions: [
          { subId: "sub-echo-1", kind: "wire:op", target: "echo.run" },
          { subId: "sub-echo-2", kind: "domain:event", target: "task:updated" },
        ],
        actions: [
          {
            id: "ext.echo:ping",
            label: "Echo Ping",
            slots: ["tasks.toolbar"],
            slash: "echoping",
            actionName: "ping",
          },
        ],
      });
      const slowPlug = bridge.register({
        pluginId: "ext.slow",
        name: "Isolated Slow",
        version: "1.0.0",
        behavior: "slow",
        delayMs: 3000,
      });
      expect(bridge.pid).toBeNull();
      expect(manager.has("ext.echo")).toBe(true);
      expect(manager.isEnabled("ext.echo")).toBe(false);

      // 2. Enable via HostPluginManager -> lazily spawns worker and executes out-of-process action.
      await manager.enable("ext.echo");
      await manager.enable("ext.slow");
      const pid1 = requirePresent(bridge.pid, "isolated plugin worker pid");
      const tokGen1 = requirePresent(echoPlug.currentToken, "ext.echo gen1");
      expect(tokGen1.generation).toBe(1);
      expect(bridge.host.subscriptionCount("ext.echo")).toBe(2);

      const actionRes = await manager.runSlash("/echoping hello-prod");
      expect(actionRes).toMatchObject({
        ok: true,
        pluginId: "ext.echo",
        actionId: "ext.echo:ping",
        summary: "ok:ext.echo:ping:hello-prod",
      });

      // 3. Disable + reinstall -> 0 residual subscriptions & strictly monotonic generation!
      await manager.disable("ext.echo");
      expect(bridge.host.subscriptionCount("ext.echo")).toBe(0);
      expect(echoPlug.currentToken).toBeNull();
      expect(
        await echoPlug.invokeWithToken(tokGen1, "ping", "after-disable"),
      ).toMatchObject({ status: "rejected_stale" });

      await bridge.reinstall({
        pluginId: "ext.echo",
        name: "Isolated Echo v2",
        version: "2.0.0",
        behavior: "echo",
        subscriptions: [
          { subId: "sub-echo-v2", kind: "wire:op", target: "echo.v2" },
        ],
        actions: [
          {
            id: "ext.echo:ping",
            label: "Echo Ping v2",
            slots: ["tasks.toolbar"],
            slash: "echoping",
            actionName: "ping",
          },
        ],
      });
      expect(bridge.host.subscriptionCount("ext.echo")).toBe(0);

      await manager.enable("ext.echo");
      const tokGen2 = requirePresent(echoPlug.currentToken, "ext.echo gen2");
      expect(tokGen2.generation).toBeGreaterThan(tokGen1.generation);
      expect(bridge.host.subscriptionCount("ext.echo")).toBe(1);

      // Old gen1 token MUST stay permanently rejected after reinstall (PM 144 / PM 149)!
      expect(
        await echoPlug.invokeWithToken(tokGen1, "ping", "resurrect"),
      ).toMatchObject({ status: "rejected_stale" });
      expect(await echoPlug.invoke("ping", "v2-live")).toEqual({
        status: "ok",
        output: "ok:ext.echo:ping:v2-live",
        generation: tokGen2.generation,
      });

      // 4. SIGKILL isolated worker mid-flight while a real Blood ACP session turn is running!
      const client = await openPipeClient(host.port, host.token);
      cleanups.push(() => {
        client.close();
      });
      const { project } = await client.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: projectDir, name: "W5N6PluginIso" },
      );
      const { agent } = await client.call<AgentResults["create"]>(
        "agents",
        "create",
        { name: "BloodAcpAgent", runtime: "acp" },
      );
      const { conversation } = await client.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          projectId: project.id,
          name: "ConcurrentChat",
          agentIds: [agent.id],
        },
      );
      await followTarget(client, `conversations.${conversation.id}`);

      const sent = await client.call<ConversationResults["send"]>(
        "conversations",
        "send",
        {
          conversationId: conversation.id,
          text: "delayed-turn:350:300:80:w5-acp-survived-plugin-sigkill",
        },
      );
      const replyId = requirePresent(sent.replies[0]?.id, "ACP reply id");

      const inFlightSlow = slowPlug.invoke("longOp", "during-acp");
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 60);
      });
      const pidBeforeKill = requirePresent(bridge.pid, "pid before SIGKILL");
      expect(pidBeforeKill).toBe(pid1);
      process.kill(pidBeforeKill, "SIGKILL");

      const slowOutcome = await inFlightSlow;
      expect(slowOutcome).toMatchObject({
        status: "faulted",
        pluginId: "ext.slow",
        crashed: true,
      });
      expect(bridge.pid).toBeNull();

      // Real Blood ACP turn completes cleanly unaffected!
      const timelineOf = (): MessageView[] =>
        section<TimelineSection>(
          client,
          `conversations.${conversation.id}`,
          "timeline",
        )?.messages ?? [];
      await until(() => {
        const msg = timelineOf().find((m) => m.id === replyId);
        return (
          msg !== undefined &&
          msg.status === "done" &&
          msg.text.includes("w5-acp-survived-plugin-sigkill")
        );
      }, "real Blood ACP turn to complete after plugin worker SIGKILL");

      // Next plugin action lazily respawns a clean worker with a new PID and succeeds!
      const recovered = await manager.runSlash("/echoping after-sigkill");
      expect(recovered).toMatchObject({
        ok: true,
        summary: "ok:ext.echo:ping:after-sigkill",
      });
      const pidRespawned = requirePresent(bridge.pid, "respawned worker pid");
      expect(pidRespawned).not.toBe(pidBeforeKill);

      // 5. `manager.stop()` disables all plugins & reaps worker -> 0 zombie processes!
      await manager.stop();
      expect(bridge.pid).toBeNull();
      expect(isProcessAliveOrZombie(pidRespawned)).toBe(false);
    },
    45_000,
  );

  bloodTest(
    "Adversarial P0/P1 regressions: symlinked dataDir single-writer, real Store full-surface + pre-start guard, failed enable rollback, EPIPE-before-exit immediate respawn, and non-object params rejection",
    async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = makeTempDir("yuki-w5-n6-regress-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      // P0 #1: symlinked dataDir when `library/` does not exist yet MUST still enforce single-writer!
      const realDataDir = join(dir, "real-data");
      const linkDataDir = join(dir, "link-data");
      mkdirSync(realDataDir, { recursive: true });
      symlinkSync(realDataDir, linkDataDir, "dir");

      const hostDataDir = join(dir, "host-data");
      mkdirSync(hostDataDir, { recursive: true });
      const host = await startHost({
        dataDir: hostDataDir,
        port: 0,
        timer: false,
      });
      cleanups.push(async () => {
        await host.stop().catch(() => undefined);
      });

      // P0 #2: Guard a REAL `@yuki/host-core/store` Store (with `db: DatabaseSync`) BEFORE `start()`!
      const realStore = host.store;
      const symlinkLib = createHostBloodLibrary({
        dataDir: linkDataDir,
        backend: "blood",
        binPath: bloodServerBin,
        legacyStore: realStore,
      });
      cleanups.push(async () => {
        await symlinkLib.stop();
      });

      // Pre-start window MUST already block ALL Store & DatabaseSync execution paths!
      expect(() => {
        realStore.run("SELECT 1");
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        realStore.value("SELECT 1");
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        realStore.get("SELECT 1");
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        realStore.all("SELECT 1");
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        realStore.db.exec("SELECT 1");
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        realStore.db.prepare("SELECT 1");
      }).toThrow(BloodLibrarySingleWriterError);

      await symlinkLib.start();
      const linkedDbPath = requirePresent(symlinkLib.dbPath, "linked dbPath");
      const realDbPath = join(realDataDir, "library", "blood-library.sqlite");
      expect(isBloodLibraryDbClaimed(linkedDbPath)).toBe(true);
      expect(isBloodLibraryDbClaimed(realDbPath)).toBe(true);
      expect(() => {
        assertTsLibraryWriteAllowed(linkedDbPath);
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        assertTsLibraryWriteAllowed(realDbPath);
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        realStore.value("SELECT 1");
      }).toThrow(BloodLibrarySingleWriterError);
      expect(() => {
        realStore.db.exec("SELECT 1");
      }).toThrow(BloodLibrarySingleWriterError);

      // Rival BloodLibraryClient via real path MUST fail closed!
      const rivalOnReal = new BloodLibraryClient({
        kind: "blood",
        binPath: bloodServerBin,
        dbPath: realDbPath,
        timeoutMs: 5000,
        maxUnexpectedRespawns: 1,
        busyTimeoutMs: 5000,
      });
      await expect(rivalOnReal.start()).rejects.toThrow(
        BloodLibrarySingleWriterError,
      );

      // P1 #4 (BloodLibraryClient): SIGKILL mid-write -> EPIPE before exit -> immediate follow-up RPC
      // (NO sleep!) MUST cleanly respawn and MUST NOT be rejected by the old child's late `exit` event!
      const libPid1 = requirePresent(symlinkLib.client.pid, "lib pid 1");
      process.kill(libPid1, "SIGKILL");
      // Write a large payload right after SIGKILL to reliably provoke EPIPE before `exit` fires.
      const epipePad = "z".repeat(256_000);
      await symlinkLib.client
        .skillsUpsert({
          machineId: "machine-epipe",
          skillId: "epipe-probe",
          description: epipePad,
          sourcePath: realDataDir,
        })
        .catch(() => null);
      // Immediately call status() with ZERO sleep -> old child's late exit MUST NOT reject new child's RPC!
      const recoveredLibStatus = await symlinkLib.client.status();
      expect(recoveredLibStatus.ok).toBe(true);
      expect(symlinkLib.client.pid).not.toBeNull();
      expect(symlinkLib.client.pid).not.toBe(libPid1);
      expect(symlinkLib.client.respawnCount).toBeGreaterThanOrEqual(1);

      await symlinkLib.stop();
      expect(isBloodLibraryDbClaimed(realDbPath)).toBe(false);

      // P1 #3: Failed HostPluginManager.enable() MUST roll back BloodPluginHost enabled state,
      // residual subscriptions, AND reap the spawned worker (0 zombies)!
      const manager = host.product.plugins;
      const bridge = attachBloodPluginHost(manager, { cwd: dir });
      cleanups.push(async () => {
        await bridge.stop();
      });

      bridge.register({
        pluginId: "ext.badsub",
        name: "Bad Sub Plugin",
        version: "1.0.0",
        behavior: "echo",
        subscriptions: [
          { subId: "sub-ok", kind: "wire:op", target: "ok.op" },
          { subId: "sub-bad", kind: "", target: "bad.op" },
        ],
      });
      await expect(manager.enable("ext.badsub")).rejects.toThrow(
        /subId and kind must be non-empty/u,
      );
      expect(manager.isEnabled("ext.badsub")).toBe(false);
      expect(bridge.host.isEnabled("ext.badsub")).toBe(false);
      expect(bridge.host.subscriptionCount("ext.badsub")).toBe(0);
      expect(bridge.pid).toBeNull();

      // P1 #4 (BloodPluginHost): SIGKILL mid-write -> EPIPE before exit -> immediate follow-up invoke()
      // (NO sleep!) MUST cleanly respawn and succeed!
      const epipePlug = bridge.register({
        pluginId: "ext.epipe",
        name: "EPIPE Respawn Plugin",
        version: "1.0.0",
        behavior: "echo",
      });
      await manager.enable("ext.epipe");
      const wpid1 = requirePresent(bridge.pid, "epipe worker pid 1");
      process.kill(wpid1, "SIGKILL");
      const firstAfterKill = await epipePlug.invoke("ping", "during-epipe");
      expect(firstAfterKill).toMatchObject({
        status: "faulted",
        crashed: true,
      });
      // ZERO sleep: immediate follow-up invoke MUST spawn a fresh worker and succeed!
      const immediateRecovery = await epipePlug.invoke("ping", "after-epipe");
      expect(immediateRecovery).toMatchObject({
        status: "ok",
        output: "ok:ext.epipe:ping:after-epipe",
      });
      expect(bridge.pid).not.toBeNull();
      expect(bridge.pid).not.toBe(wpid1);

      // P1 #5: non-object `params` on `mcp.scan` / `skills.scan` MUST return -32602!
      const rawChild = spawn(
        bloodServerBin,
        ["library-serve", "--db", join(dir, "params-check.sqlite")],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      const rawLines: string[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("timed out waiting for non-object params replies"));
        }, 5000);
        let buf = "";
        rawChild.stdout.setEncoding("utf8");
        rawChild.stdout.on("data", (chunk: string) => {
          buf += chunk;
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            rawLines.push(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
          }
          if (rawLines.length >= 3) {
            clearTimeout(timer);
            resolve();
          }
        });
        rawChild.stdin.write(
          [
            '{"jsonrpc":"2.0","id":91,"method":"mcp.scan","params":123}',
            '{"jsonrpc":"2.0","id":92,"method":"skills.scan","params":"not-obj"}',
            '{"jsonrpc":"2.0","id":93,"method":"shutdown","params":{}}',
            "",
          ].join("\n"),
        );
      });
      expect(rawLines[0]).toContain("-32602");
      expect(rawLines[0]).toContain("params must be a JSON object");
      expect(rawLines[1]).toContain("-32602");
      expect(rawLines[1]).toContain("params must be a JSON object");
      expect(rawLines[2]).toContain('"ok":true');
    },
    30_000,
  );
});
