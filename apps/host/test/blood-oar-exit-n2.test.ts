/*
 * Wave 6 Track 1 (`w6-n2-oar-exit`): Zero-OAR Production Routing Proof
 *
 * Proves that formal `startHost()` routes:
 * - Lody Vendor Adapters (`codex` -> `acp-extension-codex`, `claude` -> `acp-extension-claude`)
 *   backed by the offline `acp-extensions/agent.mjs` peer (`52edc06c`)
 * - Tier-1 Native ACP CLIs (`opencode` -> `opencode acp`)
 * directly through Blood Broker + Blood ACP Client with legacy TS session fallback
 * completely uncalled/poisoned; that account switching (`profileId` A -> B) isolates
 * `CODEX_HOME` / `CLAUDE_CONFIG_DIR` with zero credential bleed; that Leader `restricted: true`
 * enforces `"yuki"`-only MCP and fails closed when unverified; and that missing adapter binaries
 * report exact missing dependencies with `fallbackToOar: false` (never falling back to OAR).
 *
 * Headless only; isolated temp dirs; NEVER touches live `~/.yuki`.
 */
import type {
  AgentResults,
  ConversationResults,
  MessageView,
  ProjectResults,
  RuntimeProfileResults,
  TimelineSection,
} from "@yuki/client-contracts";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHost } from "../src/host";
import {
  AdapterDependencyError,
  filterLeaderAdapterMcpServers,
  LEADER_ENV_MARKER,
  resolveHostBloodAdapterLaunch,
  resolveRuntimeAdapterMode,
} from "../src/runtime-adapters";
import {
  BLOOD_ACP_ENV_CAPABILITY,
  type BloodSessionStartResult,
  Live,
} from "../src/sessions";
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

function forbidOarOrLegacy(label: string): () => never {
  return () => {
    throw new Error(`FORBIDDEN OAR / LEGACY PATH INVOKED: ${label}`);
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    `${target} followed`,
  );
}

function timelineOf(
  client: ReturnType<typeof connect>,
  conversationId: string,
): readonly MessageView[] {
  return (
    section<TimelineSection>(
      client,
      `conversations.${conversationId}`,
      "timeline",
    )?.messages ?? []
  );
}

function writeWrapperCli(
  dir: string,
  name: string,
  versionOutput: string,
  execTarget?: {
    readonly command: string;
    readonly args: readonly string[];
    readonly requireSubcommand?: string | undefined;
  },
): string {
  const filePath = join(dir, name);
  const argsList =
    execTarget === undefined
      ? ""
      : execTarget.args.map((a) => JSON.stringify(a)).join(" ");
  let execLine = "exit 0";
  if (execTarget !== undefined) {
    execLine =
      execTarget.requireSubcommand === undefined
        ? `exec ${JSON.stringify(execTarget.command)} ${argsList} "$@"`
        : `if [ "$1" = ${JSON.stringify(execTarget.requireSubcommand)} ]; then\n  shift\n  exec ${JSON.stringify(execTarget.command)} ${argsList} "$@"\nfi\nexit 1`;
  }
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' ${JSON.stringify(versionOutput)}
  exit 0
fi
${execLine}
`;
  writeFileSync(filePath, script, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

function writeEnvEchoAcpAgent(dir: string): string {
  const scriptPath = join(dir, "env-echo-acp-agent.mjs");
  const script = `import { createInterface } from "node:readline";
const sessionId = "env-echo-" + process.pid;
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, promptCapabilities: { image: false } },
        agentInfo: { name: "env-echo-acp", version: "1.0.0" },
      },
    });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId } });
  } else if (msg.method === "session/prompt") {
    const snapshot = {
      CODEX_HOME: process.env.CODEX_HOME ?? null,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
      LD_PRELOAD: process.env.LD_PRELOAD ?? null,
      YUKI_LEADER: process.env.YUKI_LEADER ?? null,
      YUKI_CODEX_SANDBOX: process.env.YUKI_CODEX_SANDBOX ?? null,
    };
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(snapshot) },
        },
      },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
}
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

interface DriverEventMsg {
  readonly sessionId: string;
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
    { resolve: (res: RpcResponse) => void; reject: (err: Error) => void }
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
    const stdout = requirePresent(this.proc.stdout, "acp-run stdout");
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
        if (line.trim() === "") {
          continue;
        }
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed)) {
          continue;
        }
        if (
          parsed.method === "driver.event" &&
          isRecord(parsed.params) &&
          typeof parsed.params.sessionId === "string" &&
          isRecord(parsed.params.payload)
        ) {
          const ev: DriverEventMsg = {
            sessionId: parsed.params.sessionId,
            payload: parsed.params.payload,
          };
          this.events.push(ev);
          for (let i = this.#waiters.length - 1; i >= 0; i--) {
            const w = this.#waiters[i];
            if (w !== undefined && w.pred(ev)) {
              this.#waiters.splice(i, 1);
              w.resolve(ev);
            }
          }
          continue;
        }
        if (typeof parsed.id === "number") {
          const entry = this.#pending.get(parsed.id);
          if (entry !== undefined) {
            this.#pending.delete(parsed.id);
            const errRaw = parsed.error;
            const error =
              isRecord(errRaw) &&
              typeof errRaw.code === "number" &&
              typeof errRaw.message === "string"
                ? { code: errRaw.code, message: errRaw.message }
                : undefined;
            entry.resolve({
              id: parsed.id,
              ...(isRecord(parsed.result) ? { result: parsed.result } : {}),
              ...(error === undefined ? {} : { error }),
            });
          }
        }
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

  async call(
    method: string,
    params: Record<string, unknown>,
  ): Promise<RpcResponse> {
    const id = this.#nextId++;
    const stdin = requirePresent(this.proc.stdin, "acp-run stdin");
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
            `timed out waiting for driver.event (seen ${this.events.length}, stderr=${this.stderr})`,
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
      // Ignore if already exiting.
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

describe.skipIf(process.platform === "win32")(
  "Wave 6 Track 1 (w6-n2-oar-exit): Formal startHost() Zero-OAR Routing, Account Isolation & Fail-Closed Adapters",
  () => {
    const cleanups: (() => Promise<void> | void)[] = [];

    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      for (const fn of cleanups.splice(0).toReversed()) {
        await fn();
      }
    }, 60_000);

    bloodTest(
      "formal startHost() routes codex (acp-extension-codex -> 52edc06c agent.mjs), claude (acp-extension-claude), and Tier-1 opencode through Blood Broker + Blood ACP Client with legacy fallback completely uncalled/poisoned",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "yuki-w6-oar-exit-"));
        const binDir = join(dir, "bin");
        const projectDir = join(dir, "project");
        const dataDir = join(dir, "data");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });

        // Install offline Lody vendor adapters (`acp-extension-codex` / `acp-extension-claude`
        // backed by `52edc06c` acp-extensions/agent.mjs) and Tier-1 native ACP `opencode`.
        writeWrapperCli(
          binDir,
          "acp-extension-codex",
          "acp-extension-codex 1.12.0",
          {
            command: process.execPath,
            args: [acpExtensionsAgentPath, "--receipts"],
          },
        );
        writeWrapperCli(binDir, "codex", "codex 0.114.0");
        writeWrapperCli(
          binDir,
          "acp-extension-claude",
          "acp-extension-claude 0.79.0",
          {
            command: process.execPath,
            args: [acpExtensionsAgentPath, "--receipts"],
          },
        );
        writeWrapperCli(binDir, "claude", "claude 2.1.0");
        writeWrapperCli(binDir, "opencode", "opencode 2.3.1", {
          command: process.execPath,
          args: [mockAcpAgentPath, "--unique-session"],
          requireSubcommand: "acp",
        });

        const adapterEnv: NodeJS.ProcessEnv = {
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        };
        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          taskRuns: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            loginShell: false,
            root: join(dir, "broker"),
            runtimeAdapters: {
              mode: "acp",
              env: adapterEnv,
              startTimeoutMs: 5000,
            },
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true);
          await host.stop();
        });

        // Poison ALL legacy TS session / OAR launch paths so any OAR fallback fails immediately.
        const sessions = host.product.sessions;
        const localDaemon = requirePresent(host.localDaemon, "localDaemon");
        vi.spyOn(sessions, "open").mockImplementation(
          forbidOarOrLegacy("Sessions.open"),
        );
        vi.spyOn(Live.prototype, "prompt").mockImplementation(
          forbidOarOrLegacy("Live.prompt"),
        );
        // `bloodLaunchFor` is only for custom `acp` fallback — poison it so adapter routing must succeed directly!
        const oarLaunchSpy = vi
          .spyOn(localDaemon, "bloodLaunchFor")
          .mockImplementation(forbidOarOrLegacy("LocalDaemon.bloodLaunchFor"));
        const startResults: BloodSessionStartResult[] = [];
        const origStartSession = sessions.blood.drivers.start.bind(
          sessions.blood.drivers,
        );
        const startSessionSpy = vi
          .spyOn(sessions.blood.drivers, "start")
          .mockImplementation(async (rec, opts) => {
            const res = await origStartSession(rec, opts);
            startResults.push(res);
            return res;
          });

        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });
        const { project } = await client.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: projectDir, name: "ZeroOar" },
        );

        const runFormalChat = async (
          runtime: "codex" | "claude" | "opencode",
          promptText: string,
          expectedText: string,
        ): Promise<void> => {
          const { agent } = await client.call<AgentResults["create"]>(
            "agents",
            "create",
            { name: `Agent-${runtime}`, runtime },
          );
          const { conversation } = await client.call<
            ConversationResults["create"]
          >("conversations", "create", {
            projectId: project.id,
            name: `Chat-${runtime}`,
            agentIds: [agent.id],
          });
          await followTarget(client, `conversations.${conversation.id}`);
          const sent = await client.call<ConversationResults["send"]>(
            "conversations",
            "send",
            { conversationId: conversation.id, text: promptText },
          );
          const replyId = requirePresent(sent.replies[0]?.id, "reply id");
          await until(
            () =>
              timelineOf(client, conversation.id).some(
                (m) => m.id === replyId && m.status === "done",
              ),
            `${runtime} reply done`,
            15_000,
          );
          const doneMsg = requirePresent(
            timelineOf(client, conversation.id).find((m) => m.id === replyId),
            `${runtime} done message`,
          );
          expect(JSON.stringify(doneMsg)).toContain(expectedText);

          // Dispose session between runs so `acp-extensions/agent.mjs`'s fixed `"native"`
          // sessionId does not collide across codex and claude in the same broker.
          const sessionId = String(
            requirePresent(
              host.store.value(
                "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
                conversation.id,
                agent.id,
              ),
              `${runtime} session id`,
            ),
          );
          const rec = requirePresent(sessions.get(sessionId), `${runtime} rec`);
          await sessions.blood.dispose(rec);
        };

        await runFormalChat("codex", "codex rejected-follow-up", "retried");
        await runFormalChat("claude", "claude rejected-follow-up", "retried");
        await runFormalChat("opencode", "hello-opencode", "hello-opencode");

        // Verify ZERO legacy fallback launches and ALL 3 ran on Blood ACP!
        expect(oarLaunchSpy).not.toHaveBeenCalled();
        expect(startSessionSpy).toHaveBeenCalledTimes(3);
        for (const call of startSessionSpy.mock.calls) {
          const opts = call[1];
          expect(opts.driverProtocol).toBe("acp");
        }
        expect(startResults.map((r) => r.driverKind)).toEqual([
          "acp",
          "acp",
          "acp",
        ]);
        expect(
          startResults.every((r) => r.childPid !== null && r.childPid > 0),
        ).toBe(true);
        expect(startResults[0]?.nativeId).toBe("native");
        expect(startResults[1]?.nativeId).toBe("native");
      },
      45_000,
    );

    it("isolates the version probe as well as startup in auto and forced ACP mode", async () => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-probe-"));
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });
      writeWrapperCli(dir, "codex", "codex 0.114.0");
      writeFileSync(
        join(dir, "acp-extension-codex"),
        `#!/bin/sh
[ "$1" = --version ] && [ "$CODEX_HOME" = "$EXPECTED_PROFILE" ] && [ -z "$OPENAI_API_KEY" ] || exit 1
echo "acp-extension-codex 1.12.0"
`,
        { mode: 0o755 },
      );
      for (const mode of ["auto", "acp"] as const) {
        const launch = await resolveHostBloodAdapterLaunch("codex", {
          profileHome: dir,
          config: {
            mode,
            env: {
              PATH: dir,
              EXPECTED_PROFILE: dir,
              OPENAI_API_KEY: "host-only",
            },
          },
        });
        expect(launch?.hasProfileEnv).toBe(true);
      }
    });

    bloodTest(
      "account switching (profileId A -> B) isolates CODEX_HOME & CLAUDE_CONFIG_DIR through Blood ACP with zero credential bleed, and Leader restricted: true enforces yuki-only MCP + fails closed when unverified",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "yuki-w6-iso-leader-"));
        const binDir = join(dir, "bin");
        const workDir = join(dir, "work");
        const dataDir = join(dir, "data");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(workDir, { recursive: true });
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });

        const envEchoAgent = writeEnvEchoAcpAgent(dir);
        writeWrapperCli(
          binDir,
          "acp-extension-codex",
          "acp-extension-codex 1.12.0",
          { command: process.execPath, args: [envEchoAgent] },
        );
        writeWrapperCli(binDir, "codex", "codex 0.114.0");
        writeWrapperCli(
          binDir,
          "acp-extension-claude",
          "acp-extension-claude 0.79.0",
          { command: process.execPath, args: [envEchoAgent] },
        );
        writeWrapperCli(binDir, "claude", "claude 2.1.0");

        const poisonedAmbientEnv: NodeJS.ProcessEnv = {
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          OPENAI_API_KEY: "sk-proj-must-never-bleed",
          ANTHROPIC_API_KEY: "sk-ant-must-never-bleed",
          CLAUDE_CODE_OAUTH_TOKEN: "oauth-must-never-bleed",
          LD_PRELOAD: "/tmp/should-be-scrubbed.so",
        };

        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          taskRuns: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            loginShell: false,
            root: join(dir, "broker"),
            runtimeAdapters: {
              mode: "acp",
              env: poisonedAmbientEnv,
              startTimeoutMs: 5000,
            },
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true);
          await host.stop();
        });

        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });

        const createProfile = async (
          runtime: "codex" | "claude",
          label: string,
        ): Promise<{ id: string; home: string }> => {
          const created = await client.call<RuntimeProfileResults["create"]>(
            "runtimeProfiles",
            "create",
            { runtime, label },
          );
          return {
            id: created.profile.id,
            home: join(
              dataDir,
              "agent-profiles",
              runtime,
              created.profile.id,
              "home",
            ),
          };
        };

        const codexA = await createProfile("codex", "Codex-A");
        const codexB = await createProfile("codex", "Codex-B");
        const claudeA = await createProfile("claude", "Claude-A");
        const claudeB = await createProfile("claude", "Claude-B");

        const localDaemon = requirePresent(host.localDaemon, "localDaemon");

        const probeChildEnvViaBloodAcp = async (
          runtime: "codex" | "claude",
          profileHome: string,
          opts?: {
            readonly restricted?: boolean;
            readonly leaderEnforcement?: "unverified" | "verified";
          },
        ): Promise<Record<string, unknown>> => {
          const resolved = requirePresent(
            await localDaemon.resolveBloodLaunch(
              { id: `probe-${runtime}`, runtime, model: null },
              { machineId: null, model: null },
              {
                profileHome,
                restricted: opts?.restricted,
                leaderEnforcement: opts?.leaderEnforcement,
              },
            ),
            `${runtime} adapter launch`,
          );
          expect(resolved.driverProtocol).toBe("acp");
          expect(resolved.hasProfileEnv).toBe(true);
          const runner = new AcpRunClient(bloodServerBin);
          cleanups.push(async () => {
            await runner.shutdown();
          });
          const opened = await runner.call("driver.open", {
            hostId: `iso-${runtime}-${Date.now()}`,
            runtimeId: runtime,
            cwd: workDir,
            command: resolved.acpCommand,
            args: [...(resolved.acpArgs ?? [])],
            hasProfileEnv: resolved.hasProfileEnv,
            envPairs: [...(resolved.envPairs ?? [])],
            restricted: resolved.restricted === true,
          });
          expect(opened.error).toBeUndefined();
          const nativeId =
            typeof opened.result?.nativeId === "string"
              ? opened.result.nativeId
              : "";
          expect(nativeId).not.toBe("");
          const prompted = await runner.call("driver.prompt", {
            sessionId: nativeId,
            turnId: "turn-env-check",
            text: "inspect-env",
          });
          expect(prompted.error).toBeUndefined();
          const chunk = await runner.waitForEvent(
            (ev) => ev.payload.kind === "text_delta",
          );
          await runner.shutdown();
          const text =
            typeof chunk.payload.text === "string" ? chunk.payload.text : "";
          const parsed: unknown = JSON.parse(text);
          if (!isRecord(parsed)) {
            throw new Error(`Expected JSON object from env echo, got: ${text}`);
          }
          return parsed;
        };

        // Account switching A -> B for Codex: exact CODEX_HOME isolation, zero credential bleed!
        const codexEnvA = await probeChildEnvViaBloodAcp("codex", codexA.home);
        const codexEnvB = await probeChildEnvViaBloodAcp("codex", codexB.home);
        expect(codexEnvA.CODEX_HOME).toBe(codexA.home);
        expect(codexEnvB.CODEX_HOME).toBe(codexB.home);
        expect(codexEnvA.CODEX_HOME).not.toBe(codexEnvB.CODEX_HOME);
        for (const snap of [codexEnvA, codexEnvB]) {
          expect(snap.CLAUDE_CONFIG_DIR).toBeNull();
          expect(snap.OPENAI_API_KEY).toBeNull();
          expect(snap.ANTHROPIC_API_KEY).toBeNull();
          expect(snap.CLAUDE_CODE_OAUTH_TOKEN).toBeNull();
          expect(snap.LD_PRELOAD).toBeNull();
        }

        // Account switching A -> B for Claude: exact CLAUDE_CONFIG_DIR isolation, zero credential bleed!
        const claudeEnvA = await probeChildEnvViaBloodAcp(
          "claude",
          claudeA.home,
        );
        const claudeEnvB = await probeChildEnvViaBloodAcp(
          "claude",
          claudeB.home,
        );
        expect(claudeEnvA.CLAUDE_CONFIG_DIR).toBe(claudeA.home);
        expect(claudeEnvB.CLAUDE_CONFIG_DIR).toBe(claudeB.home);
        expect(claudeEnvA.CLAUDE_CONFIG_DIR).not.toBe(
          claudeEnvB.CLAUDE_CONFIG_DIR,
        );
        for (const snap of [claudeEnvA, claudeEnvB]) {
          expect(snap.CODEX_HOME).toBeNull();
          expect(snap.OPENAI_API_KEY).toBeNull();
          expect(snap.ANTHROPIC_API_KEY).toBeNull();
          expect(snap.CLAUDE_CODE_OAUTH_TOKEN).toBeNull();
          expect(snap.LD_PRELOAD).toBeNull();
        }

        // Leader `restricted: true` FAILS CLOSED when unverified (never opens unrestricted, never falls back to OAR!).
        const oarLaunchSpy = vi
          .spyOn(localDaemon, "bloodLaunchFor")
          .mockImplementation(
            forbidOarOrLegacy("bloodLaunchFor on unverified leader"),
          );
        await expect(
          localDaemon.resolveBloodLaunch(
            { id: "leader-unverified", runtime: "codex", model: null },
            { machineId: null, model: null },
            { profileHome: codexA.home, restricted: true },
          ),
        ).rejects.toMatchObject({
          name: "AdapterDependencyError",
          code: "leader_unsupported",
          fallbackToOar: false,
        });
        expect(oarLaunchSpy).not.toHaveBeenCalled();

        // Verified Leader launch injects YUKI_LEADER=1 + YUKI_CODEX_SANDBOX=read-only into child process
        // while keeping isolated CODEX_HOME and strictly filtering MCP servers to `"yuki"` alone!
        const leaderEnv = await probeChildEnvViaBloodAcp("codex", codexA.home, {
          restricted: true,
          leaderEnforcement: "verified",
        });
        expect(leaderEnv.CODEX_HOME).toBe(codexA.home);
        expect(leaderEnv[LEADER_ENV_MARKER]).toBe("1");
        expect(leaderEnv.YUKI_CODEX_SANDBOX).toBe("read-only");
        expect(leaderEnv.OPENAI_API_KEY).toBeNull();
        expect(
          filterLeaderAdapterMcpServers([
            { name: "yuki" },
            { name: "yuki-browser" },
            { name: "filesystem" },
          ]),
        ).toEqual([{ name: "yuki" }]);
      },
      45_000,
    );

    it("missing adapter binary reports exact missing dependency with fallbackToOar: false and never falls back to OAR", async () => {
      const dir = mkdtempSync(join(tmpdir(), "yuki-w6-missing-adapter-"));
      const emptyBinDir = join(dir, "empty-bin");
      mkdirSync(emptyBinDir, { recursive: true });
      cleanups.push(() => {
        rmSync(dir, { recursive: true, force: true });
      });

      const emptyEnv: NodeJS.ProcessEnv = { PATH: emptyBinDir };

      // 1. Direct host adapter routing in strict `"acp"` mode fails closed with exact missing binaries.
      for (const [runtime, expectedMissing] of [
        ["codex", ["acp-extension-codex", "codex"]],
        ["claude", ["acp-extension-claude", "claude"]],
        ["opencode", ["opencode"]],
      ] as const) {
        let caught: unknown = undefined;
        try {
          await resolveHostBloodAdapterLaunch(runtime, {
            config: { mode: "acp", env: emptyEnv },
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(AdapterDependencyError);
        if (!(caught instanceof AdapterDependencyError)) {
          throw new Error("Expected AdapterDependencyError");
        }
        expect(caught.code).toBe("adapter_missing");
        expect(caught.fallbackToOar).toBe(false);
        expect(
          caught.missingDependencies.map((d) => d.expectedExecutable),
        ).toEqual([...expectedMissing]);
      }

      await expect(
        resolveHostBloodAdapterLaunch("codex", {
          config: { env: emptyEnv },
        }),
      ).rejects.toMatchObject({ code: "adapter_missing", runtime: "codex" });

      // 2. Formal `startHost()` with missing adapters NEVER calls `bloodLaunchFor`.
      if (existsSync(bloodServerBin)) {
        const host = await startHost({
          dataDir: join(dir, "data"),
          port: 0,
          timer: false,
          taskRuns: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            loginShell: false,
            root: join(dir, "broker"),
            runtimeAdapters: {
              mode: "acp",
              env: emptyEnv,
            },
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true);
          await host.stop();
        });
        const localDaemon = requirePresent(host.localDaemon, "localDaemon");
        const oarSpy = vi
          .spyOn(localDaemon, "bloodLaunchFor")
          .mockImplementation(
            forbidOarOrLegacy("bloodLaunchFor when adapter missing"),
          );
        await expect(
          localDaemon.resolveBloodLaunch(
            { id: "missing-codex", runtime: "codex", model: null },
            { machineId: null, model: null },
          ),
        ).rejects.toMatchObject({
          name: "AdapterDependencyError",
          code: "adapter_missing",
          fallbackToOar: false,
        });
        expect(oarSpy).not.toHaveBeenCalled();

        // 3. Bare `"acp"` runtime obeys strict fail-closed routing (never returns null or ignores overrides/restricted).
        await expect(
          localDaemon.resolveBloodLaunch(
            { id: "missing-bare-acp", runtime: "acp", model: null },
            { machineId: null, model: null },
          ),
        ).rejects.toMatchObject({
          name: "AdapterDependencyError",
          code: "adapter_missing",
          fallbackToOar: false,
        });
        expect(oarSpy).not.toHaveBeenCalled();
      }

      // 4. Invalid YUKI_RUNTIME_ADAPTERS fails closed instead of silently falling back to "auto".
      expect(() =>
        resolveRuntimeAdapterMode(undefined, {
          YUKI_RUNTIME_ADAPTERS: "bogus",
        }),
      ).toThrow(AdapterDependencyError);

      expect(() =>
        resolveRuntimeAdapterMode(undefined, { YUKI_RUNTIME_ADAPTERS: "oar" }),
      ).toThrow(AdapterDependencyError);

      const cliOnly = await resolveHostBloodAdapterLaunch("claude", {
        restricted: true,
        bloodServerBin: "/trusted/yuki-server",
        config: {
          env: {
            PATH: dir,
            CLAUDE_CODE_EXECUTABLE: process.execPath,
            OPENAI_API_KEY: "foreign",
            NODE_PATH: "unsafe",
          },
        },
      });
      expect(cliOnly?.acpArgs.slice(0, 3)).toEqual([
        "leader-acp",
        "claude",
        process.execPath,
      ]);
      expect(cliOnly?.acpArgs).toContain("--restricted");
      expect(cliOnly?.acpArgs).not.toContain("--dangerously-skip-permissions");
      expect(cliOnly?.envPairs).not.toContain("OPENAI_API_KEY=foreign");
      expect(cliOnly?.envPairs).not.toContain("NODE_PATH=unsafe");

      // 5. Bare `"acp"` with explicit override resolves override AND still rejects restricted: true.
      const overrideBinDir = join(dir, "override-bin");
      mkdirSync(overrideBinDir, { recursive: true });
      const acpPeerBin = writeWrapperCli(
        overrideBinDir,
        "bare-acp-peer",
        "bare-acp-peer 1.0.0",
        { command: process.execPath, args: [mockAcpAgentPath] },
      );
      await expect(
        resolveHostBloodAdapterLaunch("codex", {
          config: {
            mode: "auto",
            env: emptyEnv,
            overrides: { codex: { command: acpPeerBin } },
          },
          restricted: true,
        }),
      ).rejects.toMatchObject({
        code: "leader_unsupported",
        fallbackToOar: false,
      });
      const bareResolved = await resolveHostBloodAdapterLaunch("acp", {
        config: {
          mode: "acp",
          env: emptyEnv,
          overrides: { acp: { command: acpPeerBin, args: ["--stdio"] } },
        },
      });
      expect(bareResolved).toMatchObject({
        driverProtocol: "acp",
        acpCommand: acpPeerBin,
        acpArgs: ["--stdio"],
      });
      await expect(
        resolveHostBloodAdapterLaunch("acp", {
          config: {
            mode: "acp",
            env: emptyEnv,
            overrides: { acp: { command: acpPeerBin } },
          },
          restricted: true,
        }),
      ).rejects.toMatchObject({
        name: "AdapterDependencyError",
        code: "leader_unsupported",
        fallbackToOar: false,
      });
    });

    bloodTest(
      "regression (#501): enforces session.acpEnvV1 fail-closed on broker boundary, survives crash-recovery reattach when adapter CLI is temporarily absent, and skips profile I/O on non-Blood hosts",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "yuki-w6-regressions-"));
        const binDir = join(dir, "bin");
        const emptyBinDir = join(dir, "empty-bin");
        const projectDir = join(dir, "project");
        const dataDir = join(dir, "data");
        const brokerRoot = join(dir, "broker");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(emptyBinDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });

        const envEchoAgent = writeEnvEchoAcpAgent(dir);
        writeWrapperCli(
          binDir,
          "acp-extension-codex",
          "acp-extension-codex 1.12.0",
          { command: process.execPath, args: [envEchoAgent] },
        );
        writeWrapperCli(binDir, "codex", "codex 0.114.0");

        const adapterEnv: NodeJS.ProcessEnv = {
          PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          OPENAI_API_KEY: "sk-must-never-leak-through-broker",
        };

        const host1 = await startHost({
          dataDir,
          port: 0,
          timer: false,
          taskRuns: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            loginShell: false,
            root: brokerRoot,
            runtimeAdapters: {
              mode: "acp",
              env: adapterEnv,
              startTimeoutMs: 5000,
            },
          },
        });
        let host1Stopped = false;
        cleanups.push(async () => {
          if (!host1Stopped) {
            await host1.localDaemon?.stopBroker(true);
            await host1.stop();
          }
        });

        const client = await openPipeClient(host1.port, host1.token);
        cleanups.push(() => {
          client.close();
        });
        const { project } = await client.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: projectDir, name: "Regressions" },
        );
        const { profile } = await client.call<RuntimeProfileResults["create"]>(
          "runtimeProfiles",
          "create",
          { runtime: "codex", label: "Iso-Reg" },
        );
        const { agent: plainAgent } = await client.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "PlainCodex", runtime: "codex" },
        );
        const { conversation } = await client.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "RecoveryChat",
          agentIds: [plainAgent.id],
        });

        // 1. P0 Bug #1: If connected broker lacks `session.acpEnvV1`, BloodDrivers.start
        // MUST reject isolated/envPairs/restricted ACP launches client-side BEFORE calling broker!
        const localDaemon1 = requirePresent(host1.localDaemon, "localDaemon1");
        expect(localDaemon1.supportsBloodRuntime("codex")).toBe(true);
        const sessions1 = host1.product.sessions;
        const plainRec = sessions1.ensure(
          plainAgent,
          conversation.id,
          projectDir,
        );
        const openedPlain = requirePresent(
          await sessions1.ensureBloodSession(plainRec, plainAgent),
          "opened plain blood session",
        );
        expect(openedPlain.nativeId).toBeTruthy();

        const program1 = requirePresent(sessions1.blood.program, "program1");
        const hasAcpEnvV1 = program1.hello.capabilities.includes(
          BLOOD_ACP_ENV_CAPABILITY,
        );
        const profileHome = join(
          dataDir,
          "agent-profiles",
          "codex",
          profile.id,
          "home",
        );
        const isoLaunch = requirePresent(
          await localDaemon1.resolveBloodLaunch(
            { id: "iso-check", runtime: "codex", model: null },
            { machineId: null, model: null },
            { profileHome },
          ),
          "isoLaunch",
        );
        const reqSpy = vi.spyOn(program1, "request");
        const isoRec = { ...plainRec, id: "iso-check-rec", nativeId: null };
        if (!hasAcpEnvV1) {
          await expect(
            sessions1.blood.drivers.start(isoRec, isoLaunch),
          ).rejects.toThrow(/session\.acpEnvV1/u);
          expect(reqSpy).not.toHaveBeenCalled();
        }
        // Even if `session.acpEnvV1` IS advertised, missing hasProfileEnv/envPairs or unverified restricted MUST fail closed!
        const origCaps = program1.hello.capabilities;
        const withAcpEnvCaps = hasAcpEnvV1
          ? origCaps
          : [...origCaps, BLOOD_ACP_ENV_CAPABILITY];
        vi.spyOn(program1, "hello", "get").mockReturnValue({
          ...program1.hello,
          capabilities: withAcpEnvCaps,
        });
        await expect(
          sessions1.blood.drivers.start(isoRec, {
            driverProtocol: "acp",
            acpCommand: isoLaunch.acpCommand,
            acpArgs: isoLaunch.acpArgs,
            profile: { id: profile.id, sharedHostAssets: false },
          }),
        ).rejects.toThrow(/isolated profiles/u);
        await expect(
          sessions1.blood.drivers.start(isoRec, {
            driverProtocol: "acp",
            acpCommand: isoLaunch.acpCommand,
            acpArgs: isoLaunch.acpArgs,
            restricted: true,
          }),
        ).rejects.toThrow(/Leader restrictions/u);
        expect(reqSpy).not.toHaveBeenCalled();
        vi.restoreAllMocks();

        // 2. P1 Bug #3: Stop host keeping detached Blood Broker alive, restart Host with adapter
        // temporarily ABSENT from PATH -> `resumeChat` reattaches to live Blood Broker session
        // cleanly without throwing `AdapterDependencyError`!
        client.close();
        await host1.stop();
        host1Stopped = true;

        const host2 = await startHost({
          dataDir,
          port: 0,
          timer: false,
          taskRuns: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            loginShell: false,
            root: brokerRoot,
            runtimeAdapters: {
              mode: "acp",
              env: { PATH: emptyBinDir },
              startTimeoutMs: 5000,
            },
          },
        });
        cleanups.push(async () => {
          await host2.localDaemon?.stopBroker(true);
          await host2.stop();
        });
        const localDaemon2 = requirePresent(host2.localDaemon, "localDaemon2");
        const resolveSpy = vi.spyOn(localDaemon2, "resolveBloodLaunch");
        const savedRec = requirePresent(
          host2.product.sessions.get(plainRec.id),
          "persisted session after restart",
        );
        const resumed = await host2.product.sessions.resumeChat(
          savedRec,
          plainAgent,
        );
        expect("gone" in resumed).toBe(false);
        expect(resolveSpy).not.toHaveBeenCalled();

        // 3. P1 Bug #4: On a non-Blood (`backend: "node"`) daemon, `ownsBloodSession` is false
        // so `ensureBloodSession` returns `null` immediately without touching profile storage.
        const nodeHost = await startHost({
          dataDir: join(dir, "node-data"),
          port: 0,
          timer: false,
          taskRuns: false,
          localDaemon: {
            backend: "node",
            loginShell: false,
            root: join(dir, "node-broker"),
          },
        });
        cleanups.push(async () => {
          await nodeHost.localDaemon?.stopBroker(true);
          await nodeHost.stop();
        });
        expect(
          nodeHost.localDaemon?.ownsBloodSession({ machineId: null }),
        ).toBe(false);
        const nodeAgent = {
          ...plainAgent,
          machineId: null,
          profileId: "non-existent-profile-must-not-be-queried",
        };
        expect(
          await nodeHost.product.sessions.ensureBloodSession(
            plainRec,
            nodeAgent,
          ),
        ).toBeNull();
      },
      45_000,
    );
  },
);
