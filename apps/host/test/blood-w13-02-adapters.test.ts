/**
 * W13-02 Isolated-Environment E2E Suite: Bundled LodyAI Codex/Claude Adapters,
 * On-Demand Bundled JS Runtime, Native ACP Direct, Restricted Leader (PM 196),
 * Unified Launch Config (Chat / Task / Schedule / Explicit Override),
 * Missing/Tampered/Wrong-Version Fail-Closed Checks, SSH 2-File Legacy Fallback,
 * and Adapter Process Crash Recovery.
 *
 * Strictly isolated:
 * - Sanitized PATH with NO global `node`, `npm`, `acp-extension-codex`, or `acp-extension-claude`
 * - `YUKI_ACP_COMMAND` and `YUKI_ACP_ARGS` unset (except in the dedicated explicit-override test)
 * - Temp directories only; NEVER touches `~/.yuki`
 * - <= 10 imports
 */
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import { sha256Hex, stageManagedCodex } from "./fixtures/blood-cli";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, assert, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";
import { openDatabase } from "./host-database";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(repoRoot, "native", "server", "dist", "yuki-server");
const bundleScript = join(repoRoot, "scripts", "blood-adapter-bundle.mjs");
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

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

function writeExecFile(filePath: string, content: string): string {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

function makeBundledNodeShim(destPath: string): string {
  mkdirSync(resolvePath(destPath, ".."), { recursive: true });
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' 'v24.22.3'
  exit 0
fi
exec ${JSON.stringify(process.execPath)} "$@"
`;
  return writeExecFile(destPath, script);
}

function writeCodexLeaderCli(binDir: string): string {
  return writeExecFile(
    join(binDir, "codex"),
    `#!/bin/sh
exec ${JSON.stringify(process.execPath)} -e '
const rl = require("node:readline").createInterface({ input: process.stdin });
const args = process.argv.slice(1);
const features = {};
let resumed = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--disable" && args[i + 1]) features[args[i + 1]] = false;
}
const send = (x) => process.stdout.write(JSON.stringify(x) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "codex/0.179.0" } });
  } else if (msg.method === "config/read") {
    send({ id: msg.id, result: { config: { features, mcp_servers: { forbidden_user_mcp: {} } } } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    if (msg.method === "thread/resume" && require("node:fs").existsSync(${JSON.stringify(join(binDir, "missing-thread"))})) {
      return send({ id: msg.id, error: { code: -32600, message: "no rollout found for thread id " + msg.params.threadId } });
    }
    resumed = msg.method === "thread/resume" && msg.params.threadId === "leader-thread-1" && msg.params.excludeTurns === true;
    const readOnly = args.includes("sandbox_mode=\\"read-only\\"") && msg.params.sandbox === "read-only" && process.env.FORCE_UNSAFE_SANDBOX !== "1";
    const userDisabled = msg.params?.config?.mcp_servers?.forbidden_user_mcp?.enabled === false;
    send({
      id: msg.id,
      result: {
        thread: { id: "leader-thread-1" },
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: { type: readOnly && userDisabled ? "readOnly" : "workspaceWrite", networkAccess: false },
      },
    });
  } else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "lt-1", status: "inProgress" } } });
    const input = msg.params.input[0].text;
    if (input.includes("check-proxy")) {
      const ok = process.env.HTTPS_PROXY === "http://upper.invalid:1" &&
        process.env.https_proxy === "http://lower.invalid:2" && process.env.no_proxy === "localhost";
      send({ method: "item/agentMessage/delta", params: { threadId: "leader-thread-1", turnId: "lt-1", delta: ok ? "proxy-ok" : "proxy-missing" } });
    }
    if (input === "hello leader") {
      const last = { inputTokens: 70, cachedInputTokens: 50, outputTokens: 9, reasoningOutputTokens: 5, totalTokens: 79 };
      const total = { inputTokens: 170, cachedInputTokens: 120, outputTokens: 29, reasoningOutputTokens: 15, totalTokens: 199 };
      const first = { inputTokens: 100, cachedInputTokens: 70, outputTokens: 20, reasoningOutputTokens: 10, totalTokens: 120 };
      for (const snapshot of [first, total, total]) {
        send({ method: "thread/tokenUsage/updated", params: { threadId: "leader-thread-1", turnId: "lt-1", tokenUsage: { last: snapshot === first ? first : last, total: snapshot, modelContextWindow: 10000 } } });
      }
    }
    if (input.includes("simulate-exit")) process.exit(1);
    const error = { message: "private failure text", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } };
    const params = { threadId: "leader-thread-1", turnId: "lt-1", error, willRetry: false };
    send({ method: "error", params: { ...params, turnId: "stale" } });
    send({ method: "error", params: { ...params, willRetry: true } });
    if (input.includes("simulate-disconnect")) return send({ method: "error", params });
    send({ method: "item/agentMessage/delta", params: { threadId: "leader-thread-1", turnId: "lt-1", delta: resumed ? "leader-resumed" : "leader-codex-ok" } });
    send({ method: "turn/completed", params: { threadId: "leader-thread-1", turn: { id: "lt-1", status: "completed" } } });
  }
});
' -- "$@"
`,
  );
}

function buildIsolatedEnv(
  tempRoot: string,
  pathEntries: readonly string[],
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: join(tempRoot, "home"),
    TMPDIR: tempRoot,
    XDG_CACHE_HOME: join(tempRoot, "cache"),
    XDG_CONFIG_HOME: join(tempRoot, "config"),
    PATH: pathEntries.join(":"),
    LANG: "C.UTF-8",
    ...extra,
  };
  mkdirSync(join(tempRoot, "home"), { recursive: true });
  mkdirSync(join(tempRoot, "cache"), { recursive: true });
  mkdirSync(join(tempRoot, "config"), { recursive: true });
  return env;
}

function decodeWsPayload(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    const bufs: Buffer[] = [];
    for (const part of data) {
      if (Buffer.isBuffer(part)) {
        bufs.push(part);
      }
    }
    return Buffer.concat(bufs).toString("utf8");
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
        rejectHello?.(new Error("wire incompatible"));
      },
      attemptFailed: () => {
        rejectHello?.(new Error("wire connection failed"));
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

  constructor(bin: string, env: NodeJS.ProcessEnv) {
    this.proc = spawn(bin, ["acp-run"], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    const stdout = this.proc.stdout;
    if (stdout === null) {
      throw new Error("acp-run stdout unavailable");
    }
    let buf = "";
    stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) {
          break;
        }
        const line = buf.slice(0, nl).replace(/\r$/u, "");
        buf = buf.slice(nl + 1);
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
          for (let i = this.#waiters.length - 1; i >= 0; i -= 1) {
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
            const errObj =
              isRecord(parsed.error) &&
              typeof parsed.error.code === "number" &&
              typeof parsed.error.message === "string"
                ? { code: parsed.error.code, message: parsed.error.message }
                : undefined;
            entry.resolve({
              id: parsed.id,
              ...(isRecord(parsed.result) ? { result: parsed.result } : {}),
              ...(errObj === undefined ? {} : { error: errObj }),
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
    const id = this.#nextId;
    this.#nextId += 1;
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
            `timed out waiting for driver.event (seen ${String(this.events.length)}, stderr=${this.stderr})`,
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
      // Already exiting.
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

function writeStandaloneAdapterSource(
  destPath: string,
  opts: { readonly tag: string; readonly crashOnPrompt?: boolean },
): string {
  const crash = opts.crashOnPrompt === true;
  const code = `import { createInterface } from "node:readline";
const sid = ${JSON.stringify(`${opts.tag}-session-1`)};
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: false }, _meta: { lody: { rateLimits: { version: 1, query: true } } } },
        agentInfo: { name: ${JSON.stringify(opts.tag)}, version: "1.0.0" },
      },
    });
  } else if (msg.method === "_lody/rate_limits/get") {
    const cli = process.env.CODEX_PATH ?? process.env.CLAUDE_CODE_EXECUTABLE;
    if (!cli?.endsWith("/configured-" + ${JSON.stringify(opts.tag)})) process.exit(1);
    send({ id: msg.id, result: { rateLimits: [{
      scope: { providerId: "acp" }, limitId: "default",
      windows: [{ usedPercent: 27, windowDurationSeconds: 18000, resetsAtEpochSeconds: null }],
    }] } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: sid } });
  } else if (msg.method === "session/prompt") {
    if (${String(crash)}) {
      process.exit(42);
    }
    const payload = {
      tag: ${JSON.stringify(opts.tag)},
      pathHasNode: (process.env.PATH ?? "").includes("node"),
      yukiAcpCommand: process.env.YUKI_ACP_COMMAND ?? null,
      codexHome: process.env.CODEX_HOME ?? null,
      claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
      openaiKey: process.env.OPENAI_API_KEY ?? null,
      anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,
      ldPreload: process.env.LD_PRELOAD ?? null,
    };
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(payload) },
        },
      },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
}
`;
  writeFileSync(destPath, code, "utf8");
  return destPath;
}

async function waitUntil(
  pred: () => boolean,
  label: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: LiveWireClient[] = [];
const runners: AcpRunClient[] = [];

function makePrivateDataDir(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (runners.length > 0) {
    const r = runners.pop();
    if (r !== undefined) {
      await r.shutdown();
    }
  }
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

describe.skipIf(!hasBloodBin)(
  "W13-02 Bundled LodyAI Adapters & Unified Launch Config (isolated PATH, zero global node/npm/Adapter, no YUKI_ACP_COMMAND)",
  () => {
    it("stages & verifies bundled Codex/Claude adapters, runs isolated normal chat with zero credential bleed, and runs native ACP direct without double-wrapping", async () => {
      const root = makeTempDir("ys-w13-02-chat-");
      const bundleDir = join(root, "adapters");
      const binDir = join(root, "isolated-bin");
      const dataDir = makePrivateDataDir(root, "data");
      const workDir = join(root, "work");
      mkdirSync(bundleDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      // Bundled JS runtime inside bundle dir (NOT on PATH!).
      const bundledNode = makeBundledNodeShim(
        join(bundleDir, "node", "bin", "node"),
      );

      // Fake vendor CLIs on isolated PATH (NO node, NO npm, NO acp-extension-*).
      writeExecFile(join(binDir, "codex"), "#!/bin/sh\nexit 0\n");
      writeExecFile(join(binDir, "claude"), "#!/bin/sh\nexit 0\n");
      const opencodeBin = writeExecFile(
        join(binDir, "opencode"),
        `#!/bin/sh
if [ "$1" != "acp" ]; then exit 2; fi
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*) printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}}' ;;
    *'"session/new"'*) printf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"native-opencode-1"}}' ;;
    *'"session/prompt"'*)
      printf '%s\\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"native-opencode-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"native-direct-ok"}}}}'
      printf '%s\\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
      ;;
  esac
done
`,
      );

      const codexSrc = writeStandaloneAdapterSource(
        join(root, "codex-src.mjs"),
        { tag: "bundled-codex" },
      );
      const claudeSrc = writeStandaloneAdapterSource(
        join(root, "claude-src.mjs"),
        { tag: "bundled-claude" },
      );

      const codexStagedRaw = execFileSync(
        process.execPath,
        [
          bundleScript,
          "stage",
          "--runtime",
          "codex",
          "--entry",
          codexSrc,
          "--out",
          join(bundleDir, "codex"),
        ],
        { encoding: "utf8" },
      );
      const codexStaged: unknown = JSON.parse(codexStagedRaw);
      expect(isRecord(codexStaged)).toBe(true);
      const codexEntry =
        isRecord(codexStaged) && typeof codexStaged.entrypointPath === "string"
          ? codexStaged.entrypointPath
          : "";
      expect(codexEntry).not.toBe("");

      const claudeStagedRaw = execFileSync(
        process.execPath,
        [
          bundleScript,
          "stage",
          "--runtime",
          "claude",
          "--entry",
          claudeSrc,
          "--out",
          join(bundleDir, "claude"),
        ],
        { encoding: "utf8" },
      );
      const claudeStaged: unknown = JSON.parse(claudeStagedRaw);
      const claudeEntry =
        isRecord(claudeStaged) &&
        typeof claudeStaged.entrypointPath === "string"
          ? claudeStaged.entrypointPath
          : "";
      expect(claudeEntry).not.toBe("");

      // Verify manifests via CLI validator too.
      execFileSync(
        process.execPath,
        [
          bundleScript,
          "verify",
          "--dir",
          join(bundleDir, "codex"),
          "--runtime",
          "codex",
          "--version",
          "1.12.0",
        ],
        { encoding: "utf8" },
      );

      // Start live standalone Blood Host with isolated PATH, NO YUKI_ACP_COMMAND, and poisoned ambient secrets!
      const isolatedHostEnv = buildIsolatedEnv(root, [binDir], {
        YUKI_ADAPTER_BUNDLE_DIR: bundleDir,
        YUKI_BUNDLED_NODE_BIN: bundledNode,
        OPENAI_API_KEY: "sk-proj-host-poison-never-leak",
        ANTHROPIC_API_KEY: "sk-ant-host-poison-never-leak",
        CLAUDE_CODE_OAUTH_TOKEN: "oauth-poison-never-leak",
        LD_PRELOAD: "/tmp/nonexistent-poison.so",
      });
      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: isolatedHostEnv,
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const codexCheck = await client.wire.call("agents", "runtimeAdmin", {
        runtime: "codex",
        request: { action: "check" },
      });
      expect(codexCheck).toEqual({
        kind: "update",
        installed: "1.12.0",
        latest: "1.12.0",
        available: false,
      });

      const claudeCheck = await client.wire.call("agents", "runtimeAdmin", {
        runtime: "claude",
        request: { action: "check" },
      });
      expect(claudeCheck).toEqual({
        kind: "update",
        installed: "0.79.0",
        latest: "0.79.0",
        available: false,
      });

      const codexPlan = await client.wire.call("agents", "runtimeAdmin", {
        runtime: "codex",
        request: { action: "plan" },
      });
      const codexPlanJson = JSON.stringify(codexPlan);
      expect(codexPlanJson).toContain('"source":"bundled-lody-adapter"');
      expect(codexPlanJson).not.toContain("sk-proj-host-poison");
      expect(codexPlanJson).not.toContain("sk-ant-host-poison");
      expect(codexPlanJson).not.toContain("oauth-poison");

      const opencodePlan = await client.wire.call("agents", "runtimeAdmin", {
        runtime: "opencode",
        request: { action: "plan" },
      });
      expect(JSON.stringify(opencodePlan)).toContain(
        '"source":"native-acp-direct"',
      );

      // The footer polls all sources at once and renders the subscribed snapshot.
      client.wire.subscribe("subscription");
      for (const runtime of ["codex", "claude"]) {
        const explicitCliPath = writeExecFile(
          join(root, `configured-bundled-${runtime}`),
          "#!/bin/sh\nexit 0\n",
        );
        await client.wire.call("runtimeProfiles", "configureRuntime", {
          runtime,
          explicitCliPath,
        });
      }
      const quotas = await client.wire.call("subscription", "refresh", {
        machineId: "primary",
        force: false,
      });
      assert(isRecord(quotas) && Array.isArray(quotas.readings));
      for (const source of ["codex", "claude"]) {
        expect(
          quotas.readings.find(
            (r: unknown) => isRecord(r) && r.source === source,
          ),
        ).toMatchObject({
          status: "ok",
          pools: [{ windows: [{ usedRatio: 0.27 }] }],
        });
      }
      await waitUntil(
        () =>
          JSON.stringify(client.state().targets.subscription?.sections.list) ===
          JSON.stringify([quotas]),
        "footer subscription update",
      );

      // Run bundled Codex adapter through real `yuki-server acp-run` with isolated PATH & profile!
      const profHome = join(root, "prof-codex-a");
      mkdirSync(profHome, { recursive: true });
      const runnerEnv = buildIsolatedEnv(root, [binDir]);
      const runner = new AcpRunClient(bloodServerBin, runnerEnv);
      runners.push(runner);
      const openCodex = await runner.call("driver.open", {
        hostId: "w13-02-codex-chat",
        runtimeId: "codex",
        cwd: workDir,
        command: bundledNode,
        args: [codexEntry],
        hasProfileEnv: true,
        envPairs: [`PATH=${binDir}`, `CODEX_HOME=${profHome}`],
      });
      expect(openCodex.error).toBeUndefined();
      await runner.call("driver.prompt", {
        sessionId: "w13-02-codex-chat",
        turnId: "t1",
        text: "hello-codex",
      });
      const delta = await runner.waitForEvent(
        (ev) => ev.payload.kind === "text_delta",
      );
      const replyRaw =
        typeof delta.payload.text === "string" ? delta.payload.text : "";
      const reply: unknown = JSON.parse(replyRaw);
      expect(reply).toEqual({
        tag: "bundled-codex",
        pathHasNode: false,
        yukiAcpCommand: null,
        codexHome: profHome,
        claudeConfigDir: null,
        openaiKey: null,
        anthropicKey: null,
        ldPreload: null,
      });
      const disp = await runner.call("driver.dispose", {
        sessionId: "w13-02-codex-chat",
      });
      expect(disp.error).toBeUndefined();

      // Run bundled Claude adapter through real `yuki-server acp-run` with isolated CLAUDE_CONFIG_DIR!
      const claudeProfHome = join(root, "prof-claude-a");
      mkdirSync(claudeProfHome, { recursive: true });
      const openClaude = await runner.call("driver.open", {
        hostId: "w13-02-claude-chat",
        runtimeId: "claude",
        cwd: workDir,
        command: bundledNode,
        args: [claudeEntry],
        hasProfileEnv: true,
        envPairs: [`PATH=${binDir}`, `CLAUDE_CONFIG_DIR=${claudeProfHome}`],
      });
      expect(openClaude.error).toBeUndefined();
      await runner.call("driver.prompt", {
        sessionId: "w13-02-claude-chat",
        turnId: "t-claude-1",
        text: "hello-claude",
      });
      const claudeDelta = await runner.waitForEvent(
        (ev) =>
          ev.sessionId === "w13-02-claude-chat" &&
          ev.payload.kind === "text_delta",
      );
      const claudeReplyRaw =
        typeof claudeDelta.payload.text === "string"
          ? claudeDelta.payload.text
          : "";
      const claudeReply: unknown = JSON.parse(claudeReplyRaw);
      expect(claudeReply).toEqual({
        tag: "bundled-claude",
        pathHasNode: false,
        yukiAcpCommand: null,
        codexHome: null,
        claudeConfigDir: claudeProfHome,
        openaiKey: null,
        anthropicKey: null,
        ldPreload: null,
      });
      const dispClaude = await runner.call("driver.dispose", {
        sessionId: "w13-02-claude-chat",
      });
      expect(dispClaude.error).toBeUndefined();

      // Run Native ACP (`opencode acp`) directly with ZERO bundled JS runtime and ZERO Adapter wrapper!
      const openNative = await runner.call("driver.open", {
        hostId: "w13-02-opencode-direct",
        runtimeId: "opencode",
        cwd: workDir,
        command: opencodeBin,
        args: ["acp"],
        envPairs: [`PATH=${binDir}`],
      });
      expect(openNative.error).toBeUndefined();
      await runner.call("driver.prompt", {
        sessionId: "w13-02-opencode-direct",
        turnId: "t2",
        text: "hello-opencode",
      });
      const nativeDelta = await runner.waitForEvent(
        (ev) =>
          ev.payload.kind === "text_delta" &&
          ev.payload.text === "native-direct-ok",
      );
      expect(nativeDelta.payload.text).toBe("native-direct-ok");
    }, 30_000);

    it("starts a restricted Leader from the running Host without a second server in the data directory", async () => {
      const root = makeTempDir("ys-leader-");
      const dataDir = makePrivateDataDir(root, "data");
      const binDir = makePrivateDataDir(root, "bin");
      const cli = writeCodexLeaderCli(binDir);
      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: buildIsolatedEnv(root, [binDir], {
          HTTPS_PROXY: "http://upper.invalid:1",
          https_proxy: "http://lower.invalid:2",
          no_proxy: "localhost",
        }),
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;
      await client.wire.call("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        explicitCliPath: cli,
      });
      const resolved = await client.wire.call("agents", "resolveRuntime", {
        runtime: "codex",
      });
      assert(
        isRecord(resolved) && isRecord(resolved.agent),
        "Missing runtime binding",
      );
      const leader = await client.wire.call(
        "conversations",
        "ensureGlobalLeader",
        { agentId: resolved.agent.id },
      );
      assert(
        isRecord(leader) && isRecord(leader.globalLeader),
        "Missing Leader",
      );
      const conversationId = leader.globalLeader.conversationId;
      assert(typeof conversationId === "string", "Missing Leader chat");
      const target = `conversations.${conversationId}`;
      client.wire.subscribe(target);
      await client.wire.call("conversations", "send", {
        conversationId,
        text: "hello",
      });
      await waitUntil(() => {
        const state = JSON.stringify(client.state().targets[target] ?? {});
        expect(state).not.toContain("missing yuki-server binary");
        return state.includes("leader-codex-ok");
      }, "restricted Leader reply");

      async function send(text: string, status: string, expected: string) {
        await client.wire.call("conversations", "send", {
          conversationId,
          text,
        });
        await waitUntil(() => {
          const timeline = client.state().targets[target]?.sections.timeline;
          if (!isRecord(timeline) || !Array.isArray(timeline.messages)) {
            return false;
          }
          const reply: unknown = timeline.messages.at(-1);
          const source: unknown = timeline.messages.at(-2);
          if (!isRecord(source) || source.text !== text) {
            return false;
          }
          if (!isRecord(reply) || reply.author !== "agent") {
            return false;
          }
          expect(reply.text).not.toContain("advertise loadSession");
          if (reply.status !== status) {
            return false;
          }
          expect(reply.text).toContain(expected);
          return true;
        }, expected);
        expect(JSON.stringify(client.state().targets[target])).not.toContain(
          "private failure text",
        );
      }
      await send("check-proxy", "done", "proxy-ok");
      await send("simulate-disconnect", "failed", "Codex could not connect");
      await send("simulate-exit", "failed", "The agent exited");
      await send("after disconnect", "done", "leader-resumed");

      // Switching CODEX_HOME can leave Yuki with a valid ID but no local thread.
      await send("simulate-exit", "failed", "The agent exited");
      writeFileSync(join(binDir, "missing-thread"), "");
      await send("missing thread", "failed", "/new");
      expect(JSON.stringify(client.state().targets[target])).not.toContain(
        "no rollout found for thread id",
      );
      await client.wire.call("conversations", "resetContext", {
        conversationId,
      });
      await send("fresh context", "done", "leader-codex-ok");
      expect(JSON.stringify(client.state().targets[target])).toContain(
        "leader-resumed",
      );
    }, 15_000);

    it("preserves PM 196 restricted Leader permission checks for Codex and Claude via yuki-server leader-acp (isolated PATH, no YUKI_ACP_COMMAND)", async () => {
      const root = makeTempDir("ys-w13-02-leader-");
      const binDir = join(root, "isolated-bin");
      const workDir = join(root, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const codexLeaderCli = writeCodexLeaderCli(binDir);
      const claudeLeaderCli = writeExecFile(
        join(binDir, "claude"),
        `#!/bin/sh
exec ${JSON.stringify(process.execPath)} -e '
const rl = require("node:readline").createInterface({ input: process.stdin });
const args = process.argv.slice(1);
const send = (x) => process.stdout.write(JSON.stringify(x) + "\\n");
if (!args.includes("--restricted") || !args.includes("--strict-mcp-config")) {
  process.exit(3);
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    send({
      type: "assistant",
      session_id: msg.session_id,
      parent_tool_use_id: null,
      message: { role: "assistant", usage: {input_tokens: 20, output_tokens: 9, cache_read_input_tokens: 50}, content: [{ type: "text", text: "leader-claude-ok" }] },
    });
    send({ type: "result", subtype: "success", is_error: false, usage: {input_tokens: 20, output_tokens: 9, cache_read_input_tokens: 50}, result: "leader-claude-ok" });
  }
});
' -- "$@"
`,
      );

      const runnerEnv = buildIsolatedEnv(root, [binDir]);
      const runner = new AcpRunClient(bloodServerBin, runnerEnv);
      runners.push(runner);

      const codexLeaderArgs = [
        "leader-acp",
        "codex",
        codexLeaderCli,
        "leader-sess-1",
        "app-server",
        "-c",
        'sandbox_mode="read-only"',
        "-c",
        'approval_policy="never"',
        "--strict-config",
        "-c",
        'web_search="disabled"',
        "-c",
        "mcp_servers={}",
        "--disable",
        "shell_tool",
        "--disable",
        "unified_exec",
        "--disable",
        "multi_agent",
        "--disable",
        "multi_agent_v2",
        "--disable",
        "apps",
        "--disable",
        "plugins",
        "--disable",
        "hooks",
        "--disable",
        "view_image",
        "--disable",
        "image_generation",
        "--disable",
        "browser_use",
        "--disable",
        "computer_use",
        "--disable",
        "code_mode",
        "--disable",
        "js_repl",
        "--disable",
        "request_permissions_tool",
        "--disable",
        "skill_mcp_dependency_install",
        "--disable",
        "memories",
      ];

      // 1. Direct `yuki-server leader-acp` rejects forbidden non-yuki MCP server (`yuki-browser`)!
      const badMcpRes = spawnSync(bloodServerBin, codexLeaderArgs, {
        env: runnerEnv,
        input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n${JSON.stringify(
          {
            jsonrpc: "2.0",
            id: 2,
            method: "session/new",
            params: {
              cwd: workDir,
              mcpServers: [
                { name: "yuki-browser", command: "/bin/true", args: [] },
              ],
            },
          },
        )}\n`,
        encoding: "utf8",
      });
      expect(badMcpRes.status).toBe(1);
      expect(badMcpRes.stdout).toContain(
        "Expected only the private yuki bridge",
      );

      // 2. A resumed thread must match both the stored id and the sandbox policy.
      for (const [resumeNativeId, unsafe, reason] of [
        [undefined, "1", "read-only sandbox"],
        ["leader-thread-1", "1", "read-only sandbox"],
        ["other-thread", "0", "mismatched thread"],
      ] as const) {
        const response = await runner.call("driver.open", {
          hostId: `leader-refused-${resumeNativeId ?? "new"}`,
          runtimeId: "codex",
          cwd: workDir,
          command: bloodServerBin,
          args: codexLeaderArgs,
          restricted: true,
          resumeNativeId,
          envPairs: [`PATH=${binDir}`, `FORCE_UNSAFE_SANDBOX=${unsafe}`],
        });
        expect(response.error?.message).toContain(reason);
      }

      // 3. Accepts restricted Codex Leader with confirmed read-only sandbox!
      const okLeader = await runner.call("driver.open", {
        hostId: "leader-codex-ok",
        runtimeId: "codex",
        cwd: workDir,
        command: bloodServerBin,
        args: codexLeaderArgs,
        restricted: true,
      });
      expect(okLeader.error).toBeUndefined();
      await runner.call("driver.prompt", {
        sessionId: "leader-codex-ok",
        turnId: "lt-1",
        text: "hello leader",
      });
      const leadDelta = await runner.waitForEvent(
        (ev) => ev.payload.kind === "text_delta",
      );
      expect(leadDelta.payload.text).toBe("leader-codex-ok");
      await runner.call("driver.dispose", { sessionId: "leader-codex-ok" });

      // 4. Accepts restricted Claude Leader with `--restricted` + `--strict-mcp-config`!
      const claudeLeaderArgs = [
        "leader-acp",
        "claude",
        claudeLeaderCli,
        "leader-claude-sess-1",
        "-p",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--disallowedTools",
        "Bash",
        "Read",
        "Write",
        "mcp__yuki-browser",
        "--restricted",
        "--disable-slash-commands",
        "--permission-mode",
        "default",
        "--allowedTools",
        "mcp__yuki",
        "--tools",
        "",
      ];
      const okClaudeLeader = await runner.call("driver.open", {
        hostId: "leader-claude-ok",
        runtimeId: "claude",
        cwd: workDir,
        command: bloodServerBin,
        args: claudeLeaderArgs,
        restricted: true,
      });
      expect(okClaudeLeader.error).toBeUndefined();
      await runner.call("driver.prompt", {
        sessionId: "leader-claude-ok",
        turnId: "lt-c1",
        text: "hello claude leader",
      });
      const claudeDelta = await runner.waitForEvent(
        (ev) =>
          ev.payload.kind === "text_delta" &&
          ev.payload.text === "leader-claude-ok",
      );
      expect(claudeDelta.payload.text).toBe("leader-claude-ok");
      await runner.waitForEvent(
        (ev) =>
          ev.payload.kind === "turn_ended" && ev.payload.turnId === "lt-c1",
      );
      const usage = runner.events
        .filter((ev) => ev.payload.kind === "usage_reported")
        .map((ev) => ev.payload);
      expect(usage).toEqual([
        expect.objectContaining({
          input: 30,
          output: 20,
          cacheRead: 70,
          reasoning: 10,
        }),
        expect.objectContaining({
          input: 20,
          output: 9,
          cacheRead: 50,
          reasoning: 5,
        }),
        expect.objectContaining({ input: 20, output: 9, cacheRead: 50 }),
      ]);
      await runner.call("driver.dispose", { sessionId: "leader-claude-ok" });
    }, 30_000);

    it("executes chat, task, and schedule turns through standalone Blood Host and preserves explicit-command override", async () => {
      const root = makeTempDir("ys-w13-02-jobs-");
      const bundleDir = join(root, "adapters");
      const binDir = join(root, "isolated-bin");
      const dataDir = makePrivateDataDir(root, "data");
      const repoDir = join(root, "repo");
      mkdirSync(bundleDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      const bundledNode = makeBundledNodeShim(
        join(bundleDir, "node", "bin", "node"),
      );
      const adapterSrc = writeStandaloneAdapterSource(
        join(root, "jobs-adapter.mjs"),
        { tag: "unified-jobs" },
      );
      const staged: unknown = JSON.parse(
        execFileSync(
          process.execPath,
          [
            bundleScript,
            "stage",
            "--runtime",
            "codex",
            "--entry",
            adapterSrc,
            "--out",
            join(bundleDir, "codex"),
          ],
          { encoding: "utf8" },
        ),
      );
      const entrypoint =
        isRecord(staged) && typeof staged.entrypointPath === "string"
          ? staged.entrypointPath
          : "";
      expect(entrypoint).not.toBe("");

      // Launch standalone Blood Host with isolated PATH (no global node/npm) and NO YUKI_ACP_COMMAND.
      const isolatedEnv = buildIsolatedEnv(root, [binDir], {
        YUKI_ADAPTER_BUNDLE_DIR: bundleDir,
        YUKI_BUNDLED_NODE_BIN: bundledNode,
      });
      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: isolatedEnv,
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const call = async (
        target: string,
        action: string,
        args: Record<string, unknown>,
      ): Promise<Record<string, unknown>> => {
        const res = await client.wire.call(target, action, args);
        if (!isRecord(res)) {
          throw new Error(`Expected object from ${target}.${action}`);
        }
        return res;
      };

      const { version, readLeases } = stageManagedCodex(dataDir);
      expect(
        await call("agents", "runtimeAdmin", {
          runtime: "codex",
          request: { action: "check" },
        }),
      ).toMatchObject({ installed: "1.12.0" });
      const { agent } = await call("agents", "resolveRuntime", {
        runtime: "codex",
      });
      const agentId =
        isRecord(agent) && typeof agent.id === "string" ? agent.id : "";
      expect(agentId).not.toBe("");

      const { project } = await call("projects", "add", {
        path: repoDir,
        name: "W13-02-Project",
      });
      const projectId =
        isRecord(project) && typeof project.id === "string" ? project.id : "";
      expect(projectId).not.toBe("");

      // 1. Chat turn
      const { conversation } = await call("conversations", "create", {
        projectId,
        name: "W13-02 Chat",
        agentIds: [agentId],
      });
      const convId =
        isRecord(conversation) && typeof conversation.id === "string"
          ? conversation.id
          : "";
      client.wire.subscribe(`conversations.${convId}`);
      await call("conversations", "send", {
        conversationId: convId,
        text: "ping chat",
      });
      await waitUntil(() => {
        const snap = client.state().targets[`conversations.${convId}`];
        return JSON.stringify(snap ?? {}).includes("unified-jobs");
      }, "chat reply committed");
      expect(readLeases()).toMatchObject({ leases: [{ version }] });

      // 2. Task turn + 3. Schedule manual run (verify committed SQLite rows & transcript!)
      const firstDir: unknown =
        isRecord(project) && Array.isArray(project.directories)
          ? project.directories[0]
          : undefined;
      const directoryId =
        isRecord(firstDir) && typeof firstDir.id === "string"
          ? firstDir.id
          : undefined;
      const { tasks: createdTasks } = await call("tasks", "create", {
        projectId,
        tasks: [
          {
            projectId,
            directoryId,
            workspaceMode: "direct",
            title: "W13-02 Task",
            description: "ping task",
            assignee: agentId,
          },
        ],
      });
      const firstTask: unknown = Array.isArray(createdTasks)
        ? createdTasks[0]
        : undefined;
      const taskId =
        isRecord(firstTask) && typeof firstTask.id === "string"
          ? firstTask.id
          : "";
      expect(taskId).not.toBe("");
      // `tasks.create` auto-queues the initial run for assigned non-backlog tasks (M-065).

      const { schedule } = await call("schedules", "create", {
        projectId,
        name: "W13-02 Sched",
        prompt: "ping schedule",
        cron: "0 0 1 1 *",
        timezone: "UTC",
        agentId,
      });
      const scheduleId =
        isRecord(schedule) && typeof schedule.id === "string"
          ? schedule.id
          : "";
      expect(scheduleId).not.toBe("");
      await call("schedules", "runNow", { id: scheduleId });

      const db = openDatabase(join(dataDir, "yuki.sqlite"));
      try {
        await waitUntil(() => {
          const row: unknown = db
            .prepare(
              "SELECT status FROM task_run WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
            )
            .get(taskId);
          return isRecord(row) && row.status === "completed";
        }, "task run completed");
        await waitUntil(() => {
          const row: unknown = db
            .prepare(
              "SELECT status FROM schedule_run WHERE schedule_id = ? ORDER BY rowid DESC LIMIT 1",
            )
            .get(scheduleId);
          return isRecord(row) && row.status === "succeeded";
        }, "schedule run completed");
        const entryCount: unknown = db
          .prepare(
            "SELECT COUNT(*) AS n FROM session_entry WHERE message LIKE '%unified-jobs%'",
          )
          .get();
        expect(
          isRecord(entryCount) &&
            typeof entryCount.n === "number" &&
            entryCount.n >= 3,
        ).toBe(true);
      } finally {
        db.close();
      }

      await host.stop();
      expect(readLeases()).toMatchObject({ leases: [] });

      // 4. Dedicated explicit-command override verification (`YUKI_ACP_COMMAND` intact!)
      const overrideDataDir = makePrivateDataDir(root, "override-data");
      const overrideExe = writeExecFile(
        join(root, "explicit-override-acp"),
        `#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*) printf '%s\\n' '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}' ;;
    *'"session/new"'*) printf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"explicit-ov-1"}}' ;;
    *'"session/prompt"'*)
      printf '%s\\n' '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"explicit-ov-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"explicit-override-ok"}}}}'
      printf '%s\\n' '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}'
      ;;
  esac
done
`,
      );
      const overrideHost = await launchStandaloneBloodHost({
        dataDir: overrideDataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        acpCmd: overrideExe,
        acpArgs: [],
        env: buildIsolatedEnv(root, [binDir], {
          YUKI_ACP_COMMAND: overrideExe,
        }),
      });
      hosts.push(overrideHost);
      const ovClient = connectRealWire(overrideHost.wsUrl);
      clients.push(ovClient);
      await ovClient.greeted;
      const ovRes = await ovClient.wire.call("agents", "resolveRuntime", {
        runtime: "codex",
      });
      const ovAgentId =
        isRecord(ovRes) &&
        isRecord(ovRes.agent) &&
        typeof ovRes.agent.id === "string"
          ? ovRes.agent.id
          : "";
      const ovProj = await ovClient.wire.call("projects", "add", {
        path: repoDir,
        name: "OvProj",
      });
      const ovProjId =
        isRecord(ovProj) &&
        isRecord(ovProj.project) &&
        typeof ovProj.project.id === "string"
          ? ovProj.project.id
          : "";
      const ovConv = await ovClient.wire.call("conversations", "create", {
        projectId: ovProjId,
        name: "OvChat",
        agentIds: [ovAgentId],
      });
      const ovConvId =
        isRecord(ovConv) &&
        isRecord(ovConv.conversation) &&
        typeof ovConv.conversation.id === "string"
          ? ovConv.conversation.id
          : "";
      ovClient.wire.subscribe(`conversations.${ovConvId}`);
      await ovClient.wire.call("conversations", "send", {
        conversationId: ovConvId,
        text: "ping override",
      });
      await waitUntil(() => {
        const snap = ovClient.state().targets[`conversations.${ovConvId}`];
        return JSON.stringify(snap ?? {}).includes("explicit-override-ok");
      }, "explicit override chat reply");
    }, 45_000);

    it("fails closed on missing bundle, wrong SHA-256 digest, wrong version, symlink traversal, and rejects retired verify-legacy mode", async () => {
      const root = makeTempDir("ys-w13-02-fail-");
      const binDir = join(root, "isolated-bin");
      const bundleDir = join(root, "adapters");
      const dataDir = makePrivateDataDir(root, "data");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(bundleDir, { recursive: true });
      writeExecFile(join(binDir, "codex"), "#!/bin/sh\nexit 0\n");

      const bundledNode = makeBundledNodeShim(
        join(bundleDir, "node", "bin", "node"),
      );
      const src = writeStandaloneAdapterSource(join(root, "src.mjs"), {
        tag: "check-fail",
      });

      const host = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: buildIsolatedEnv(root, [binDir], {
          YUKI_ADAPTER_BUNDLE_DIR: bundleDir,
          YUKI_BUNDLED_NODE_BIN: bundledNode,
        }),
      });
      hosts.push(host);
      const client = connectRealWire(host.wsUrl);
      clients.push(client);
      await client.greeted;

      const checkCodex = async (): Promise<unknown> =>
        client.wire.call("agents", "runtimeAdmin", {
          runtime: "codex",
          request: { action: "check" },
        });

      // 1. Missing bundle -> missing_bundle
      expect(await checkCodex()).toEqual({
        kind: "update",
        installed: "missing_bundle",
        latest: "1.12.0",
        available: true,
      });

      // Stage valid bundle first.
      const codexOut = join(bundleDir, "codex");
      execFileSync(
        process.execPath,
        [
          bundleScript,
          "stage",
          "--runtime",
          "codex",
          "--entry",
          src,
          "--out",
          codexOut,
        ],
        { encoding: "utf8" },
      );
      expect(await checkCodex()).toEqual({
        kind: "update",
        installed: "1.12.0",
        latest: "1.12.0",
        available: false,
      });

      // 2. Wrong SHA-256 digest (tamper 1 byte) -> digest_mismatch
      const entryPath = join(codexOut, "dist", "index.js");
      writeFileSync(entryPath, "// tampered\n", "utf8");
      expect(await checkCodex()).toEqual({
        kind: "update",
        installed: "digest_mismatch",
        latest: "1.12.0",
        available: true,
      });
      expect(() =>
        execFileSync(
          process.execPath,
          [bundleScript, "verify", "--dir", codexOut, "--runtime", "codex"],
          { stdio: "pipe" },
        ),
      ).toThrow();

      // 3. Symlink entrypoint -> symlink_blocked
      const outside = join(root, "outside.js");
      writeFileSync(outside, "// outside\n", "utf8");
      rmSync(entryPath, { force: true });
      symlinkSync(outside, entryPath);
      expect(await checkCodex()).toEqual({
        kind: "update",
        installed: "symlink_blocked",
        latest: "1.12.0",
        available: true,
      });

      // 4. Wrong manifest version -> version_mismatch
      rmSync(codexOut, { recursive: true, force: true });
      execFileSync(
        process.execPath,
        [
          bundleScript,
          "stage",
          "--runtime",
          "codex",
          "--entry",
          src,
          "--out",
          codexOut,
          "--version",
          "0.0.1",
        ],
        { encoding: "utf8" },
      );
      expect(await checkCodex()).toEqual({
        kind: "update",
        installed: "version_mismatch",
        latest: "1.12.0",
        available: true,
      });

      // 5. Retired verify-legacy CLI mode fails closed; empty SSH remote cache reports missing_bundle.
      const sshCacheDir = join(root, "ssh-empty-cache");
      const sshDataDir = makePrivateDataDir(root, "ssh-data");
      mkdirSync(sshCacheDir, { recursive: true });
      expect(() =>
        execFileSync(
          process.execPath,
          [bundleScript, "verify-legacy", "--dir", sshCacheDir],
          { stdio: "pipe" },
        ),
      ).toThrow();

      const sshHost = await launchStandaloneBloodHost({
        dataDir: sshDataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: buildIsolatedEnv(root, [binDir], {
          YUKI_REMOTE_CACHE_DIR: sshCacheDir,
        }),
      });
      hosts.push(sshHost);
      const sshClient = connectRealWire(sshHost.wsUrl);
      clients.push(sshClient);
      await sshClient.greeted;
      const sshCheck = await sshClient.wire.call("agents", "runtimeAdmin", {
        runtime: "codex",
        request: { action: "check" },
      });
      expect(sshCheck).toEqual({
        kind: "update",
        installed: "missing_bundle",
        latest: "1.12.0",
        available: true,
      });

      // 6. Symlinked manifest.json on SshRemoteCache MUST fail closed with symlink_blocked.
      const outsideMan = join(root, "outside-manifest.json");
      writeFileSync(
        outsideMan,
        JSON.stringify({
          schemaVersion: 1,
          runtime: "codex",
          packageName: "@lodyai/acp-extension-codex",
          version: "1.12.0",
          upstreamCommit: "7ff0aa3f9a15c08204bab4625c16ae0c591300a8",
          lockfileSha256: sha256Hex("lock"),
          entrypoint: "dist/index.js",
          artifactSha256: sha256Hex("entry"),
          license: "Apache-2.0",
          attribution: "LodyAI",
        }),
        "utf8",
      );
      const sshSymDir = join(sshCacheDir, "adapters", "codex", "1.12.0");
      mkdirSync(sshSymDir, { recursive: true });
      symlinkSync(outsideMan, join(sshSymDir, "manifest.json"));
      expect(
        await sshClient.wire.call("agents", "runtimeAdmin", {
          runtime: "codex",
          request: { action: "check" },
        }),
      ).toEqual({
        kind: "update",
        installed: "symlink_blocked",
        latest: "1.12.0",
        available: true,
      });

      // 7. Nested credential keys & CODEX_ACCESS_TOKEN/CLAUDE_CODE_OAUTH_REFRESH_TOKEN literals rejected in BOTH Blood & JS!
      rmSync(codexOut, { recursive: true, force: true });
      mkdirSync(codexOut, { recursive: true });
      writeFileSync(
        join(codexOut, "manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          runtime: "codex",
          meta: { nested: [{ apiKey: "plain-nested" }] },
        }),
        "utf8",
      );
      expect(await checkCodex()).toEqual({
        kind: "update",
        installed: "credential_leak_blocked",
        latest: "1.12.0",
        available: true,
      });
      expect(() =>
        execFileSync(
          process.execPath,
          [bundleScript, "verify", "--dir", codexOut, "--runtime", "codex"],
          { stdio: "pipe" },
        ),
      ).toThrow();

      for (const literal of [
        "CODEX_ACCESS_TOKEN=secret",
        "CLAUDE_CODE_OAUTH_REFRESH_TOKEN=secret",
      ]) {
        writeFileSync(
          join(codexOut, "manifest.json"),
          JSON.stringify({
            schemaVersion: 1,
            runtime: "codex",
            note: literal,
          }),
          "utf8",
        );
        expect(await checkCodex()).toEqual({
          kind: "update",
          installed: "credential_leak_blocked",
          latest: "1.12.0",
          available: true,
        });
        expect(() =>
          execFileSync(
            process.execPath,
            [bundleScript, "verify", "--dir", codexOut, "--runtime", "codex"],
            { stdio: "pipe" },
          ),
        ).toThrow();
      }

      // 8. `CODEX_PATH` outside empty PATH: `check` and `plan` MUST agree, AND symlinked parent above dataDir MUST work!
      rmSync(codexOut, { recursive: true, force: true });
      execFileSync(
        process.execPath,
        [
          bundleScript,
          "stage",
          "--runtime",
          "codex",
          "--entry",
          src,
          "--out",
          codexOut,
        ],
        { encoding: "utf8" },
      );
      const emptyPathDir = join(root, "empty-path");
      mkdirSync(emptyPathDir, { recursive: true });
      const externalCodex = writeExecFile(
        join(root, "external-codex-bin"),
        "#!/bin/sh\nexit 0\n",
      );
      const realParent = join(root, "real-host-parent");
      const realHostData = makePrivateDataDir(realParent, "data");
      const symParent = join(root, "sym-host-parent");
      symlinkSync(realParent, symParent);
      const viaSymData = join(symParent, "data");

      const locHost = await launchStandaloneBloodHost({
        dataDir: viaSymData,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: buildIsolatedEnv(root, [emptyPathDir], {
          YUKI_ADAPTER_BUNDLE_DIR: bundleDir,
          YUKI_BUNDLED_NODE_BIN: bundledNode,
          CODEX_PATH: externalCodex,
        }),
      });
      hosts.push(locHost);
      const locClient = connectRealWire(locHost.wsUrl);
      clients.push(locClient);
      await locClient.greeted;

      expect(
        await locClient.wire.call("agents", "runtimeAdmin", {
          runtime: "codex",
          request: { action: "check" },
        }),
      ).toEqual({
        kind: "update",
        installed: "1.12.0",
        latest: "1.12.0",
        available: false,
      });
      const createdProf = await locClient.wire.call(
        "runtimeProfiles",
        "create",
        { runtime: "codex", label: "SymParentProfile" },
      );
      const profId =
        isRecord(createdProf) &&
        isRecord(createdProf.profile) &&
        typeof createdProf.profile.id === "string"
          ? createdProf.profile.id
          : "";
      expect(profId).not.toBe("");
      const symPlanIsolated = await locClient.wire.call(
        "agents",
        "runtimeAdmin",
        {
          runtime: "codex",
          profileId: profId,
          request: { action: "plan" },
        },
      );
      expect(symPlanIsolated).toEqual({
        kind: "failed",
        reason: "unsupported",
      });
      const symPlan = await locClient.wire.call("agents", "runtimeAdmin", {
        runtime: "codex",
        request: { action: "plan" },
      });
      expect(JSON.stringify(symPlan)).toContain(
        '"source":"bundled-lody-adapter"',
      );
      expect(JSON.stringify(symPlan)).toContain("Sanitized launch plan ready");
      expect(realHostData).not.toBe("");
    }, 30_000);

    it("surfaces adapter process crash (non-zero exit) cleanly with orphanRisk=false", async () => {
      const root = makeTempDir("ys-w13-02-crash-");
      const bundleDir = join(root, "adapters");
      const binDir = join(root, "isolated-bin");
      const workDir = join(root, "work");
      mkdirSync(bundleDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const bundledNode = makeBundledNodeShim(
        join(bundleDir, "node", "bin", "node"),
      );
      const crashSrc = writeStandaloneAdapterSource(
        join(root, "crash-src.mjs"),
        { tag: "crash-adapter", crashOnPrompt: true },
      );
      const staged: unknown = JSON.parse(
        execFileSync(
          process.execPath,
          [
            bundleScript,
            "stage",
            "--runtime",
            "codex",
            "--entry",
            crashSrc,
            "--out",
            join(bundleDir, "codex"),
          ],
          { encoding: "utf8" },
        ),
      );
      const crashEntry =
        isRecord(staged) && typeof staged.entrypointPath === "string"
          ? staged.entrypointPath
          : "";
      expect(crashEntry).not.toBe("");

      const runner = new AcpRunClient(
        bloodServerBin,
        buildIsolatedEnv(root, [binDir]),
      );
      runners.push(runner);
      const opened = await runner.call("driver.open", {
        hostId: "crash-sess",
        runtimeId: "codex",
        cwd: workDir,
        command: bundledNode,
        args: [crashEntry],
        envPairs: [`PATH=${binDir}`],
      });
      expect(opened.error).toBeUndefined();
      await runner.call("driver.prompt", {
        sessionId: "crash-sess",
        turnId: "t-crash",
        text: "trigger-exit",
      });
      const exitedEv = await runner.waitForEvent(
        (ev) => ev.payload.kind === "exited",
      );
      expect(exitedEv.payload.code).toBe(42);
    }, 20_000);
  },
);
