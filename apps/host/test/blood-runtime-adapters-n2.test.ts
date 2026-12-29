/*
 * Wave 5 Track 1 (`w5-n2-lody-acp`): External Adapter & Tier-1 Native ACP CLI
 * discovery, account env isolation, Leader restriction checks, #450 security
 * regressions, and zero-OAR E2E wiring against the authoritative Blood ACP +
 * Lody Core 0.4.0 implementation (`52edc06c` / `docs/acp-extensions.md`).
 *
 * Never touches live `~/.yuki`.
 */
import { Store } from "@yuki/host-core/store";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { LocalDaemon } from "../src/local-daemon";
import {
  AdapterDependencyError,
  assertAdapterLeaderAllowed,
  buildIsolatedAdapterEnv,
  discoverRuntimeAdapter,
  filterLeaderAdapterMcpServers,
  LEADER_ENV_MARKER,
  resolveAdapterLaunchPlan,
  resolveExecutablePath,
  RUNTIME_ADAPTER_SPECS,
} from "../src/runtime-adapters";

const migrationsDir = resolvePath(import.meta.dirname, "../src/migrations");
const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(repoRoot, "native/server/dist/yuki-server");
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const bloodTest = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);
const acpExtensionsAgentPath = join(
  repoRoot,
  "apps/host/test/fixtures/acp-extensions/agent.mjs",
);
const mockAcpAgentPath = join(
  repoRoot,
  "apps/host/test/fixtures/mock-acp-agent.mjs",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

interface DriverEventMsg {
  readonly sessionId: string;
  readonly nativeId: string;
  readonly seq: number;
  readonly receivedAtMs: number;
  readonly payload: Record<string, unknown>;
}

interface RpcResponse {
  readonly id: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

class AcpRunClient {
  readonly proc: ChildProcess;
  readonly events: DriverEventMsg[] = [];
  #nextId = 1;
  readonly #pending = new Map<
    number,
    {
      resolve: (res: RpcResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  readonly #waiters: {
    pred: (ev: DriverEventMsg) => boolean;
    resolve: (ev: DriverEventMsg) => void;
  }[] = [];
  stderr = "";

  constructor(bin: string) {
    this.proc = spawn(bin, ["acp-run"], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    const stdout = this.proc.stdout;
    if (stdout === null) {
      throw new Error("acp-run stdout unavailable");
    }
    const handleLine = (line: string): void => {
      if (line.trim() === "") {
        return;
      }
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        return;
      }
      if (parsed.method === "driver.event" && isRecord(parsed.params)) {
        this.#dispatchDriverEvent(parsed.params);
        return;
      }
      if (typeof parsed.id === "number") {
        this.#dispatchRpcResponse(parsed.id, parsed);
      }
    };
    let lineBuf = "";
    stdout.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      for (;;) {
        const nl = lineBuf.indexOf("\n");
        if (nl === -1) {
          break;
        }
        const line = lineBuf.slice(0, nl).replace(/\r$/u, "");
        lineBuf = lineBuf.slice(nl + 1);
        handleLine(line);
      }
    });
    this.proc.on("exit", (code, signal) => {
      for (const [, entry] of this.#pending) {
        entry.reject(
          new Error(
            `acp-run exited (code=${String(code)}, signal=${String(signal)}): ${this.stderr}`,
          ),
        );
      }
      this.#pending.clear();
    });
  }

  #dispatchDriverEvent(p: Record<string, unknown>): void {
    if (
      typeof p.sessionId !== "string" ||
      typeof p.nativeId !== "string" ||
      typeof p.seq !== "number" ||
      typeof p.receivedAtMs !== "number" ||
      !isRecord(p.payload)
    ) {
      return;
    }
    const ev: DriverEventMsg = {
      sessionId: p.sessionId,
      nativeId: p.nativeId,
      seq: p.seq,
      receivedAtMs: p.receivedAtMs,
      payload: p.payload,
    };
    this.events.push(ev);
    for (let i = this.#waiters.length - 1; i >= 0; i--) {
      const w = this.#waiters[i];
      if (w !== undefined && w.pred(ev)) {
        this.#waiters.splice(i, 1);
        w.resolve(ev);
      }
    }
  }

  #dispatchRpcResponse(id: number, parsed: Record<string, unknown>): void {
    const entry = this.#pending.get(id);
    if (entry === undefined) {
      return;
    }
    this.#pending.delete(id);
    const errRaw = parsed.error;
    const error =
      isRecord(errRaw) &&
      typeof errRaw.code === "number" &&
      typeof errRaw.message === "string"
        ? { code: errRaw.code, message: errRaw.message }
        : undefined;
    entry.resolve({
      id,
      ...(isRecord(parsed.result) ? { result: parsed.result } : {}),
      ...(error === undefined ? {} : { error }),
    });
  }

  async call(
    method: string,
    params: Record<string, unknown>,
  ): Promise<RpcResponse> {
    const id = this.#nextId++;
    const stdin = this.proc.stdin;
    if (stdin === null) {
      throw new Error("acp-run stdin unavailable");
    }
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  }

  async waitForEvent(
    pred: (ev: DriverEventMsg) => boolean,
    timeoutMs = 5000,
  ): Promise<DriverEventMsg> {
    const existing = this.events.find(pred);
    if (existing !== undefined) {
      return existing;
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        pred,
        resolve: (ev: DriverEventMsg) => {
          clearTimeout(timer);
          resolve(ev);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.#waiters.indexOf(waiter);
        if (idx !== -1) {
          this.#waiters.splice(idx, 1);
        }
        reject(
          new Error(
            `timed out waiting for driver.event (seen ${this.events.length} events, stderr=${this.stderr})`,
          ),
        );
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  async shutdown(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.killed) {
      return;
    }
    try {
      await this.call("driver.shutdown", {});
    } catch {
      // ignore if already exiting
    }
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        resolve();
      }, 1500);
      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

async function writeFakeCli(
  dir: string,
  name: string,
  versionOutput: string,
): Promise<string> {
  const filePath = join(dir, name);
  const script = `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  printf '%s\\n' '${versionOutput}'\n  exit 0\nfi\nexit 0\n`;
  await writeFile(filePath, script, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

const tempDirs: string[] = [];
const liveRunners: AcpRunClient[] = [];
const liveDaemons: LocalDaemon[] = [];
const openDbs: { close(): void }[] = [];

afterEach(async () => {
  for (const runner of liveRunners.splice(0)) {
    await runner.shutdown();
  }
  for (const daemon of liveDaemons.splice(0)) {
    await daemon.stopBroker(true).catch(() => undefined);
  }
  for (const db of openDbs.splice(0)) {
    db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Wave 5 N2: External Adapter Discovery, Account Isolation & Leader Policy (runtime-adapters.ts)", () => {
  it("maps codex/claude to Lody vendor adapters, maps all Tier-1 native ACP CLIs + acp.<slug>/YUKI_ACP_COMMAND, validates versions, and fails closed without OAR fallback", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-adapter-disc-"));
    tempDirs.push(scratch);
    const binDir = join(scratch, "bin");
    await mkdir(binDir, { recursive: true });

    expect(RUNTIME_ADAPTER_SPECS.codex?.executable).toBe("acp-extension-codex");
    expect(RUNTIME_ADAPTER_SPECS.claude?.executable).toBe(
      "acp-extension-claude",
    );
    expect(RUNTIME_ADAPTER_SPECS.opencode?.executable).toBe("opencode");
    expect(RUNTIME_ADAPTER_SPECS.antigravity?.executable).toBe("agy");
    expect(RUNTIME_ADAPTER_SPECS.grok?.executable).toBe("grok");
    expect(RUNTIME_ADAPTER_SPECS.vibe?.executable).toBe("vibe-acp");
    expect(RUNTIME_ADAPTER_SPECS.codebuddy?.executable).toBe("codebuddy");
    expect(RUNTIME_ADAPTER_SPECS.devin?.executable).toBe("devin");
    expect(RUNTIME_ADAPTER_SPECS.kimi?.executable).toBe("kimi");

    // 1. Missing both adapter & underlying CLI -> exact missing deps, fallbackToOar: false.
    const emptyEnv = { PATH: binDir };
    const missingCodex = await discoverRuntimeAdapter("codex", {
      env: emptyEnv,
    });
    expect(missingCodex.kind).toBe("missing");
    expect(missingCodex.fallbackToOar).toBe(false);
    if (missingCodex.kind === "missing") {
      expect(
        missingCodex.missingDependencies.map((d) => d.expectedExecutable),
      ).toEqual(["acp-extension-codex", "codex"]);
    }

    // 2. Adapter present without `codex` CLI -> reports exact missing `codex` CLI.
    await writeFakeCli(
      binDir,
      "acp-extension-codex",
      "acp-extension-codex 1.12.0",
    );
    const missingCliOnly = await discoverRuntimeAdapter("codex", {
      env: emptyEnv,
    });
    expect(missingCliOnly.kind).toBe("missing");
    if (missingCliOnly.kind === "missing") {
      expect(
        missingCliOnly.missingDependencies.map((d) => d.expectedExecutable),
      ).toEqual(["codex"]);
    }

    // 3. Both present -> available with parsed semver & Lody extensions enabled.
    await writeFakeCli(binDir, "codex", "codex-cli 0.114.0");
    const availCodex = await discoverRuntimeAdapter("codex", { env: emptyEnv });
    expect(availCodex.kind).toBe("available");
    if (availCodex.kind === "available") {
      expect(availCodex.transport).toBe("lody-adapter");
      expect(availCodex.version).toBe("1.12.0");
      expect(availCodex.lodyExtensions).toBe(true);
      expect(availCodex.isolatedEnvVar).toBe("CODEX_HOME");
    }

    // 4. Claude + all Tier-1 native ACP CLIs + custom `acp.<slug>` via `YUKI_ACP_COMMAND`/`YUKI_ACP_ARGS`.
    await writeFakeCli(
      binDir,
      "acp-extension-claude",
      "acp-extension-claude 0.79.0",
    );
    await writeFakeCli(binDir, "claude", "claude 2.1.0");
    await writeFakeCli(binDir, "opencode", "opencode 2.3.1");
    await writeFakeCli(binDir, "agy", "agy 1.5.2");
    await writeFakeCli(binDir, "grok", "grok 1.0.25");
    await writeFakeCli(binDir, "vibe-acp", "vibe-acp 3.2.1");
    await writeFakeCli(binDir, "codebuddy", "codebuddy 1.0.0");
    await writeFakeCli(binDir, "devin", "devin 3000.1.0");
    await writeFakeCli(binDir, "kimi", "kimi 0.9.4");
    const customBin = await writeFakeCli(
      binDir,
      "custom-acp",
      "custom-acp 1.2.3",
    );

    for (const rt of [
      "claude",
      "opencode",
      "antigravity",
      "grok",
      "vibe",
      "codebuddy",
      "devin",
      "kimi",
    ]) {
      const res = await discoverRuntimeAdapter(rt, { env: emptyEnv });
      expect(res.kind).toBe("available");
      expect(res.fallbackToOar).toBe(false);
    }

    const fromEnv = await discoverRuntimeAdapter("acp.env-peer", {
      env: {
        PATH: binDir,
        YUKI_ACP_COMMAND: customBin,
        YUKI_ACP_ARGS: "--stdio --strict",
      },
    });
    expect(fromEnv.kind).toBe("available");
    if (fromEnv.kind === "available") {
      expect(fromEnv.args).toEqual(["--stdio", "--strict"]);
      expect(fromEnv.version).toBe("1.2.3");
    }

    // 5. Unmapped non-ACP runtime fails closed (never falls back to OAR).
    await expect(
      resolveAdapterLaunchPlan("bottega", { env: emptyEnv }),
    ).rejects.toThrow(AdapterDependencyError);
  });

  it("blocks all #450 and #470 security bugs: ancestor/trailing-slash/relative symlink profileHome, LD_*/BASH_ENV/ENV/locator extraEnv leaks, symlink-to-directory executables, and SIGTERM-trapping version probe hangs", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-adapter-sec-"));
    tempDirs.push(scratch);
    const realHome = join(scratch, "real-home");
    const linkHome = join(scratch, "link-home");
    const outsideReal = join(scratch, "outside-real");
    const outsideSub = join(outsideReal, "sub", "profile");
    const symlinkParent = join(scratch, "symlink-parent");
    const realDir = join(scratch, "a-dir");
    const binDir = join(scratch, "bin");
    await mkdir(realHome, { recursive: true, mode: 0o700 });
    await mkdir(outsideSub, { recursive: true, mode: 0o700 });
    await mkdir(realDir, { recursive: true, mode: 0o755 });
    await mkdir(binDir, { recursive: true, mode: 0o755 });
    await symlink(realHome, linkHome);
    await symlink(outsideReal, symlinkParent);
    // Symlink-to-directory placed on PATH as `vibe-acp`!
    const symlinkToDirBin = join(binDir, "vibe-acp");
    await symlink(realDir, symlinkToDirBin);
    // Valid symlink-to-regular-executable-file should still resolve cleanly.
    const realExe = await writeFakeCli(scratch, "real-kimi", "kimi 1.0.0");
    const symlinkToFileBin = join(binDir, "kimi");
    await symlink(realExe, symlinkToFileBin);

    // #450 Bug 1 + #470 Bug 1: trailing-slash symlink, ancestor symlink, relative path, `..`, and NUL byte MUST ALL BE REJECTED!
    await expect(
      buildIsolatedAdapterEnv("codex", `${linkHome}/`, {
        inherited: { PATH: "/usr/bin" },
      }),
    ).rejects.toThrow(AdapterDependencyError);
    await expect(
      buildIsolatedAdapterEnv("codex", `${linkHome}///`, {
        inherited: { PATH: "/usr/bin" },
      }),
    ).rejects.toThrow(AdapterDependencyError);
    await expect(
      buildIsolatedAdapterEnv("codex", join(symlinkParent, "sub", "profile"), {
        inherited: { PATH: "/usr/bin" },
      }),
    ).rejects.toThrow(AdapterDependencyError);
    const relHome = relative(process.cwd(), realHome);
    await expect(
      buildIsolatedAdapterEnv("codex", relHome, {
        inherited: { PATH: "/usr/bin" },
      }),
    ).rejects.toThrow(AdapterDependencyError);
    await expect(
      buildIsolatedAdapterEnv("codex", `${realHome}/../real-home`, {
        inherited: { PATH: "/usr/bin" },
      }),
    ).rejects.toThrow(AdapterDependencyError);
    await expect(
      buildIsolatedAdapterEnv("codex", `${realHome}\0bad`, {
        inherited: { PATH: "/usr/bin" },
      }),
    ).rejects.toThrow(AdapterDependencyError);

    // #450 Bug 2 + #470 Bug 2: BOTH `inherited` and `extraEnv` scrub LD_*/DYLD_*/NODE_OPTIONS/BASH_ENV/ENV,
    // cross-account credentials, AND `extraEnv` CANNOT inject `CODEX_PATH`/`CLAUDE_CODE_EXECUTABLE`/`GROK_PATH`!
    const isolated = await buildIsolatedAdapterEnv("codex", realHome, {
      inherited: {
        PATH: "/usr/bin:/bin",
        OPENAI_API_KEY: "sk-proj-inherited",
        CODEX_PATH: "/usr/local/bin/codex",
        LD_AUDIT: "/tmp/evil-audit.so",
        LD_DEBUG: "all",
        LD_ORIGIN_PATH: "/tmp/evil",
        LD_PROFILE: "evil",
        BASH_ENV: "/tmp/evil.sh",
        ENV: "/tmp/evil-sh.sh",
      },
      extraEnv: {
        SAFE_FLAG: "1",
        CODEX_HOME: "/tmp/evil-override",
        CODEX_PATH: "/tmp/attacker-override-codex-path",
        ANTHROPIC_API_KEY: "sk-ant-extra-leak",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-extra-leak",
        XAI_API_KEY: "xai-extra-leak",
        GROK_HOME: "/tmp/grok-extra-leak",
        LD_PRELOAD: "/tmp/evil-extra.so",
        LD_AUDIT: "/tmp/evil-audit-extra.so",
        NODE_OPTIONS: "--require=/tmp/evil.js",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        BASH_ENV: "/tmp/evil-extra.sh",
        ENV: "/tmp/evil-sh-extra.sh",
      },
    });
    expect(isolated.env.CODEX_HOME).toBe(isolated.profileHome);
    expect(isolated.env.SAFE_FLAG).toBe("1");
    // Preserved from `inherited`, NEVER overwritten by `extraEnv`!
    expect(isolated.env.CODEX_PATH).toBe("/usr/local/bin/codex");
    for (const forbidden of [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "XAI_API_KEY",
      "GROK_HOME",
      "LD_PRELOAD",
      "LD_AUDIT",
      "LD_DEBUG",
      "LD_ORIGIN_PATH",
      "LD_PROFILE",
      "NODE_OPTIONS",
      "DYLD_INSERT_LIBRARIES",
      "BASH_ENV",
      "ENV",
    ]) {
      expect(isolated.env[forbidden]).toBeUndefined();
    }

    // #450 Bug 3: symlink-to-directory MUST NEVER be accepted as an executable!
    expect(
      await resolveExecutablePath("vibe-acp", { PATH: binDir }),
    ).toBeNull();
    const missingVibe = await discoverRuntimeAdapter("vibe", {
      env: { PATH: binDir },
    });
    expect(missingVibe.kind).toBe("missing");
    // While a valid symlink-to-regular-executable-file IS accepted!
    expect(await resolveExecutablePath("kimi", { PATH: binDir })).toBe(
      symlinkToFileBin,
    );
    const okKimi = await discoverRuntimeAdapter("kimi", {
      env: { PATH: binDir },
    });
    expect(okKimi.kind).toBe("available");

    // #470 Bug 4: SIGTERM-trapping binary with grandchild holding stdout MUST settle promptly at timeoutMs with 0 leaked grandchildren!
    const hangPidFile = join(scratch, "hang-grandchild.pid");
    const hangBin = join(binDir, "devin");
    await writeFile(
      hangBin,
      `#!/bin/sh\ntrap '' TERM\n/bin/sleep 30 &\nprintf '%s\\n' "$!" > '${hangPidFile}'\n/bin/sleep 30\n`,
      "utf8",
    );
    await chmod(hangBin, 0o755);
    const t0 = Date.now();
    const timedOut = await discoverRuntimeAdapter("devin", {
      env: { PATH: binDir },
      timeoutMs: 250,
    });
    const elapsedMs = Date.now() - t0;
    expect(timedOut.kind).toBe("invalid");
    expect(elapsedMs).toBeLessThan(1200);
    if (timedOut.kind === "invalid") {
      expect(timedOut.detail).toContain("timed out");
    }
    const rawPid = await readFile(hangPidFile, "utf8").catch(() => "");
    const gpid = Number(rawPid.trim());
    if (Number.isInteger(gpid) && gpid > 0) {
      let alive = true;
      for (let i = 0; i < 25; i++) {
        try {
          process.kill(gpid, 0);
        } catch {
          alive = false;
          break;
        }
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
      }
      expect(alive).toBe(false);
    }
  });

  it("enforces Leader restriction policy fail-closed and filters Leader MCP servers strictly to yuki", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-adapter-leader-"));
    tempDirs.push(scratch);
    const binDir = join(scratch, "bin");
    const codexHome = join(scratch, "codex-home");
    await mkdir(binDir, { recursive: true });
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    await writeFakeCli(
      binDir,
      "acp-extension-codex",
      "acp-extension-codex 1.12.0",
    );
    await writeFakeCli(binDir, "codex", "codex 0.114.0");

    // Non-Leader runtime rejected even if `leaderEnforcement: "verified"`.
    expect(() => {
      assertAdapterLeaderAllowed("opencode", "verified");
    }).toThrow(AdapterDependencyError);

    // Leader-eligible runtime rejected when enforcement is unverified (fail-closed, never unrestricted!).
    await expect(
      resolveAdapterLaunchPlan("codex", {
        env: { PATH: binDir },
        restricted: true,
      }),
    ).rejects.toMatchObject({ code: "leader_unsupported" });

    // Verified Leader launch on `codex` sets YUKI_LEADER=1 + read-only sandbox + isolated CODEX_HOME
    // AND propagates `restricted: true` into `bloodStart` (#470 Bug 3)!
    const plan = await resolveAdapterLaunchPlan("codex", {
      env: { PATH: binDir, OPENAI_API_KEY: "leaked" },
      profileHome: codexHome,
      restricted: true,
      leaderEnforcement: "verified",
    });
    expect(plan.restricted).toBe(true);
    expect(plan.hasProfileEnv).toBe(true);
    expect(plan.envPairs).toContain(`${LEADER_ENV_MARKER}=1`);
    expect(plan.envPairs).toContain("YUKI_CODEX_SANDBOX=read-only");
    expect(plan.envPairs.some((p) => p.startsWith("OPENAI_API_KEY="))).toBe(
      false,
    );
    expect(plan.bloodStart.driverProtocol).toBe("acp");
    expect(plan.bloodStart.restricted).toBe(true);
    expect(plan.bloodStart.acpCommand).toBe(
      join(binDir, "acp-extension-codex"),
    );

    // Non-profile launch preserves safe `extraEnv` while still scrubbing process-injection vars (#470 Bug 3)!
    const nonProfilePlan = await resolveAdapterLaunchPlan("codex", {
      env: { PATH: binDir },
      extraEnv: {
        MY_CUSTOM_VAR: "1",
        LD_AUDIT: "/tmp/evil.so",
        BASH_ENV: "/tmp/evil.sh",
      },
    });
    expect(nonProfilePlan.hasProfileEnv).toBe(false);
    expect(nonProfilePlan.bloodStart.restricted).toBeUndefined();
    expect(nonProfilePlan.envPairs).toContain("MY_CUSTOM_VAR=1");
    expect(nonProfilePlan.envPairs.some((p) => p.startsWith("LD_AUDIT="))).toBe(
      false,
    );
    expect(nonProfilePlan.envPairs.some((p) => p.startsWith("BASH_ENV="))).toBe(
      false,
    );

    // Leader MCP filter keeps ONLY `yuki` and strips `yuki-browser` + user MCPs.
    expect(
      filterLeaderAdapterMcpServers([
        { name: "yuki" },
        { name: "yuki-browser" },
        { name: "github" },
      ]),
    ).toEqual([{ name: "yuki" }]);
  });
});

describe("Wave 5 N2: runtime-adapters.ts wired into 52edc06c Blood ACP + Lody Core 0.4.0 (zero OAR)", () => {
  bloodTest(
    "drives compiled yuki-server acp-run and broker via resolveAdapterLaunchPlan against both 52edc06c acp-extensions/agent.mjs and pure mock-acp-agent.mjs with zero OAR",
    async () => {
      const binStat = await stat(bloodServerBin);
      expect(binStat.isFile()).toBe(true);
      const scratch = await mkdtemp(join(tmpdir(), "yuki-adapter-e2e-"));
      tempDirs.push(scratch);
      const workDir = join(scratch, "work");
      const brokerDir = join(scratch, "broker");
      const codexHome = join(scratch, "codex-profile-home");
      await mkdir(workDir, { recursive: true });
      await mkdir(brokerDir, { recursive: true });
      await mkdir(codexHome, { recursive: true, mode: 0o700 });

      // 1. Resolve launch plan for `codex` pointing at `52edc06c`'s official `acp-extensions/agent.mjs` fixture.
      const lodyPlan = await resolveAdapterLaunchPlan("codex", {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          OPENAI_API_KEY: "sk-proj-must-not-leak",
          ANTHROPIC_API_KEY: "sk-ant-must-not-leak",
        },
        overrides: {
          codex: {
            command: process.execPath,
            args: [acpExtensionsAgentPath],
            versionArgs: ["--version"],
          },
        },
        checkDependencies: false,
        profileHome: codexHome,
        startTimeoutMs: 4000,
      });
      expect(lodyPlan.transport).toBe("lody-adapter");
      expect(lodyPlan.lodyExtensions).toBe(true);
      expect(lodyPlan.hasProfileEnv).toBe(true);
      expect(lodyPlan.bloodStart.driverProtocol).toBe("acp");

      // Drive `yuki-server acp-run` with the resolved launch plan (negotiating 52edc06c Lody extensions!).
      const runner = new AcpRunClient(bloodServerBin);
      liveRunners.push(runner);
      const opened = await runner.call("driver.open", {
        hostId: "host-codex-52edc06c",
        runtimeId: lodyPlan.runtime,
        cwd: workDir,
        command: lodyPlan.command,
        args: [...lodyPlan.args],
        hasProfileEnv: lodyPlan.hasProfileEnv,
        envPairs: [...lodyPlan.envPairs],
      });
      expect(opened.error).toBeUndefined();
      expect(opened.result?.nativeId).toBe("native");
      const openCaps = asRecord(opened.result?.capabilities);
      expect(openCaps.steer).toBe(true);
      expect(openCaps.goal).toBe(true);
      expect(openCaps.fork).toBe(true);
      await runner.shutdown();

      // 2. Drive `yuki-server broker` (via real LocalDaemon + RemoteProgram) with ZERO OAR!
      const purePlan = await resolveAdapterLaunchPlan("acp.pure", {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        customAcpCommands: {
          "acp.pure": {
            command: process.execPath,
            args: [mockAcpAgentPath],
            versionArgs: ["--version"],
          },
        },
        startTimeoutMs: 4000,
      });

      const db = openDatabase(":memory:");
      openDbs.push(db);
      applyMigrations(db, loadMigrations(migrationsDir));
      const store = new Store(db);
      const daemon = new LocalDaemon({
        dataDir: brokerDir,
        primaryId: "primary-blood-adapters",
        store,
        warn: () => undefined,
        options: {
          root: join(brokerDir, "brokers"),
          fingerprint: "w5-adapters-broker-test",
          backend: "blood",
          bloodServerBin,
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 3000, requestMs: 5000 },
        },
      });
      liveDaemons.push(daemon);
      const program = await daemon.ensureConnected();

      const pureStarted = await program.startSession({
        hostId: "broker-pure-acp",
        runtimeId: purePlan.runtime,
        installation: null,
        options: { cwd: workDir },
        blood: purePlan.bloodStart,
      });
      expect(pureStarted.sessionId).toBe("mock-acp-sess-1");
      expect(asRecord(pureStarted.capabilities).steer).toBe(false);

      const lodyStarted = await program.startSession({
        hostId: "broker-codex-52edc06c",
        runtimeId: lodyPlan.runtime,
        installation: null,
        options: { cwd: workDir },
        blood: lodyPlan.bloodStart,
      });
      expect(lodyStarted.sessionId).toBe("native");
      expect(asRecord(lodyStarted.capabilities).steer).toBe(true);

      await daemon.stopBroker(true);
    },
  );
});
