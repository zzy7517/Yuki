/*
 * Wave 4 Track 6 (N6): Native Blood Machine Library (T09) + Isolated JS Plugin Host
 * & Extensions/Artifacts Wiring (T13) Verification Suite.
 *
 * Proves:
 * (a) Native Blood `yuki-server library-probe`: per-machine MCP/Skills isolation,
 *     failed-retract retry on path switch (PM 075), intermediate symlink block (PM 086),
 *     copy-marker & ownership-verified retract protection (PM 103), and strict table separation.
 * (b) Isolated on-demand JS Plugin Host (`BloodPluginHost`) crash (`SIGKILL`) while a REAL
 *     Blood ACP session is actively running -> only plugin calls fail; active ACP session
 *     completes cleanly unaffected! Also exercises native Blood `ext_serve` supervisor driving
 *     the real `blood-plugin-host.ts --worker` over framed stdio JSON-RPC.
 * (c) Plugin uninstall leaves 0 residual subscriptions and reinstall permanently rejects
 *     stale-generation tokens (PM 144 / PM 149).
 * (d) Artifact HTML entry validation rejects reserved names (`con.html`) without consuming
 *     a version, immutable v1 remains readable after v3, and companion manifests survive
 *     body updates (PM 153).
 *
 * Headless only; isolated temp dirs; NEVER touches live `~/.yuki`.
 */
import type {
  AgentResults,
  ConversationResults,
  MessageView,
  ProjectResults,
  TimelineSection,
} from "@yuki/client-contracts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHost } from "../src/host";
import { BloodPluginHost } from "../src/plugins/blood-plugin-host";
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
const pluginHostWorkerScript = join(
  repoRoot,
  "apps/host/src/plugins/blood-plugin-host.ts",
);
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const bloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

function forbidLegacy(): never {
  throw new Error("LEGACY TS FOLD / OPEN INVOKED DURING N6 BLOOD ACP RUN");
}

function makeTempDir(prefix: string): string {
  const base = tmpdir();
  return mkdtempSync(join(base, prefix));
}

function requirePresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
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

describe("Wave 4 Track 6 (N6): Native Blood Machine Library & Isolated JS Plugin Host", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
  }, 60_000);

  bloodTest(
    "(a) native Blood library-probe proves per-machine MCP/Skills isolation, PM 075 failed-retract retry, PM 086 symlink block, and PM 103 copy/retract safety",
    () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = makeTempDir("yuki-n6-lib-probe-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const out = execFileSync(
        bloodServerBin,
        ["library-probe", "--dir", dir],
        {
          encoding: "utf8",
        },
      ).trim();
      expect(out).toContain("ok library-probe");
      expect(out).toContain("tables_sep=true");
      expect(out).toContain("machine_iso=true");
      expect(out).toContain("mcp_cluster=true");
      expect(out).toContain("pm075=true");
      expect(out).toContain("tools=true");
      expect(out).toContain("skill_dedup=true");
      expect(out).toContain("exclude=true");
      expect(out).toContain("pm086=true");
      expect(out).toContain("pm103=true");
      expect(out).toContain("ext_serve=true");

      // Also verify native Blood `ext_serve` supervisor driving the real Node TS plugin host worker.
      const extOut = execFileSync(
        bloodServerBin,
        [
          "library-probe",
          "--ext-serve",
          "--dir",
          dir,
          "--cmd",
          process.execPath,
          "--arg",
          "--experimental-strip-types",
          "--arg",
          pluginHostWorkerScript,
          "--arg",
          "--worker",
        ],
        { encoding: "utf8" },
      ).trim();
      expect(extOut).toContain("ok ext-serve-probe");
      expect(extOut).toContain("lazy=true");
      expect(extOut).toContain("echo=true");
      expect(extOut).toContain("throw_iso=true");
      expect(extOut).toContain("sibling=true");
      expect(extOut).toContain("sigkill_iso=true");
      expect(extOut).toContain("respawn=true");
      expect(extOut).toContain("residual=0");
      expect(extOut).toContain("stale_rej=true");
    },
    30_000,
  );

  bloodTest(
    "(b) SIGKILLing the isolated JS plugin host mid-flight fails ONLY plugin calls while a concurrent real Blood ACP session completes cleanly unaffected",
    async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = makeTempDir("yuki-n6-sigkill-acp-");
      const dataDir = join(dir, "data");
      const projectDir = join(dir, "project");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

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
          fingerprint: "fp-n6-crash-iso",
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

      const client = await openPipeClient(host.port, host.token);
      cleanups.push(() => {
        client.close();
      });

      const { project } = await client.call<ProjectResults["add"]>(
        "projects",
        "add",
        { path: projectDir, name: "N6Isolation" },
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

      // Prepare isolated on-demand JS Plugin Host (must NOT spawn until activate/invoke).
      const pluginHost = new BloodPluginHost({ cwd: dir });
      cleanups.push(async () => {
        await pluginHost.stop();
      });
      pluginHost.register({
        pluginId: "plug.healthy",
        name: "Healthy Plugin",
        version: "1.0.0",
        behavior: "echo",
      });
      pluginHost.register({
        pluginId: "plug.throws",
        name: "Throwing Plugin",
        version: "1.0.0",
        behavior: "throw",
        errorMessage: "boom inside plugin",
      });
      pluginHost.register({
        pluginId: "plug.slow",
        name: "Slow Plugin",
        version: "1.0.0",
        behavior: "slow",
        delayMs: 3000,
      });
      expect(pluginHost.pid).toBeNull(); // Strictly on-demand!

      const tokHealthy = await pluginHost.activate("plug.healthy");
      const tokThrows = await pluginHost.activate("plug.throws");
      const tokSlow = await pluginHost.activate("plug.slow");
      const workerPid = requirePresent(pluginHost.pid, "plugin worker pid");

      // 1. Throwing inside a plugin faults ONLY that plugin; sibling stays healthy.
      const throwOutcome = await pluginHost.invoke(tokThrows, "run", "bad");
      expect(throwOutcome).toMatchObject({
        status: "faulted",
        pluginId: "plug.throws",
        crashed: false,
      });
      expect(pluginHost.faultCount("plug.throws")).toBe(1);
      expect(pluginHost.faultCount("plug.healthy")).toBe(0);
      const healthyOutcome = await pluginHost.invoke(tokHealthy, "ping", "ok");
      expect(healthyOutcome).toEqual({
        status: "ok",
        output: "ok:plug.healthy:ping:ok",
        generation: tokHealthy.generation,
      });

      // 2. Start a real Blood ACP session turn AND an in-flight plugin call concurrently.
      const sent = await client.call<ConversationResults["send"]>(
        "conversations",
        "send",
        {
          conversationId: conversation.id,
          text: "delayed-turn:350:300:80:acp-survived-plugin-sigkill",
        },
      );
      const replyId = requirePresent(sent.replies[0]?.id, "ACP reply id");

      const inFlightPluginCall = pluginHost.invoke(
        tokSlow,
        "longOp",
        "during-acp",
      );

      // Wait briefly so both the Blood ACP turn and the JS plugin worker call are in flight,
      // then SIGKILL the isolated JS plugin host child process!
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 60);
      });
      process.kill(workerPid, "SIGKILL");

      // Plugin call MUST cleanly resolve as `faulted` (`crashed: true`), NOT crash Host!
      const killedOutcome = await inFlightPluginCall;
      expect(killedOutcome).toMatchObject({
        status: "faulted",
        pluginId: "plug.slow",
        crashed: true,
      });
      expect(pluginHost.crashCount).toBeGreaterThanOrEqual(1);
      expect(pluginHost.pid).toBeNull();

      // Concurrent real Blood ACP session MUST finish cleanly and deliver its full reply!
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
          msg.text.includes("acp-survived-plugin-sigkill")
        );
      }, "real Blood ACP turn to finish cleanly after plugin host SIGKILL");

      const finalMsg = timelineOf().find((m) => m.id === replyId);
      expect(finalMsg?.status).toBe("done");
      expect(finalMsg?.text).toContain("acp-survived-plugin-sigkill");

      // Subsequent plugin call lazily respawns a fresh worker with a new PID and succeeds.
      const recovered = await pluginHost.invoke(
        tokHealthy,
        "ping",
        "after-crash",
      );
      expect(recovered).toEqual({
        status: "ok",
        output: "ok:plug.healthy:ping:after-crash",
        generation: tokHealthy.generation,
      });
      expect(pluginHost.pid).not.toBeNull();
      expect(pluginHost.pid).not.toBe(workerPid);
    },
    45_000,
  );

  it("(c) plugin uninstall leaves 0 residual subscriptions and reinstall permanently rejects stale-generation tokens (PM 144 / PM 149)", async () => {
    const dir = makeTempDir("yuki-n6-gen-");
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const pluginHost = new BloodPluginHost({ cwd: dir });
    cleanups.push(async () => {
      await pluginHost.stop();
    });

    pluginHost.register({
      pluginId: "plug.alpha",
      name: "Alpha",
      version: "1.0.0",
      behavior: "echo",
    });
    pluginHost.register({
      pluginId: "plug.sibling",
      name: "Sibling",
      version: "1.0.0",
      behavior: "echo",
    });

    const tokG1 = await pluginHost.activate("plug.alpha");
    const tokSib = await pluginHost.activate("plug.sibling");
    await pluginHost.subscribe(tokG1, {
      subId: "sub-1",
      kind: "wire:op",
      target: "alpha.one",
    });
    await pluginHost.subscribe(tokG1, {
      subId: "sub-2",
      kind: "domain:event",
      target: "session.end",
    });
    await pluginHost.subscribe(tokSib, {
      subId: "sub-sib",
      kind: "wire:op",
      target: "sib.one",
    });
    expect(pluginHost.subscriptionCount("plug.alpha")).toBe(2);
    expect(pluginHost.subscriptionCount("plug.sibling")).toBe(1);

    // Uninstall plug.alpha -> 0 residual subscriptions, sibling unaffected.
    const removed = await pluginHost.uninstall("plug.alpha");
    expect(removed).toBe(2);
    expect(pluginHost.subscriptionCount("plug.alpha")).toBe(0);
    expect(pluginHost.subscriptionCount("plug.sibling")).toBe(1);
    expect(pluginHost.verifyToken(tokG1)).toBe(false);
    expect(await pluginHost.invoke(tokG1, "ping", "stale-1")).toMatchObject({
      status: "rejected_stale",
    });

    // Reinstall same pluginId -> monotonic generation strictly increases (PM 144/149);
    // old tokG1 MUST stay permanently rejected while new tokG2 succeeds!
    pluginHost.register({
      pluginId: "plug.alpha",
      name: "Alpha Reinstalled",
      version: "2.0.0",
      behavior: "echo",
    });
    const tokG2 = await pluginHost.activate("plug.alpha");
    expect(tokG2.generation).toBeGreaterThan(tokG1.generation);
    expect(pluginHost.verifyToken(tokG1)).toBe(false);
    expect(pluginHost.verifyToken(tokG2)).toBe(true);

    await expect(
      pluginHost.subscribe(tokG1, {
        subId: "sub-stale",
        kind: "wire:op",
        target: "alpha.stale",
      }),
    ).rejects.toThrow(/stale activation token/u);

    expect(await pluginHost.invoke(tokG1, "ping", "resurrect?")).toMatchObject({
      status: "rejected_stale",
    });
    expect(await pluginHost.invoke(tokG2, "ping", "fresh")).toEqual({
      status: "ok",
      output: "ok:plug.alpha:ping:fresh",
      generation: tokG2.generation,
    });
  });

  it("publishes tokens after activation and revokes them permanently at shutdown", async () => {
    const dir = makeTempDir("yuki-n6-stop-");
    const host = new BloodPluginHost({ cwd: dir });
    cleanups.push(async () => {
      await host.stop();
      rmSync(dir, { recursive: true, force: true });
    });
    const pluginId = "plug.stop";
    host.register({ pluginId, name: "Stop", version: "1", behavior: "echo" });
    const activating = host.activate(pluginId);
    const beforeAck = host.verifyToken({ pluginId, generation: 1 });
    const token = await activating;
    expect(beforeAck).toBe(false);
    const replacing = host.activate(pluginId);
    const disabled = host.disable(pluginId);
    await expect(replacing).rejects.toThrow(/revoked/u);
    await disabled;
    expect(host.verifyToken(token)).toBe(false);
    const fresh = await host.activate(pluginId);
    await host.subscribe(fresh, { subId: "s", kind: "wire:op", target: "run" });
    await host.stop();
    expect(host.subscriptionCount(pluginId)).toBe(0);
    expect(await host.invoke(fresh, "ping", "")).toMatchObject({
      status: "rejected_stale",
    });
    expect(host.pid).toBeNull();
  });

  it("never publishes a failed activation", async () => {
    const dir = makeTempDir("yuki-n6-failed-");
    const host = new BloodPluginHost({
      cwd: dir,
      nodePath: join(dir, "missing"),
    });
    cleanups.push(async () => {
      await host.stop();
      rmSync(dir, { recursive: true, force: true });
    });
    const pluginId = "plug.failed";
    host.register({ pluginId, name: "Fail", version: "1", behavior: "echo" });
    await expect(host.activate(pluginId)).rejects.toThrow();
    expect(host.verifyToken({ pluginId, generation: 1 })).toBe(false);
  });

  it("(c-hardening) subscribe rollback on worker SIGKILL leaves 0 residual subscriptions and back-to-back large valid frames avoid false SIGKILL", async () => {
    const dir = makeTempDir("yuki-n6-p1-regressions-");
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const pluginHost = new BloodPluginHost({ cwd: dir });
    cleanups.push(async () => {
      await pluginHost.stop();
    });

    pluginHost.register({
      pluginId: "plug.large",
      name: "Large Frame Plugin",
      version: "1.0.0",
      behavior: "echo",
    });
    const tok = await pluginHost.activate("plug.large");
    const pidBefore = requirePresent(pluginHost.pid, "large frame worker pid");

    // P1 #2 regression: two valid frames (~600 KiB each, combined > 1 MiB cap) arriving back-to-back
    // MUST succeed without falsely SIGKILLing the healthy worker!
    const chunkA = "a".repeat(600_000);
    const chunkB = "b".repeat(600_000);
    const [resA, resB] = await Promise.all([
      pluginHost.invoke(tok, "big", chunkA),
      pluginHost.invoke(tok, "big", chunkB),
    ]);
    expect(resA).toMatchObject({ status: "ok", generation: tok.generation });
    expect(resB).toMatchObject({ status: "ok", generation: tok.generation });
    expect(pluginHost.crashCount).toBe(0);
    expect(pluginHost.pid).toBe(pidBefore);

    // P1 #3 regression: SIGKILLing the worker before/during subscribe() MUST reject AND leave 0 residual subscriptions!
    process.kill(pidBefore, "SIGKILL");
    await expect(
      pluginHost.subscribe(tok, {
        subId: "sub-during-sigkill",
        kind: "wire:op",
        target: "large.op",
      }),
    ).rejects.toThrow(/exited|not running|write failed/iu);
    expect(pluginHost.subscriptionCount("plug.large")).toBe(0);
  });

  bloodTest(
    "(c-native) native Blood surface-probe confirms SQLite generation ledger & table separation (PM 144/149/153)",
    () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const out = execFileSync(bloodServerBin, ["surface-probe"], {
        encoding: "utf8",
      }).trim();
      expect(out).toContain("ok surface-probe");
      expect(out).toContain(
        "t13=residual:0,fault_iso:true,v1_after_v3:true,tables_sep:true",
      );
    },
    30_000,
  );

  it("(d) artifact HTML entry check rejects reserved names without consuming version, preserves immutable v1 after v3, and keeps companion manifests (PM 153)", async () => {
    const root = makeTempDir("yuki-n6-artifacts-");
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    cleanups.push(() => {
      rmSync(root, { force: true, recursive: true });
    });

    const host = await startHost({ dataDir, port: 0, timer: false });
    cleanups.push(async () => {
      await host.stop().catch(() => undefined);
    });
    const artifacts = host.product.artifacts;
    const actor = { kind: "user", agentId: null } as const;

    // 1. Publish v1 HTML entry.
    const created = await artifacts.write({
      kind: "html",
      title: "N6 Page",
      filename: "index.html",
      bytes: Buffer.from("<main>v1-body</main>"),
      actor,
    });
    const artifactId = created.artifact.id;
    expect(created.version.version).toBe(1);

    // 2. Reserved Windows device HTML entry `con.html` MUST fail Blood path check without advancing version!
    await expect(
      artifacts.write({
        artifactId,
        expectedVersion: 1,
        filename: "con.html",
        bytes: Buffer.from("<main>bad</main>"),
        actor,
      }),
    ).rejects.toThrow(/safe relative artifact path/u);
    expect(artifacts.get(artifactId)?.currentVersion).toBe(1);

    // 3. Add companion `Café.js` -> publishes immutable v2; v1 MUST still have NO companion.
    const v2 = await artifacts.write({
      artifactId,
      expectedVersion: 1,
      files: [{ path: "Café.js", content: "export const n6 = 1;" }],
      actor,
    });
    expect(v2.version.version).toBe(2);
    expect(artifacts.get(artifactId)?.currentVersion).toBe(2);

    // 4. Case-colliding entry `CAFÉ.js` MUST be rejected without advancing version.
    await expect(
      artifacts.write({
        artifactId,
        expectedVersion: 2,
        filename: "CAFÉ.js",
        bytes: Buffer.from("<main>collision</main>"),
        actor,
      }),
    ).rejects.toThrow(/conflict|case|duplicate/iu);
    expect(artifacts.get(artifactId)?.currentVersion).toBe(2);

    // 5. Update body -> publishes v3; v1 MUST stay readable with original body and 0 companions,
    //    while v3 preserves `Café.js` alongside the new body (PM 153)!
    const v3 = await artifacts.write({
      artifactId,
      expectedVersion: 2,
      bytes: Buffer.from("<main>v3-body</main>"),
      actor,
    });
    expect(v3.version.version).toBe(3);
    expect(artifacts.get(artifactId)?.currentVersion).toBe(3);

    const readV1 = await artifacts.readText(artifactId, 1);
    const readV2 = await artifacts.readText(artifactId, 2);
    const readV3 = await artifacts.readText(artifactId, 3);
    expect(readV1.text).toBe("<main>v1-body</main>");
    expect(readV2.text).toBe("<main>v1-body</main>");
    expect(readV3.text).toBe("<main>v3-body</main>");

    await expect(
      artifacts.readPart(artifactId, 1, "Café.js"),
    ).rejects.toThrow();
    const readV2Comp = await artifacts.readPart(artifactId, 2, "Café.js");
    const readV3Comp = await artifacts.readPart(artifactId, 3, "Café.js");
    expect(readV2Comp.bytes.toString("utf8")).toBe("export const n6 = 1;");
    expect(readV3Comp.bytes.toString("utf8")).toBe("export const n6 = 1;");
  });
});
