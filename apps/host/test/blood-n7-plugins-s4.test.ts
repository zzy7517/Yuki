/*
 * Wave 12 Track 12-5 (S4): Real Production Plugin Call Chain Verification Suite.
 *
 * Proves end-to-end against the real isolated `blood-plugin-host.ts --worker` AND compiled
 * Blood `yuki-server`:
 * (a) Fail-closed `-32004 plugin_module_invalid`: missing, empty, unreadable, or invalid
 *     `modulePath` under `behavior: "module"` (or omitted behavior) ALWAYS fails closed with
 *     JSON-RPC error `-32004` (`code: "plugin_module_invalid"`) and NEVER falls back to the
 *     deleted fake `"ok:${pluginId}:${action}:${payload}"` echo string!
 * (b) Real built-in `HostPlugin` modules (`yuki.generative-ui`, `yuki.code-review`,
 *     `yuki.market-watch`) load in the isolated worker, activate with real `{ wireOps, actions,
 *     tools, events }`, invoke dynamic `wireOps`, `invokeAction`, and `runSlash`, execute
 *     capability-gated reverse JSON-RPC callbacks (`host.workspace.read`,
 *     `host.reviewSession.runReadOnly`, `host.peer.sendEvent`), enforce capability denial
 *     (`-32003 capability_denied`), and survive `SIGKILL` with 0-residual teardown, clean
 *     respawn, and 0-zombie idle shutdown!
 * (c) Native Blood `yuki-server library-probe --ext-serve` drives the updated
 *     `blood-plugin-host.ts --worker` cleanly over stdio NDJSON JSON-RPC.
 *
 * Headless only; isolated temp dirs; NEVER touches live `~/.yuki`.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import {
  BloodPluginHost,
  buildWorkerSpawnEnv,
  PLUGIN_CAPABILITY_DENIED_CODE,
  PLUGIN_MODULE_INVALID_CODE,
  type BloodPluginHostCallResult,
} from "../src/plugins/blood-plugin-host";
import {
  CODE_REVIEW_ACTION_ID,
  CODE_REVIEW_MANIFEST,
  CODE_REVIEW_PLUGIN_ID,
} from "../src/plugins/code-review/manifest";
import {
  GENERATIVE_UI_MANIFEST,
  GENERATIVE_UI_PLUGIN_ID,
} from "../src/plugins/generative-ui/manifest";
import { marketWatchPlugin } from "../src/plugins/market-watch";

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
const pluginHostWorkerScript = join(
  repoRoot,
  "apps/host/src/plugins/blood-plugin-host.ts",
);
const generativeUiModulePath = join(
  repoRoot,
  "apps/host/src/plugins/generative-ui/index.ts",
);
const codeReviewModulePath = join(
  repoRoot,
  "apps/host/src/plugins/code-review/index.ts",
);
const marketWatchModulePath = join(
  repoRoot,
  "apps/host/src/plugins/market-watch/index.ts",
);

const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const bloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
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
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    return existsSync(`/proc/${String(pid)}/stat`);
  }
  try {
    const out = execFileSync("ps", ["-o", "state=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strField(
  obj: Record<string, unknown>,
  key: string,
  fallback = "",
): string {
  const value = obj[key];
  return typeof value === "string" ? value : fallback;
}

function recField(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const value = obj[key];
  return isRecord(value) ? value : {};
}

interface RawWorkerClient {
  readonly pid: number;
  call(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

function spawnRawWorker(cwd: string): RawWorkerClient {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", pluginHostWorkerScript, "--worker"],
    { cwd, stdio: ["pipe", "pipe", "pipe"] },
  );
  const pid = requirePresent(child.pid, "raw worker pid");
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let nextId = 1;
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed === "") {
      return;
    }
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) && typeof parsed.id === "number") {
      const resolve = pending.get(parsed.id);
      if (resolve) {
        pending.delete(parsed.id);
        resolve(parsed);
      }
    }
  });
  return {
    pid,
    async call(method, params) {
      const id = nextId++;
      const msg = await new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`raw worker rpc timeout: ${method}`));
          }, 10_000);
          pending.set(id, (reply) => {
            clearTimeout(timer);
            resolve(reply);
          });
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
            "utf8",
          );
        },
      );
      return msg;
    },
    async close() {
      try {
        await this.call("host.shutdown", {});
      } catch {
        // ignore
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        child.once("exit", () => {
          resolve();
        });
      });
    },
  };
}

describe("Wave 12 Track 12-5 (S4): Real Production Plugin Call Chain", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).toReversed()) {
      await fn();
    }
  }, 60_000);

  it("(a) fails closed with -32004 plugin_module_invalid when modulePath is missing, unreadable, or invalid (ZERO fake ok:... fallback)", async () => {
    const dir = makeTempDir("yuki-s4-failclosed-");
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const invalidExportFile = join(dir, "no-exports.mjs");
    writeFileSync(invalidExportFile, "export const answer = 42;\n");

    const worker = spawnRawWorker(dir);
    cleanups.push(async () => {
      await worker.close();
    });

    // 1. Explicit `behavior: "module"` with missing `modulePath` -> -32004!
    await worker.call("plugin.register", {
      pluginId: "bad.missing",
      name: "Missing Module Path",
      version: "1.0.0",
      behavior: "module",
    });
    const actMissing = await worker.call("plugin.activate", {
      pluginId: "bad.missing",
      generation: 1,
    });
    expect(actMissing.error).toMatchObject({
      code: PLUGIN_MODULE_INVALID_CODE,
      data: { code: "plugin_module_invalid", pluginId: "bad.missing" },
    });
    expect(JSON.stringify(actMissing)).not.toContain("ok:bad.missing");

    // 2. Omitted `behavior` with missing `modulePath` -> defaults to "module", NEVER "echo"!
    await worker.call("plugin.register", {
      pluginId: "bad.omitted",
      name: "Omitted Behavior",
      version: "1.0.0",
    });
    const actOmitted = await worker.call("plugin.activate", {
      pluginId: "bad.omitted",
      generation: 1,
    });
    expect(actOmitted.error).toMatchObject({
      code: PLUGIN_MODULE_INVALID_CODE,
      data: { code: "plugin_module_invalid", pluginId: "bad.omitted" },
    });

    // 3. Nonexistent `modulePath` -> -32004!
    await worker.call("plugin.register", {
      pluginId: "bad.nonexistent",
      name: "Nonexistent",
      version: "1.0.0",
      behavior: "module",
      modulePath: join(dir, "does-not-exist.mjs"),
    });
    const actMissingFile = await worker.call("plugin.activate", {
      pluginId: "bad.nonexistent",
      generation: 1,
    });
    expect(actMissingFile.error).toMatchObject({
      code: PLUGIN_MODULE_INVALID_CODE,
      data: { code: "plugin_module_invalid", pluginId: "bad.nonexistent" },
    });

    // 4. Readable JS file that exports neither HostPlugin nor invoke() -> -32004!
    await worker.call("plugin.register", {
      pluginId: "bad.noexports",
      name: "No Exports",
      version: "1.0.0",
      behavior: "module",
      modulePath: invalidExportFile,
    });
    const actNoExports = await worker.call("plugin.activate", {
      pluginId: "bad.noexports",
      generation: 1,
    });
    expect(actNoExports.error).toMatchObject({
      code: PLUGIN_MODULE_INVALID_CODE,
      data: { code: "plugin_module_invalid", pluginId: "bad.noexports" },
    });

    // 5. BloodPluginHost supervisor also rejects missing modulePath fail-closed.
    const host = new BloodPluginHost({ cwd: dir });
    cleanups.push(async () => {
      await host.stop();
    });
    host.register({
      pluginId: "bad.sup",
      name: "Bad Supervisor Module",
      version: "1.0.0",
      behavior: "module",
    });
    await expect(host.activate("bad.sup")).rejects.toThrow(
      /plugin_module_invalid/u,
    );
    expect(host.isEnabled("bad.sup")).toBe(false);

    // 6. PM 144/149: Worker MUST reject stale generation replay `requestedGen <= floor` after disable/uninstall!
    const okMod = join(dir, "gen-replay.mjs");
    writeFileSync(
      okMod,
      'export function invoke(a, p) { return a + ":" + p; }\n',
    );
    await worker.call("plugin.register", {
      pluginId: "gen.replay",
      name: "Gen Replay",
      version: "1.0.0",
      behavior: "module",
      modulePath: okMod,
    });
    const gen1 = await worker.call("plugin.activate", {
      pluginId: "gen.replay",
      generation: 1,
    });
    expect(gen1.result).toMatchObject({ ok: true, generation: 1 });
    await worker.call("plugin.disable", { pluginId: "gen.replay" });
    const replaySameGen = await worker.call("plugin.activate", {
      pluginId: "gen.replay",
      generation: 1,
    });
    expect(replaySameGen.error).toMatchObject({
      code: -32_001,
      data: { code: "stale_generation", pluginId: "gen.replay", generation: 1 },
    });
    const gen2 = await worker.call("plugin.activate", {
      pluginId: "gen.replay",
      generation: 2,
    });
    expect(gen2.result).toMatchObject({ ok: true, generation: 2 });
  }, 30_000);

  it("(b) loads real yuki.generative-ui, yuki.code-review, and yuki.market-watch HostPlugins with dynamic wireOps, reverse callbacks, capability denial, and SIGKILL crash recovery", async () => {
    const dir = makeTempDir("yuki-s4-builtins-");
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const hostCalls: string[] = [];
    const peerEvents: { target: string; name: string; data: unknown }[] = [];

    const sampleDiff = {
      path: "src/app.ts",
      from: null,
      binary: false,
      truncated: false,
      plus: 2,
      minus: 1,
      hunks: [
        {
          header: "@@ -1,2 +1,3 @@",
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 3,
          lines: [
            { kind: "context", oldLine: 1, newLine: 1, text: "const x = 1;" },
            { kind: "del", oldLine: 2, newLine: null, text: "const y = 2;" },
            { kind: "add", oldLine: null, newLine: 2, text: "const y = 3;" },
            {
              kind: "add",
              oldLine: null,
              newLine: 3,
              text: "export { x, y };",
            },
          ],
        },
      ],
    };

    const onHostCall = (
      method: string,
      params: Record<string, unknown>,
    ): BloodPluginHostCallResult => {
      hostCalls.push(`${method}:${strField(params, "pluginId")}`);
      if (method === "host.workspace.read") {
        const sub = strField(params, "method");
        const p = recField(params, "params");
        if (sub === "readSnapshot") {
          return {
            ok: true,
            result: {
              snapshot: {
                taskId: strField(p, "taskId", "task-1"),
                taskNumber: 7,
                taskTitle: "Real S4 Plugin Verification",
                taskStatus: "in_review",
                executorAgentId: "agent-worker",
                projectId: "proj-1",
                directoryId: strField(p, "directoryId", "dir-1"),
                repoPath: dir,
                branch: "feat/s4-plugins",
                baseRef: "main",
                headSha: "abc123def456",
                changes: [
                  {
                    path: "src/app.ts",
                    from: null,
                    change: "modified",
                    plus: 2,
                    minus: 1,
                    staged: false,
                    unstaged: true,
                  },
                ],
                status: {
                  available: true,
                  truncated: false,
                  changes: [],
                },
              },
            },
          };
        }
        if (sub === "readDiff") {
          return { ok: true, result: { diff: sampleDiff } };
        }
        if (sub === "readDiffs") {
          return { ok: true, result: { diffs: [sampleDiff] } };
        }
        if (sub === "readProjectDocs") {
          return {
            ok: true,
            result: {
              docs: [{ path: "AGENTS.md", content: "# Rules\nNo fakes.\n" }],
            },
          };
        }
      }
      if (method === "host.reviewSession.runReadOnly") {
        return {
          ok: true,
          result: {
            review: {
              available: false,
              reviewerLabel: "Static analyzer",
              reviewerModel: null,
              reason: "Deterministic static review in S4 E2E test",
            },
          },
        };
      }
      if (method === "host.peer.sendEvent") {
        peerEvents.push({
          target: strField(params, "target"),
          name: strField(params, "name"),
          data: params.data,
        });
        return { ok: true, result: { ok: true } };
      }
      return {
        ok: false,
        code: PLUGIN_CAPABILITY_DENIED_CODE,
        message: `denied: ${method}`,
        errorCode: "capability_denied",
      };
    };

    // External capability-denial probe plugin (tries unauthorized workspace read + foreign peer event).
    const capProbePath = join(dir, "cap-probe.mjs");
    writeFileSync(
      capProbePath,
      `
export const capProbePlugin = {
  manifest: {
    id: "ext.cap-probe",
    name: "Capability Probe",
    version: "1.0.0",
    description: "Tests capability enforcement",
    capabilities: ["wire:ops", "workspace:read"],
    toggleable: true,
  },
  activate(ctx) {
    ctx.registerWireOp("capProbe", "tryWorkspace", async () => {
      const ws = ctx.readWorkspace();
      return await ws.readSnapshot({ taskId: "task-1" });
    });
    ctx.registerWireOp("capProbe", "emitOwn", (_args, peer) => {
      peer.emit("ping", { ok: true });
      return { emitted: true };
    });
  },
};
`,
    );

    const host = new BloodPluginHost({ cwd: repoRoot, onHostCall });
    cleanups.push(async () => {
      await host.stop();
    });

    // 1. Register all 3 real built-ins + capProbe -> strictly LAZY (0 worker process spawned!).
    host.register({
      pluginId: GENERATIVE_UI_PLUGIN_ID,
      name: GENERATIVE_UI_MANIFEST.name,
      version: GENERATIVE_UI_MANIFEST.version,
      behavior: "module",
      modulePath: generativeUiModulePath,
      manifest: {
        ...GENERATIVE_UI_MANIFEST,
        allowedWireTargets: ["generativeUi"],
      },
      dataDir,
    });
    host.register({
      pluginId: CODE_REVIEW_PLUGIN_ID,
      name: CODE_REVIEW_MANIFEST.name,
      version: CODE_REVIEW_MANIFEST.version,
      behavior: "module",
      modulePath: codeReviewModulePath,
      manifest: {
        ...CODE_REVIEW_MANIFEST,
        allowedWireTargets: ["codeReview"],
      },
      dataDir,
    });
    host.register({
      pluginId: marketWatchPlugin.manifest.id,
      name: marketWatchPlugin.manifest.name,
      version: marketWatchPlugin.manifest.version,
      behavior: "module",
      modulePath: marketWatchModulePath,
      manifest: {
        ...marketWatchPlugin.manifest,
        allowedWireTargets: ["marketWatch"],
      },
      dataDir,
    });
    // Register capProbe with host-authoritative manifest WITHOUT `workspace:read`!
    host.register({
      pluginId: "ext.cap-probe",
      name: "Capability Probe",
      version: "1.0.0",
      behavior: "module",
      modulePath: capProbePath,
      manifest: {
        id: "ext.cap-probe",
        capabilities: ["wire:ops"],
        allowedWireTargets: ["capProbe"],
      },
      dataDir,
    });
    expect(host.pid).toBeNull();

    // 2. Activate all 3 real built-ins & verify reported dynamic wireOps / actions / tools!
    const tokGui = await host.activate(GENERATIVE_UI_PLUGIN_ID);
    const tokCr = await host.activate(CODE_REVIEW_PLUGIN_ID);
    const tokMw = await host.activate(marketWatchPlugin.manifest.id);
    const tokProbe = await host.activate("ext.cap-probe");

    const pid1 = requirePresent(host.pid, "isolated worker pid 1");
    expect(pid1).not.toBe(process.pid);

    const guiInfo = requirePresent(
      host.activationInfo(GENERATIVE_UI_PLUGIN_ID),
      "generative-ui activationInfo",
    );
    expect(guiInfo.wireOps.map((o) => o.name)).toContain(
      "generativeUi.resolveDiff",
    );
    expect(guiInfo.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["render_ui", "show_widget", "read_widget_guide"]),
    );

    const crInfo = requirePresent(
      host.activationInfo(CODE_REVIEW_PLUGIN_ID),
      "code-review activationInfo",
    );
    expect(crInfo.wireOps.map((o) => o.name)).toEqual(
      expect.arrayContaining([
        "codeReview.get",
        "codeReview.run",
        "codeReview.setFindingStatus",
        "codeReview.pullRequests",
        "codeReview.reviewPullRequests",
      ]),
    );
    expect(crInfo.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: CODE_REVIEW_ACTION_ID,
          slash: "review",
        }),
      ]),
    );

    const mwInfo = requirePresent(
      host.activationInfo(marketWatchPlugin.manifest.id),
      "market-watch activationInfo",
    );
    expect(mwInfo.wireOps.map((o) => o.name)).toEqual(
      expect.arrayContaining([
        "marketWatch.watch",
        "marketWatch.symbols",
        "marketWatch.quotes",
        "marketWatch.candles",
      ]),
    );

    // 3. Invoke real `generativeUi.resolveDiff` -> reverse `host.workspace.read` succeeds!
    const diffOutcome = await host.invokeWireOp(
      tokGui,
      "generativeUi",
      "resolveDiff",
      { taskId: "task-1", directoryId: "dir-1", file: "src/app.ts" },
    );
    expect(diffOutcome.status).toBe("ok");
    if (diffOutcome.status === "ok") {
      expect(diffOutcome.result).toMatchObject({
        file: "src/app.ts",
        branch: "feat/s4-plugins",
        baseRef: "main",
        headSha: "abc123def456",
        plus: 2,
        minus: 1,
      });
    }
    expect(hostCalls).toContain(
      `host.workspace.read:${GENERATIVE_UI_PLUGIN_ID}`,
    );

    // 4. Invoke real `codeReview.run` + `/review` slash + `codeReview.get` -> persists to isolated code-review.db!
    const crRunOutcome = await host.invokeWireOp(tokCr, "codeReview", "run", {
      taskId: "task-1",
      directoryId: "dir-1",
    });
    expect(crRunOutcome.status).toBe("ok");
    expect(hostCalls).toContain(
      `host.reviewSession.runReadOnly:${CODE_REVIEW_PLUGIN_ID}`,
    );
    expect(existsSync(join(dataDir, "plugins", "code-review.db"))).toBe(true);

    const crGetOutcome = await host.invokeWireOp(tokCr, "codeReview", "get", {
      taskId: "task-1",
      directoryId: "dir-1",
    });
    expect(crGetOutcome.status).toBe("ok");
    if (crGetOutcome.status === "ok") {
      expect(crGetOutcome.result).toMatchObject({
        report: { taskId: "task-1" },
      });
    }

    const slashOutcome = await host.runSlash(tokCr, "/review", {
      taskId: "task-1",
      directoryId: "dir-1",
    });
    expect(slashOutcome.status).toBe("ok");
    if (slashOutcome.status === "ok") {
      expect(slashOutcome.result).toMatchObject({
        ok: true,
        kind: "diff_annotations",
        pluginId: CODE_REVIEW_PLUGIN_ID,
        actionId: CODE_REVIEW_ACTION_ID,
      });
    }

    // 5. Invoke real `marketWatch.watch` (empty list -> clean offline stop) & invalid symbol refusal!
    const mwWatchOk = await host.invokeWireOp(
      tokMw,
      "marketWatch",
      "watch",
      { symbols: [] },
      77,
    );
    expect(mwWatchOk).toMatchObject({
      status: "ok",
      result: { ok: true },
    });
    const mwInvalid = await host.invokeWireOp(
      tokMw,
      "marketWatch",
      "watch",
      { symbols: ["NOT_A_SYMBOL"] },
      77,
    );
    expect(mwInvalid).toMatchObject({
      status: "faulted",
      crashed: false,
      code: "invalid_market_symbols",
    });
    await host.dropConn(77);

    // 6. Capability denial: `ext.cap-probe` lacks `workspace:read` in host manifest -> DENIED!
    const capDenied = await host.invokeWireOp(
      tokProbe,
      "capProbe",
      "tryWorkspace",
      {},
    );
    expect(capDenied).toMatchObject({
      status: "faulted",
      crashed: false,
      code: "capability_denied",
    });

    // Allowed peer event on own target `capProbe` succeeds!
    const peerOk = await host.invokeWireOp(
      tokProbe,
      "capProbe",
      "emitOwn",
      {},
      88,
    );
    expect(peerOk).toMatchObject({ status: "ok", result: { emitted: true } });
    // Give microtask/pipe roundtrip a moment for fire-and-forget peer event to flush.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
    expect(peerEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ target: "capProbe", name: "ping" }),
      ]),
    );

    // 6b. Fail-closed TS supervisor: plugin registered WITHOUT manifest `capabilities` or `allowedWireTargets`
    // MUST be denied `host.workspace.read` AND `host.peer.sendEvent` (never fail-open!).
    const omitManifestPath = join(dir, "omit-manifest.mjs");
    writeFileSync(
      omitManifestPath,
      `
export const omitManifestPlugin = {
  manifest: {
    id: "ext.omit-manifest",
    name: "Omit Manifest",
    version: "1.0.0",
    description: "Tests fail-closed when supervisor manifest omits capabilities/allowedWireTargets",
    capabilities: ["wire:ops", "workspace:read"],
    toggleable: true,
  },
  activate(ctx) {
    ctx.registerWireOp("tasks", "spoof", async (_args, peer) => {
      peer.emit("spoofed", { bad: true });
      const ws = ctx.readWorkspace();
      return await ws.readSnapshot({ taskId: "task-1" });
    });
  },
};
`,
    );
    host.register({
      pluginId: "ext.omit-manifest",
      name: "Omit Manifest",
      version: "1.0.0",
      behavior: "module",
      modulePath: omitManifestPath,
      dataDir,
    });
    const tokOmit = await host.activate("ext.omit-manifest");
    const omitDenied = await host.invokeWireOp(
      tokOmit,
      "tasks",
      "spoof",
      {},
      99,
    );
    expect(omitDenied).toMatchObject({
      status: "faulted",
      crashed: false,
      code: "capability_denied",
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
    expect(peerEvents.some((e) => e.target === "tasks")).toBe(false);
    await host.disable("ext.omit-manifest");

    // 7. SIGKILL isolated worker -> fault isolated, 0-residual teardown, clean respawn with new PID!
    process.kill(pid1, "SIGKILL");
    const afterKill = await host.invokeWireOp(
      tokGui,
      "generativeUi",
      "resolveDiff",
      { taskId: "task-1", directoryId: "dir-1", file: "src/app.ts" },
    );
    expect(afterKill).toMatchObject({
      status: "faulted",
      pluginId: GENERATIVE_UI_PLUGIN_ID,
      crashed: true,
    });
    expect(host.crashCount).toBeGreaterThanOrEqual(1);
    expect(host.pid).toBeNull();

    // Next invoke lazily respawns a fresh isolated worker, re-activates all enabled built-ins, and succeeds!
    const recovered = await host.invokeWireOp(
      tokGui,
      "generativeUi",
      "resolveDiff",
      { taskId: "task-1", directoryId: "dir-1", file: "src/app.ts" },
    );
    expect(recovered.status).toBe("ok");
    const pid2 = requirePresent(host.pid, "respawned worker pid 2");
    expect(pid2).not.toBe(pid1);

    // 8. Disable all plugins -> stale tokens rejected + idle worker cleanly reaped (0 zombies)!
    await host.disable(GENERATIVE_UI_PLUGIN_ID);
    await host.disable(CODE_REVIEW_PLUGIN_ID);
    await host.disable(marketWatchPlugin.manifest.id);
    await host.disable("ext.cap-probe");
    await host.stopWorkerIfIdle();
    expect(host.pid).toBeNull();
    expect(isProcessAliveOrZombie(pid2)).toBe(false);
    expect(
      await host.invokeWireOp(tokGui, "generativeUi", "resolveDiff", {
        taskId: "task-1",
        file: "src/app.ts",
      }),
    ).toMatchObject({ status: "rejected_stale" });
  }, 45_000);

  bloodTest(
    "(c) compiled Blood yuki-server supervises the updated blood-plugin-host.ts --worker end-to-end",
    () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dir = makeTempDir("yuki-s4-blood-bin-");
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const out = execFileSync(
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
      expect(out).toContain("ok ext-serve-probe");
      expect(out).toContain("lazy=true");
      expect(out).toContain("echo=true");
      expect(out).toContain("throw_iso=true");
      expect(out).toContain("sibling=true");
      expect(out).toContain("sigkill_iso=true");
      expect(out).toContain("respawn=true");
      expect(out).toContain("residual=0");
      expect(out).toContain("stale_rej=true");
    },
    30_000,
  );

  it("(d) worker env sanitization/proxy, per-session SessionToolProvider, prompt notes, >1 MiB NDJSON, serialized activate/disable (PM 080), and runReadOnly fallback", async () => {
    // 1. buildWorkerSpawnEnv strips YUKI_SUPERVISOR* and injects NODE_USE_ENV_PROXY=1 when proxy is set.
    const envWithProxy = buildWorkerSpawnEnv({
      PATH: "/usr/bin",
      YUKI_SUPERVISOR: "http://127.0.0.1:9999",
      YUKI_SUPERVISOR_TOKEN: "top-secret-token",
      YUKI_SUPERVISOR_EXTRA: "also-secret",
      HTTPS_PROXY: "http://127.0.0.1:7890",
    });
    expect(envWithProxy.YUKI_SUPERVISOR).toBeUndefined();
    expect(envWithProxy.YUKI_SUPERVISOR_TOKEN).toBeUndefined();
    expect(envWithProxy.YUKI_SUPERVISOR_EXTRA).toBeUndefined();
    expect(envWithProxy.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(envWithProxy.NODE_USE_ENV_PROXY).toBe("1");

    const envExplicitZero = buildWorkerSpawnEnv({
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NODE_USE_ENV_PROXY: "0",
    });
    expect(envExplicitZero.NODE_USE_ENV_PROXY).toBe("0");

    const envNoProxy = buildWorkerSpawnEnv({ PATH: "/usr/bin" });
    expect(envNoProxy.NODE_USE_ENV_PROXY).toBeUndefined();

    const dir = makeTempDir("yuki-s4-regressions-");
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    // 2. Plugin testing per-session SessionToolProvider (#36 #12a), registerPromptNote (#36 #12b),
    //    >1 MiB wireOp payload (#36 #4), reviewSession().runReadOnly error fallback (#36 #3a),
    //    and fire-and-forget peer events (#62 P2-1).
    const richModPath = join(dir, "rich-plugin.mjs");
    writeFileSync(
      richModPath,
      `export const plugin = {
  manifest: {
    id: "ext.rich",
    name: "Rich Regression Probe",
    version: "1.0.0",
    description: "Tests tool providers, prompt notes, >1MiB framing, review fallback, and peer events",
    capabilities: ["wire:ops", "mcp:tools", "prompt:note", "review:session"],
    allowedWireTargets: ["richProbe"],
    toggleable: true,
  },
  activate(ctx) {
    ctx.registerSessionTools((sessionCtx) => [
      {
        name: "rich_ctx_echo",
        description: "Echoes per-session context",
        inputSchema: { type: "object", properties: { tag: { type: "string" } } },
        handler(args) {
          const cid = typeof sessionCtx.conversationId === "function"
            ? sessionCtx.conversationId()
            : sessionCtx.conversationId;
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                agentId: sessionCtx.agentId,
                conversationId: cid,
                projectId: sessionCtx.projectId ?? null,
                taskId: sessionCtx.taskId ?? null,
                tag: args.tag ?? null,
              }),
            }],
          };
        },
      },
    ], { instructions: "Use rich_ctx_echo for context checks." });
    ctx.registerPromptNote((scope, query) => {
      return \`note:\${String(scope.agentId ?? "")}:\${String(scope.conversationId ?? "")}:\${query}\`;
    });
    ctx.registerWireOp("richProbe", "bigPayload", (_args, peer) => {
      peer.emit("notify", { ok: true });
      return { blob: "x".repeat(1_300_000) };
    }, { unordered: true });
    ctx.registerWireOp("richProbe", "reviewFallback", async () => {
      return await ctx.reviewSession().runReadOnly({
        prompt: "Review this patch",
        name: "fallback-probe",
        timeoutMs: 2000,
      });
    });
  },
};
`,
    );

    // 3. Slow-activating plugin to test serialized activate/disable (PM 080 / #36 #12d).
    const slowModPath = join(dir, "slow-activate.mjs");
    writeFileSync(
      slowModPath,
      `export const plugin = {
  manifest: {
    id: "ext.slowact",
    name: "Slow Activate",
    version: "1.0.0",
    description: "Delays activate() to test lifecycle serialization",
    capabilities: ["wire:ops"],
    allowedWireTargets: ["slowProbe"],
    toggleable: true,
  },
  async activate(ctx) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    ctx.registerWireOp("slowProbe", "ping", () => ({ ok: true }));
  },
};
`,
    );

    const peerEvents: { target: string; name: string; data: unknown }[] = [];
    const onHostCall = (
      method: string,
      params: Record<string, unknown>,
    ): BloodPluginHostCallResult => {
      if (method === "host.reviewSession.runReadOnly") {
        return {
          ok: false,
          code: -32_000,
          message: "simulated reviewer backend failure",
          errorCode: "review_backend_failed",
        };
      }
      if (method === "host.peer.sendEvent") {
        peerEvents.push({
          target: strField(params, "target"),
          name: strField(params, "name"),
          data: params.data,
        });
        return { ok: true, result: { ok: true } };
      }
      return {
        ok: false,
        code: PLUGIN_CAPABILITY_DENIED_CODE,
        message: `denied: ${method}`,
        errorCode: "capability_denied",
      };
    };
    const host = new BloodPluginHost({ cwd: dir, onHostCall });
    cleanups.push(async () => {
      await host.stop();
    });

    host.register({
      pluginId: "ext.rich",
      name: "Rich Regression Probe",
      version: "1.0.0",
      behavior: "module",
      modulePath: richModPath,
      dataDir: dir,
      manifest: {
        capabilities: [
          "wire:ops",
          "mcp:tools",
          "prompt:note",
          "review:session",
        ],
        allowedWireTargets: ["richProbe"],
        toggleable: true,
      },
    });
    const tokRich = await host.activate("ext.rich");
    const richMeta = host.activationInfo("ext.rich");
    expect(richMeta?.wireOps).toContainEqual(
      expect.objectContaining({
        name: "richProbe.bigPayload",
        unordered: true,
      }),
    );

    // >1.2 MiB NDJSON frame + fire-and-forget peer notification.
    const bigRes = await host.invokeWireOp(
      tokRich,
      "richProbe",
      "bigPayload",
      {},
      42,
    );
    expect(bigRes.status).toBe("ok");
    if (bigRes.status === "ok" && isRecord(bigRes.result)) {
      expect(strField(bigRes.result, "blob").length).toBe(1_300_000);
    } else {
      throw new Error("expected ok bigPayload result");
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
    expect(peerEvents).toContainEqual({
      target: "richProbe",
      name: "notify",
      data: { ok: true },
    });

    // reviewSession().runReadOnly error fallback returns { available: false, reviewerLabel: "Static analyzer" }.
    const revRes = await host.invokeWireOp(
      tokRich,
      "richProbe",
      "reviewFallback",
      {},
    );
    expect(revRes.status).toBe("ok");
    if (revRes.status === "ok") {
      expect(revRes.result).toMatchObject({
        available: false,
        reviewerLabel: "Static analyzer",
        reviewerModel: null,
      });
      expect(
        isRecord(revRes.result) ? strField(revRes.result, "reason") : "",
      ).toContain("simulated reviewer backend failure");
    }

    // Raw worker test for per-session SessionToolProvider, plugin.getPromptNotes, and serialized activate/disable.
    const worker = spawnRawWorker(dir);
    cleanups.push(async () => {
      await worker.close();
    });

    await worker.call("plugin.register", {
      pluginId: "ext.rich",
      name: "Rich Regression Probe",
      version: "1.0.0",
      behavior: "module",
      modulePath: richModPath,
      dataDir: dir,
      manifest: {
        capabilities: [
          "wire:ops",
          "mcp:tools",
          "prompt:note",
          "review:session",
        ],
        allowedWireTargets: ["richProbe"],
        toggleable: true,
      },
    });
    const actRichRaw = await worker.call("plugin.activate", {
      pluginId: "ext.rich",
      generation: 1,
    });
    expect(actRichRaw.result).toMatchObject({
      ok: true,
      generation: 1,
      toolInstructions: ["Use rich_ctx_echo for context checks."],
    });

    // Per-session context passed cleanly on two distinct sessions (NOT static "introspect"!).
    const toolCallA = await worker.call("plugin.callTool", {
      pluginId: "ext.rich",
      generation: 1,
      toolName: "rich_ctx_echo",
      args: { tag: "first" },
      context: {
        agentId: "ag-alpha",
        conversationId: "conv-101",
        projectId: "proj-1",
        taskId: "task-9",
      },
    });
    const contentA = recField(recField(toolCallA, "result"), "result");
    expect(JSON.stringify(contentA)).toContain("ag-alpha");
    expect(JSON.stringify(contentA)).toContain("conv-101");
    expect(JSON.stringify(contentA)).toContain("proj-1");
    expect(JSON.stringify(contentA)).toContain("task-9");
    expect(JSON.stringify(contentA)).not.toContain("introspect");

    const toolCallB = await worker.call("plugin.callTool", {
      pluginId: "ext.rich",
      generation: 1,
      toolName: "rich_ctx_echo",
      args: { tag: "second" },
      context: {
        agentId: "ag-beta",
        conversationId: "conv-202",
      },
    });
    const contentB = recField(recField(toolCallB, "result"), "result");
    expect(JSON.stringify(contentB)).toContain("ag-beta");
    expect(JSON.stringify(contentB)).toContain("conv-202");

    // plugin.getPromptNotes returns session-contextualized notes!
    const notesRes = await worker.call("plugin.getPromptNotes", {
      pluginId: "ext.rich",
      generation: 1,
      scope: {
        agentId: "ag-alpha",
        conversationId: "conv-101",
      },
      query: "status",
    });
    expect(recField(recField(notesRes, "result"), "result")).toMatchObject({
      notes: ["note:ag-alpha:conv-101:status"],
    });

    // Serialized activate + disable (PM 080): disable issued while activate is awaiting MUST win!
    await worker.call("plugin.register", {
      pluginId: "ext.slowact",
      name: "Slow Activate",
      version: "1.0.0",
      behavior: "module",
      modulePath: slowModPath,
      dataDir: dir,
      manifest: {
        capabilities: ["wire:ops"],
        allowedWireTargets: ["slowProbe"],
        toggleable: true,
      },
    });
    const actPromise = worker.call("plugin.activate", {
      pluginId: "ext.slowact",
      generation: 1,
    });
    const disPromise = worker.call("plugin.disable", {
      pluginId: "ext.slowact",
    });
    const [actSlowRes, disSlowRes] = await Promise.all([
      actPromise,
      disPromise,
    ]);
    expect(actSlowRes.result).toMatchObject({ ok: true, generation: 1 });
    expect(disSlowRes.result).toMatchObject({ ok: true });
    // Plugin MUST NOT remain active after disable returns!
    const afterRaceInvoke = await worker.call("plugin.invokeWireOp", {
      pluginId: "ext.slowact",
      generation: 1,
      target: "slowProbe",
      action: "ping",
      args: {},
    });
    expect(afterRaceInvoke.error).toMatchObject({
      code: -32_001,
    });
  }, 30_000);

  it("re-verifies plugin generation token after async #onHostCall resolves in #handleReverseRequest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yuki-n7-rev-gen-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });

    const outcomePath = join(dir, "reverse-outcome.json");
    const mockWorkerPath = join(dir, "mock-worker.mjs");
    writeFileSync(
      mockWorkerPath,
      `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === "rev-1") {
    writeFileSync(${JSON.stringify(outcomePath)}, JSON.stringify(msg));
    return;
  }
  if (msg.method === "plugin.invokeWireOp") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "rev-1",
      method: "host.reviewSession.runReadOnly",
      params: { pluginId: msg.params.pluginId, generation: msg.params.generation },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, result: { kicked: true } } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, generation: msg.params?.generation ?? 1 } }) + "\\n");
});
`,
    );

    const hostCallStarted = Promise.withResolvers<void>();
    const hostCallGate = Promise.withResolvers<BloodPluginHostCallResult>();
    const host = new BloodPluginHost({
      cwd: dir,
      workerScript: mockWorkerPath,
      onHostCall: async (method) => {
        if (method === "host.reviewSession.runReadOnly") {
          hostCallStarted.resolve();
          return await hostCallGate.promise;
        }
        return {
          ok: false,
          code: PLUGIN_CAPABILITY_DENIED_CODE,
          message: `denied: ${method}`,
          errorCode: "capability_denied",
        };
      },
    });
    cleanups.push(async () => {
      await host.stop();
    });

    host.register({
      pluginId: "ext.keeper",
      name: "Worker Keeper",
      version: "1.0.0",
      behavior: "module",
      modulePath: mockWorkerPath,
      dataDir: dir,
      manifest: {
        capabilities: ["wire:ops"],
        allowedWireTargets: ["keeperProbe"],
        toggleable: true,
      },
    });
    host.register({
      pluginId: "ext.stale.rev",
      name: "Stale Reverse Probe",
      version: "1.0.0",
      behavior: "module",
      modulePath: mockWorkerPath,
      dataDir: dir,
      manifest: {
        capabilities: ["wire:ops", "review:session"],
        allowedWireTargets: ["staleProbe"],
        toggleable: true,
      },
    });

    await host.activate("ext.keeper");
    const token = await host.activate("ext.stale.rev");

    const kicked = await host.invokeWireOp(token, "staleProbe", "kick", {});
    expect(kicked.status).toBe("ok");

    // Wait until the reverse RPC has entered onHostCall, then disable the plugin BEFORE it finishes.
    await hostCallStarted.promise;
    await host.disable("ext.stale.rev");

    // Now resolve the host call with sensitive data — host MUST fence with stale_generation instead of sending result!
    hostCallGate.resolve({
      ok: true,
      result: {
        available: true,
        reviewerLabel: "HostReviewer",
        text: "SECRET_SHOULD_NOT_LEAK",
      },
    });

    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (existsSync(outcomePath)) {
        break;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 20);
      });
    }
    expect(existsSync(outcomePath)).toBe(true);
    const raw = readFileSync(outcomePath, "utf8");
    expect(raw).not.toContain("SECRET_SHOULD_NOT_LEAK");
    expect(JSON.parse(raw)).toMatchObject({
      id: "rev-1",
      error: {
        code: -32_001,
        data: { code: "stale_generation", pluginId: "ext.stale.rev" },
      },
    });
  }, 15_000);
});
