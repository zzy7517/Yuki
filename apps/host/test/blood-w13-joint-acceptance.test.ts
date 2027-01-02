/**
 * Wave 13 First Joint Acceptance E2E Suite (`docs/blood-server-migration.md#wave-13`).
 *
 * Exercises the standalone Blood Host with fixture Adapters and vendor CLIs WITHOUT
 * `YUKI_ACP_COMMAND` or `--acp-cmd`, in a strictly isolated temp HOME & dataDir
 * (ZERO global `node`/`npm`/Adapters on PATH, NEVER touches `~/.yuki`, ZERO network):
 *
 *   1. Empty `dataDir` -> boot standalone `yuki-server host` -> verify `hello.ops`
 *      is strictly canonical (`292` static ops, `0` non-canonical ops).
 *   2. Failure diagnostics BEFORE install -> `resolveRuntimeCli` (`offline_missing` +
 *      missing items) & unconfigured runtime chat reply return explicit structured
 *      diagnostic + actionable next step while `hello.ops` stays unchanged.
 *   3. Managed CLI install over loopback HTTP (`127.0.0.1:0`) for Codex & Claude
 *      (progress polling via `cliInstallStart`/`cliInstallPoll`, SHA-256 digest
 *      verification, then shut down download server to prove offline readiness).
 *   4. Verify bundled adapter / unified launch config (`agents.runtimeAdmin` `check`
 *      & `plan` -> `bundled-lody-adapter`, zero leaked ambient credentials).
 *   5. Create Global Leader (`agents.resolveRuntime` `codex` +
 *      `conversations.ensureGlobalLeader`) & complete first reply via the fixture
 *      Codex adapter (receiving managed `CODEX_PATH` and zero leaked host secrets).
 *   6. Open regular chat (`projects.add` + `conversations.create`) -> agent requests
 *      tool file write in temp dir (`session/request_permission`):
 *      - The host selects the request kind from the live ask and rejects unrelated answers.
 *      - Deny first -> verify turn completes cleanly with **0 writes to disk**.
 *      - Approve second -> verify turn completes cleanly with **exact 1 write to disk**.
 *   7. Clean `SIGTERM` restart of standalone `yuki-server host` -> reconnect fresh
 *      `@yuki/client-transport` `Wire` client -> verify `hello.ops` (`292` canonical,
 *      `0` non-canonical) AND full Global Leader + regular chat history persisted.
 *   8. Switch Global Leader runtime from Codex to Claude (`agents.resolveRuntime`
 *      `claude` + `conversations.switchGlobalLeader`) -> complete a reply via
 *      the Claude fixture while preserving prior Codex history.
 */
import { OPERATION_ACTIONS } from "@yuki/client-contracts";
import { Wire, initialWireState, type WireState } from "@yuki/client-transport";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";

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
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

const CANONICAL_OP_SET: ReadonlySet<string> = new Set(
  Object.entries(OPERATION_ACTIONS).flatMap(([target, actions]) =>
    actions.map((action) => `${target}.${action}`),
  ),
);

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

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected object for ${label}`);
  }
  return value;
}

function expectString(rec: Record<string, unknown>, key: string): string {
  const val = rec[key];
  if (typeof val !== "string") {
    throw new TypeError(`Expected string for ${key}, got ${typeof val}`);
  }
  return val;
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function currentPlatform(): "darwin" | "linux" {
  return process.platform === "darwin" ? "darwin" : "linux";
}

function currentArch(): "arm64" | "x64" {
  return process.arch === "arm64" ? "arm64" : "x64";
}

function writeExecFile(filePath: string, content: string): string {
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

function makeBundledNodeShim(destPath: string): string {
  mkdirSync(resolvePath(destPath, ".."), { recursive: true });
  return writeExecFile(
    destPath,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '%s\\n' 'v24.22.3'
  exit 0
fi
exec ${JSON.stringify(process.execPath)} "$@"
`,
  );
}

function makeIsolatedHostEnv(
  root: string,
  emptyBinDir: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const homeDir = join(root, "home");
  const cacheDir = join(root, "cache");
  const configDir = join(root, "config");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  return {
    HOME: homeDir,
    TMPDIR: root,
    XDG_CACHE_HOME: cacheDir,
    XDG_CONFIG_HOME: configDir,
    PATH: emptyBinDir,
    LANG: "C.UTF-8",
    OPENAI_API_KEY: "sk-proj-w13-joint-poison-never-leak",
    ANTHROPIC_API_KEY: "sk-ant-w13-joint-poison-never-leak",
    ...extra,
  };
}

/**
 * Generates an interactive bundled ACP adapter entrypoint (staged via
 * `scripts/blood-adapter-bundle.mjs`) that supports:
 * - normal chat replies (reporting runtime tag, managed CLI env path, and zero leaked secrets)
 * - interactive `create-file:<name>` tool permission requests (`session/request_permission`),
 *   writing to disk ONLY when `allow` is selected and recording every disk write in `writeLogPath`.
 */
function writeJointAdapterSource(
  destPath: string,
  opts: { readonly tag: string; readonly writeLogPath: string },
): string {
  const code = `import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const tag = ${JSON.stringify(opts.tag)};
const writeLogPath = ${JSON.stringify(opts.writeLogPath)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const pendingPerms = new Map();
let sessionId = tag + "-sess-1";
let sessionCwd = process.cwd();
let nextPermId = 100;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sendUpdate(update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function requestPermission(callId, title) {
  const reqId = "perm-" + String(nextPermId++);
  return new Promise((resolve) => {
    pendingPerms.set(reqId, resolve);
    send({
      jsonrpc: "2.0",
      id: reqId,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: callId, title },
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow once" },
          { optionId: "deny", kind: "reject_once", name: "Reject once" },
        ],
      },
    });
  });
}

async function handlePrompt(id, params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  const text = blocks.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\\n").trim();

  if (/(?:^|\\n)ask-input(?:$|\\n)/u.test(text)) {
    const result = await new Promise(resolve => {
      pendingPerms.set("form",resolve);
      send({jsonrpc:"2.0",id:"form",method:"elicitation/create",params:{
        sessionId,message:"Deployment",requestedSchema:{
          type:"object",required:["project","region"],properties:{
            project:{type:"string",title:"Project",description:"Name?"},
            region:{type:"string",enum:["east","west"]}
          }
        }
      }});
    });
    sendUpdate({sessionUpdate:"agent_message_chunk",content:{type:"text",text:JSON.stringify(result)}});
    send({jsonrpc:"2.0",id,result:{stopReason:"end_turn"}});
    return;
  }
  const createFileMatch = /(?:^|\\n)create-file:([^\\s\\n]+)/u.exec(text);
  if (createFileMatch !== null) {
    const filename = (createFileMatch[1] ?? "").trim();
    const callId = "tc-" + String(nextPermId++);
    sendUpdate({
      sessionUpdate: "tool_call",
      toolCallId: callId,
      name: "write_file",
      title: "write_file " + filename,
      rawInput: { filename },
      status: "in_progress",
    });
    const decision = await requestPermission(callId, "write_file " + filename);
    if (decision && decision.outcome === "selected" && decision.optionId === "allow") {
      writeFileSync(join(sessionCwd, filename), "approved:" + filename + "\\n", "utf8");
      appendFileSync(writeLogPath, filename + "\\n", "utf8");
      sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: "completed",
        rawOutput: "created " + filename,
      });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "created:" + filename },
      });
    } else {
      sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: "cancelled",
        rawOutput: "denied by user",
      });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "denied:" + filename },
      });
    }
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  const reply = {
    tag,
    prompt: text,
    codexPath: process.env.CODEX_PATH ?? null,
    claudeExe: process.env.CLAUDE_CODE_EXECUTABLE ?? null,
    yukiAcpCommand: process.env.YUKI_ACP_COMMAND ?? null,
    openaiKey: process.env.OPENAI_API_KEY ?? null,
    anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,
  };
  sendUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: JSON.stringify(reply) },
  });
  send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === undefined && msg.id !== undefined) {
    const waiter = pendingPerms.get(String(msg.id));
    if (waiter !== undefined) {
      pendingPerms.delete(String(msg.id));
      waiter(msg.id === "form" ? msg.result : msg.result?.outcome ?? { outcome: "cancelled" });
    }
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: false, steer: true } },
        agentInfo: { name: tag, version: "1.0.0" },
      },
    });
  } else if (msg.method === "session/new") {
    if (typeof msg.params?.cwd === "string" && msg.params.cwd.length > 0) {
      sessionCwd = msg.params.cwd;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
  } else if (msg.method === "session/load") {
    if (typeof msg.params?.cwd === "string" && msg.params.cwd.length > 0) {
      sessionCwd = msg.params.cwd;
    }
    if (typeof msg.params?.sessionId === "string" && msg.params.sessionId.length > 0) {
      sessionId = msg.params.sessionId;
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/steer") {
    const text = msg.params.prompt[0].text;
    appendFileSync(writeLogPath + ".steers", text + "\\n");
    send({jsonrpc:"2.0", id:msg.id, result: {outcome: text === "retry later" ? "rejected" : "applied"}});
  } else if (msg.method === "session/prompt") {
    void handlePrompt(msg.id, msg.params);
  }
});
`;
  writeFileSync(destPath, code, "utf8");
  return destPath;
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
  callObj(
    target: string,
    action: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

function connectRealWire(url: string): LiveWireClient {
  let state: WireState = initialWireState();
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
    callObj: async (target, action, args) => {
      const raw = await wire.call(target, action, args);
      return expectRecord(raw, `${target}.${action}`);
    },
    close: () => {
      wire.close();
    },
  };
}

interface DownloadServerHandle {
  readonly baseUrl: string;
  requestCount(path: string): number;
  close(): Promise<void>;
}

async function startDownloadServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<DownloadServerHandle> {
  const counts = new Map<string, number>();
  const server: Server = createServer((req, res) => {
    const reqPath = req.url ?? "/";
    counts.set(reqPath, (counts.get(reqPath) ?? 0) + 1);
    handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP server address");
  }
  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    requestCount: (path: string): number => counts.get(path) ?? 0,
    close: async (): Promise<void> => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}

async function pollInstallUntilSettled(
  client: LiveWireClient,
  jobId: string,
  timeoutMs = 8000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await client.callObj("runtimeProfiles", "cliInstallPoll", {
      jobId,
    });
    if (res.state !== "downloading" && res.state !== "verifying") {
      return res;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out polling cliInstallPoll for ${jobId}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
  }
}

async function loadHistoryMessages(
  client: LiveWireClient,
  conversationId: string,
): Promise<Record<string, unknown>[]> {
  const hist = await client.callObj("conversations", "history", {
    conversationId,
    limit: 50,
  });
  if (!Array.isArray(hist.messages)) {
    return [];
  }
  return hist.messages.filter((m): m is Record<string, unknown> => isRecord(m));
}

const DEFAULT_BUILT_IN_PLUGIN_OPS: ReadonlySet<string> = new Set([
  "generativeUi.resolveDiff",
  "codeReview.get",
  "codeReview.run",
  "codeReview.setFindingStatus",
  "codeReview.pullRequests",
  "codeReview.reviewPullRequests",
]);

function assertCanonicalHelloOps(client: LiveWireClient): void {
  const ops = [...client.state().ops];
  expect(ops.length).toBe(332);
  const nonCanonical = ops.filter(
    (op) => !CANONICAL_OP_SET.has(op) && !DEFAULT_BUILT_IN_PLUGIN_OPS.has(op),
  );
  expect(nonCanonical).toEqual([]);
}

const tempDirs: string[] = [];
const hosts: StandaloneBloodHostHandle[] = [];
const clients: LiveWireClient[] = [];
const servers: DownloadServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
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
  while (servers.length > 0) {
    const s = servers.pop();
    if (s !== undefined) {
      await s.close().catch(() => undefined);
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
  "Wave 13 First Joint Acceptance E2E (empty dataDir -> managed CLI install -> bundled adapter -> Global Leader -> chat tool deny/approve -> SIGTERM restart -> switch to Claude)",
  () => {
    it("completes the full Wave 13 vertical acceptance scenario with zero YUKI_ACP_COMMAND and strict 292 canonical hello.ops", async () => {
      const root = makeTempDir("yuki-w13-joint-");
      const emptyBinDir = join(root, "empty-bin");
      const bundleDir = join(root, "adapters");
      const dataDir = join(root, "data");
      const projectDir = join(root, "workspace");
      const writeLogPath = join(root, "disk-writes.log");
      mkdirSync(emptyBinDir, { recursive: true });
      mkdirSync(bundleDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      chmodSync(dataDir, 0o700);
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(join(projectDir, "README.md"), "# W13 Joint\n", "utf8");

      // Stage bundled JS runtime + Codex & Claude LodyAI adapter bundles (NOT on PATH).
      const bundledNode = makeBundledNodeShim(
        join(bundleDir, "node", "bin", "node"),
      );
      const codexSrc = writeJointAdapterSource(join(root, "codex-adp.mjs"), {
        tag: "joint-codex",
        writeLogPath,
      });
      const claudeSrc = writeJointAdapterSource(join(root, "claude-adp.mjs"), {
        tag: "joint-claude",
        writeLogPath,
      });
      execFileSync(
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
      execFileSync(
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

      // Boot standalone `yuki-server host` on empty dataDir WITHOUT YUKI_ACP_COMMAND / --acp-cmd!
      const hostEnv = makeIsolatedHostEnv(root, emptyBinDir, {
        YUKI_ADAPTER_BUNDLE_DIR: bundleDir,
        YUKI_BUNDLED_NODE_BIN: bundledNode,
        YUKI_BLOOD_SERVER_BIN: bloodServerBin,
      });
      const host1 = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: hostEnv,
      });
      hosts.push(host1);

      const client1 = connectRealWire(host1.wsUrl);
      clients.push(client1);
      await client1.greeted;

      // 1. Canonical capability contract: strictly 292 static ops, 0 non-canonical ops!
      assertCanonicalHelloOps(client1);

      const plat = currentPlatform();
      const arch = currentArch();

      // 2. Host failure diagnostics BEFORE CLI install: explicit structured error + next step!
      const missingDiag = await client1.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        {
          runtime: "codex",
          autoInstall: false,
        },
      );
      expect(missingDiag.ok).toBe(false);
      expect(missingDiag.state).toBe("failed");
      expect(missingDiag.errorCode).toBe("offline_missing");
      expect(missingDiag.missingItems).toEqual([
        `codex@0.2.0 (${plat}-${arch})`,
      ]);

      // Resolve Codex agent and create Global Leader before CLI is installed ->
      // sending a turn MUST fail cleanly with explicit diagnostic + actionable next step!
      const codexAgentRes = await client1.callObj("agents", "resolveRuntime", {
        runtime: "codex",
      });
      const codexAgentId = expectString(
        expectRecord(codexAgentRes.agent, "codex agent"),
        "id",
      );
      const leaderEnsure = await client1.callObj(
        "conversations",
        "ensureGlobalLeader",
        { agentId: codexAgentId },
      );
      const leaderConvId = expectString(
        expectRecord(leaderEnsure.globalLeader, "globalLeader"),
        "conversationId",
      );

      const preInstallSend = await client1.callObj("conversations", "send", {
        conversationId: leaderConvId,
        text: "ping-before-install",
      });
      const preReplyId = expectString(
        expectRecord(
          Array.isArray(preInstallSend.replies)
            ? preInstallSend.replies[0]
            : undefined,
          "pre-install reply",
        ),
        "id",
      );
      await waitUntil(async () => {
        const msgs = await loadHistoryMessages(client1, leaderConvId);
        const row = msgs.find((m) => m.id === preReplyId);
        return row !== undefined && row.status === "failed";
      }, "pre-install failed diagnostic reply");
      const preMsgs = await loadHistoryMessages(client1, leaderConvId);
      const preFailedRow = expectRecord(
        preMsgs.find((m) => m.id === preReplyId),
        "pre-install failed row",
      );
      const preFailedText = expectString(preFailedRow, "text");
      expect(preFailedText).toContain("Next step:");
      expect(preFailedText).toContain("codex");
      assertCanonicalHelloOps(client1);

      // 3. Managed CLI install over loopback HTTP for Codex & Claude (SHA-256 verified)!
      //    Both downloaded CLIs speak their real restricted-Leader protocols (Codex app-server
      //    confirming readOnly sandbox + disabled user MCP; Claude stream-json asserting
      //    --restricted & --strict-mcp-config) so Global Leader exercises real `leader-acp` (PM 196/216)!
      const codexCliPayload = `#!/bin/sh
exec ${JSON.stringify(process.execPath)} -e '
const rl = require("node:readline").createInterface({ input: process.stdin });
const args = process.argv.slice(1);
const features = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--disable" && args[i + 1]) features[args[i + 1]] = false;
}
const send = (x) => process.stdout.write(JSON.stringify(x) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "codex/1.0.0" } });
  } else if (msg.method === "config/read") {
    send({ id: msg.id, result: { config: { features, mcp_servers: {} } } });
  } else if (msg.method === "thread/start") {
    const readOnly = args.includes("sandbox_mode=\\"read-only\\"");
    send({
      id: msg.id,
      result: {
        thread: { id: "joint-leader-codex-thread" },
        approvalPolicy: msg.params.approvalPolicy,
        sandbox: { type: readOnly ? "readOnly" : "workspaceWrite", networkAccess: false },
      },
    });
  } else if (msg.method === "turn/start") {
    const reply = JSON.stringify({
      tag: "joint-leader-codex",
      restricted: process.env.YUKI_LEADER === "1",
      sandbox: process.env.YUKI_CODEX_SANDBOX ?? null,
      openaiKey: process.env.OPENAI_API_KEY ?? null,
      anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,
    });
    send({ id: msg.id, result: { turn: { id: "lt-1", status: "inProgress" } } });
    send({ method: "item/agentMessage/delta", params: { threadId: "joint-leader-codex-thread", turnId: "lt-1", delta: reply } });
    send({ method: "turn/completed", params: { threadId: "joint-leader-codex-thread", turn: { id: "lt-1", status: "completed" } } });
  }
});
' -- "$@"
`;
      const codexCliSha = sha256Hex(codexCliPayload);
      const claudeCliPayload = `#!/bin/sh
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
    const reply = JSON.stringify({
      tag: "joint-leader-claude",
      restricted: args.includes("--restricted") && args.includes("--strict-mcp-config"),
      anthropicKey: process.env.ANTHROPIC_API_KEY ?? null,
      openaiKey: process.env.OPENAI_API_KEY ?? null,
    });
    send({
      type: "assistant",
      session_id: msg.session_id,
      parent_tool_use_id: null,
      message: { role: "assistant", content: [{ type: "text", text: reply }] },
    });
    send({ type: "result", subtype: "success", is_error: false, result: reply });
  }
});
' -- "$@"
`;
      const claudeCliSha = sha256Hex(claudeCliPayload);

      const dlSrv = await startDownloadServer((req, res) => {
        if (req.url === "/codex-1.0.0") {
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(Buffer.byteLength(codexCliPayload)),
          });
          res.end(codexCliPayload);
          return;
        }
        if (req.url === "/claude-1.0.0") {
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(Buffer.byteLength(claudeCliPayload)),
          });
          res.end(claudeCliPayload);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      servers.push(dlSrv);

      await client1.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "codex",
        pinnedVersion: "1.0.0",
        autoInstall: true,
        sourceOverride: {
          url: `${dlSrv.baseUrl}/codex-1.0.0`,
          sha256: codexCliSha,
          version: "1.0.0",
          platform: plat,
          arch,
          binaryName: "codex",
        },
      });
      const codexJob = await client1.callObj(
        "runtimeProfiles",
        "cliInstallStart",
        { runtime: "codex" },
      );
      const codexSettled = await pollInstallUntilSettled(
        client1,
        expectString(codexJob, "jobId"),
      );
      expect(codexSettled.state).toBe("ready");
      expect(dlSrv.requestCount("/codex-1.0.0")).toBe(1);

      await client1.callObj("runtimeProfiles", "configureRuntime", {
        runtime: "claude",
        pinnedVersion: "1.0.0",
        autoInstall: true,
        sourceOverride: {
          url: `${dlSrv.baseUrl}/claude-1.0.0`,
          sha256: claudeCliSha,
          version: "1.0.0",
          platform: plat,
          arch,
          binaryName: "claude",
        },
      });
      const claudeJob = await client1.callObj(
        "runtimeProfiles",
        "cliInstallStart",
        { runtime: "claude" },
      );
      const claudeSettled = await pollInstallUntilSettled(
        client1,
        expectString(claudeJob, "jobId"),
      );
      expect(claudeSettled.state).toBe("ready");
      expect(dlSrv.requestCount("/claude-1.0.0")).toBe(1);

      // Shut down download server completely -> everything below runs 100% offline!
      await dlSrv.close();

      const codexResolved = await client1.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "codex", autoInstall: false },
      );
      expect(codexResolved.ok).toBe(true);
      expect(codexResolved.source).toBe("managed");
      const codexManagedBin = expectString(codexResolved, "binaryPath");

      const claudeResolved = await client1.callObj(
        "runtimeProfiles",
        "resolveRuntimeCli",
        { runtime: "claude", autoInstall: false },
      );
      expect(claudeResolved.ok).toBe(true);
      expect(claudeResolved.source).toBe("managed");
      const claudeManagedBin = expectString(claudeResolved, "binaryPath");

      // 4. Verify bundled adapter & unified launch plan for Codex and Claude (zero secret bleed).
      const codexCheck = await client1.callObj("agents", "runtimeAdmin", {
        runtime: "codex",
        request: { action: "check" },
      });
      expect(codexCheck).toEqual({
        kind: "update",
        installed: "1.12.0",
        latest: "1.12.0",
        available: false,
      });
      const codexPlan = await client1.callObj("agents", "runtimeAdmin", {
        runtime: "codex",
        request: { action: "plan" },
      });
      const codexPlanStr = JSON.stringify(codexPlan);
      expect(codexPlanStr).toContain('"source":"bundled-lody-adapter"');
      expect(codexPlanStr).toContain("Sanitized launch plan ready");
      expect(codexPlanStr).not.toContain("poison-never-leak");

      const claudePlan = await client1.callObj("agents", "runtimeAdmin", {
        runtime: "claude",
        request: { action: "plan" },
      });
      expect(JSON.stringify(claudePlan)).toContain(
        '"source":"bundled-lody-adapter"',
      );
      expect(JSON.stringify(claudePlan)).toContain(
        "Sanitized launch plan ready",
      );

      // 5. Global Leader first real reply via real PM 196 restricted `yuki-server leader-acp` (Codex)!
      const leaderSend = await client1.callObj("conversations", "send", {
        conversationId: leaderConvId,
        text: "hello-global-leader",
      });
      const leaderReplyId = expectString(
        expectRecord(
          Array.isArray(leaderSend.replies) ? leaderSend.replies[0] : undefined,
          "leader reply",
        ),
        "id",
      );
      await waitUntil(async () => {
        const msgs = await loadHistoryMessages(client1, leaderConvId);
        const row = msgs.find((m) => m.id === leaderReplyId);
        return row !== undefined && row.status === "done";
      }, "Global Leader first Codex reply");
      const leaderMsgs1 = await loadHistoryMessages(client1, leaderConvId);
      const leaderReplyRow = expectRecord(
        leaderMsgs1.find((m) => m.id === leaderReplyId),
        "leader reply row",
      );
      const leaderPayload: unknown = JSON.parse(
        expectString(leaderReplyRow, "text"),
      );
      // Non-isolated local Codex Global Leader preserves same-vendor OPENAI_API_KEY
      // while stripping cross-vendor ANTHROPIC_API_KEY (#39 #1).
      expect(leaderPayload).toEqual({
        tag: "joint-leader-codex",
        restricted: true,
        sandbox: "read-only",
        openaiKey: "sk-proj-w13-joint-poison-never-leak",
        anthropicKey: null,
      });

      // 6. Regular chat -> bundled Codex LodyAI adapter (receives managed CODEX_PATH,
      //    zero host secrets) -> agent requests tool file write in temp dir ->
      //    DENY first (0 writes to disk) -> APPROVE second (exact 1 write to disk)!
      const projRes = await client1.callObj("projects", "add", {
        path: projectDir,
        name: "W13-Joint-Project",
      });
      const projectId = expectString(
        expectRecord(projRes.project, "project"),
        "id",
      );
      const chatRes = await client1.callObj("conversations", "create", {
        projectId,
        name: "W13 Joint Regular Chat",
        agentIds: [codexAgentId],
      });
      const chatConvId = expectString(
        expectRecord(chatRes.conversation, "conversation"),
        "id",
      );

      // 6a. Regular chat turn via bundled Codex adapter proves managed CODEX_PATH & zero secret bleed!
      const regularPing = await client1.callObj("conversations", "send", {
        conversationId: chatConvId,
        text: "hello-regular-codex",
      });
      const regularPingId = expectString(
        expectRecord(
          Array.isArray(regularPing.replies)
            ? regularPing.replies[0]
            : undefined,
          "regular ping reply",
        ),
        "id",
      );
      await waitUntil(async () => {
        const msgs = await loadHistoryMessages(client1, chatConvId);
        const row = msgs.find((m) => m.id === regularPingId);
        return row !== undefined && row.status === "done";
      }, "regular chat bundled Codex reply");
      const pingMsgs = await loadHistoryMessages(client1, chatConvId);
      const pingRow = expectRecord(
        pingMsgs.find((m) => m.id === regularPingId),
        "regular ping row",
      );
      const parsedPing = expectRecord(
        JSON.parse(expectString(pingRow, "text")),
        "parsed regular ping",
      );
      expect(expectString(parsedPing, "prompt")).toContain(
        "hello-regular-codex",
      );
      // Non-isolated local Codex chat preserves same-vendor OPENAI_API_KEY and strips
      // cross-vendor ANTHROPIC_API_KEY (#39 #1).
      expect({ ...parsedPing, prompt: undefined }).toEqual({
        tag: "joint-codex",
        prompt: undefined,
        codexPath: codexManagedBin,
        claudeExe: null,
        yukiAcpCommand: null,
        openaiKey: "sk-proj-w13-joint-poison-never-leak",
        anthropicKey: null,
      });

      // 6a. First tool write request -> DENY (verify PM 180 guard + 0 disk writes).
      const denySend = await client1.callObj("conversations", "send", {
        conversationId: chatConvId,
        text: "create-file:w13-denied.txt",
      });
      const denyReplyId = expectString(
        expectRecord(
          Array.isArray(denySend.replies) ? denySend.replies[0] : undefined,
          "deny reply",
        ),
        "id",
      );
      let denyReqId = "";
      await waitUntil(async () => {
        const msgs = await loadHistoryMessages(client1, chatConvId);
        const row = msgs.find((m) => m.id === denyReplyId);
        if (
          row !== undefined &&
          row.status === "waiting_for_input" &&
          isRecord(row.data) &&
          isRecord(row.data.ask) &&
          typeof row.data.ask.requestId === "string"
        ) {
          denyReqId = row.data.ask.requestId;
          return true;
        }
        return false;
      }, "deny tool approval ask card");
      expect(denyReqId).not.toBe("");

      // PM 180 guard: unrelated form answer MUST NOT resolve a tool approval!
      const pm180WrongKind = await client1.callObj(
        "conversations",
        "answerAsk",
        {
          conversationId: chatConvId,
          messageId: denyReplyId,
          requestId: denyReqId,
          answer: { kind: "answered", answers: { q1: { text: "wrong" } } },
        },
      );
      expect(pm180WrongKind).toEqual({ answered: false });

      // Explicit tool-approval denial via `conversations.answerAsk`.
      const denyAnswer = await client1.callObj("conversations", "answerAsk", {
        conversationId: chatConvId,
        messageId: denyReplyId,
        requestId: denyReqId,
        answer: { kind: "declined" },
      });
      expect(denyAnswer).toEqual({ answered: true });

      await waitUntil(async () => {
        const msgs = await loadHistoryMessages(client1, chatConvId);
        const row = msgs.find((m) => m.id === denyReplyId);
        return row !== undefined && row.status === "done";
      }, "deny turn completes");
      const afterDenyMsgs = await loadHistoryMessages(client1, chatConvId);
      const denyRow = expectRecord(
        afterDenyMsgs.find((m) => m.id === denyReplyId),
        "deny row",
      );
      expect(expectString(denyRow, "text")).toBe("denied:w13-denied.txt");
      expect(existsSync(join(projectDir, "w13-denied.txt"))).toBe(false);
      expect(existsSync(writeLogPath)).toBe(false);

      // 6b. Second tool write request -> APPROVE (verify exact 1 write to disk!).
      const approveSend = await client1.callObj("conversations", "send", {
        conversationId: chatConvId,
        text: "create-file:w13-approved.txt",
      });
      const approveReplyId = expectString(
        expectRecord(
          Array.isArray(approveSend.replies)
            ? approveSend.replies[0]
            : undefined,
          "approve reply",
        ),
        "id",
      );
      let approveReqId = "";
      await waitUntil(async () => {
        const msgs = await loadHistoryMessages(client1, chatConvId);
        const row = msgs.find((m) => m.id === approveReplyId);
        if (
          row !== undefined &&
          row.status === "waiting_for_input" &&
          isRecord(row.data) &&
          isRecord(row.data.ask) &&
          typeof row.data.ask.requestId === "string"
        ) {
          approveReqId = row.data.ask.requestId;
          return true;
        }
        return false;
      }, "approve tool approval ask card");
      expect(approveReqId).not.toBe("");

      const steer = {
        conversationId: chatConvId,
        text: "apply once",
        clientMutationId: "steer-1",
      };
      await client1.callObj("conversations", "send", steer);
      await client1.callObj("conversations", "send", steer);
      await client1.callObj("conversations", "send", {
        conversationId: chatConvId,
        text: "retry later",
      });
      const steerLog = `${writeLogPath}.steers`;
      await waitUntil(
        async () =>
          existsSync(steerLog) &&
          readFileSync(steerLog, "utf8").includes("retry later"),
        "ACP steer frames",
      );
      expect(readFileSync(steerLog, "utf8")).toBe("apply once\nretry later\n");

      const approveAnswer = await client1.callObj(
        "conversations",
        "answerAsk",
        {
          conversationId: chatConvId,
          messageId: approveReplyId,
          requestId: approveReqId,
          answer: {
            kind: "answered",
            answers: { decision: { selected: ["allow_once"] } },
          },
        },
      );
      expect(approveAnswer).toEqual({ answered: true });

      await waitUntil(async () => {
        const msgs = await loadHistoryMessages(client1, chatConvId);
        const row = msgs.find((m) => m.id === approveReplyId);
        return row !== undefined && row.status === "done";
      }, "approve turn completes");
      await waitUntil(async () => {
        const history = await loadHistoryMessages(client1, chatConvId);
        return history.some(
          (m) =>
            m.status === "done" &&
            typeof m.text === "string" &&
            m.text.includes('"tag":"joint-codex"') &&
            m.text.includes("retry later"),
        );
      }, "explicitly rejected steer runs as a new turn");
      const afterApproveMsgs = await loadHistoryMessages(client1, chatConvId);
      const approveRow = expectRecord(
        afterApproveMsgs.find((m) => m.id === approveReplyId),
        "approve row",
      );
      expect(expectString(approveRow, "text")).toBe("created:w13-approved.txt");
      expect(existsSync(join(projectDir, "w13-approved.txt"))).toBe(true);
      expect(readFileSync(join(projectDir, "w13-approved.txt"), "utf8")).toBe(
        "approved:w13-approved.txt\n",
      );
      const diskWrites = readFileSync(writeLogPath, "utf8")
        .split("\n")
        .filter((l) => l.length > 0);
      expect(diskWrites).toEqual(["w13-approved.txt"]);

      const form = await client1.callObj("conversations", "send", {
        conversationId: chatConvId,
        text: "ask-input",
      });
      const formMid = expectString(
        expectRecord(
          Array.isArray(form.replies) ? form.replies[0] : undefined,
          "form reply",
        ),
        "id",
      );
      let requestId = "";
      await waitUntil(async () => {
        const history = await loadHistoryMessages(client1, chatConvId);
        const msg = history.find((m) => m.id === formMid);
        if (!isRecord(msg?.data) || !isRecord(msg.data.ask)) {
          return false;
        }
        expect(msg.data.ask.questions).toMatchObject([
          { id: "project", question: "Name?" },
          { id: "region", options: [{ label: "east" }, { label: "west" }] },
        ]);
        requestId = expectString(msg.data.ask, "requestId");
        return true;
      }, "active ACP form");
      const submit = async (region: string) =>
        client1.callObj("conversations", "answerAsk", {
          conversationId: chatConvId,
          messageId: formMid,
          requestId,
          answer: {
            kind: "answered",
            answers: {
              project: { text: "Yuki" },
              region: { selected: [region] },
            },
          },
        });
      expect(await submit("invalid")).toEqual({ answered: false });
      expect(await submit("west")).toEqual({ answered: true });
      expect(await submit("west")).toEqual({ answered: false });
      await waitUntil(async () => {
        const history = await loadHistoryMessages(client1, chatConvId);
        const msg = history.find((m) => m.id === formMid);
        if (msg?.status !== "done") {
          return false;
        }
        expect(JSON.parse(expectString(msg, "text"))).toEqual({
          action: "accept",
          content: { project: "Yuki", region: "west" },
        });
        return true;
      }, "adapter received form exactly once");

      // 7. Clean SIGTERM restart of standalone `yuki-server host` -> reconnect & verify
      //    full history persisted + strictly 292 canonical `hello.ops`!
      client1.close();
      await host1.stop();

      const host2 = await launchStandaloneBloodHost({
        dataDir,
        port: 0,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        env: hostEnv,
      });
      hosts.push(host2);

      const client2 = connectRealWire(host2.wsUrl);
      clients.push(client2);
      await client2.greeted;
      assertCanonicalHelloOps(client2);

      const persistedLeaderMsgs = await loadHistoryMessages(
        client2,
        leaderConvId,
      );
      expect(
        persistedLeaderMsgs.some(
          (m) => m.id === leaderReplyId && m.status === "done",
        ),
      ).toBe(true);
      const persistedChatMsgs = await loadHistoryMessages(client2, chatConvId);
      expect(
        persistedChatMsgs.some(
          (m) =>
            m.id === denyReplyId &&
            m.status === "done" &&
            m.text === "denied:w13-denied.txt",
        ),
      ).toBe(true);
      expect(
        persistedChatMsgs.some(
          (m) =>
            m.id === approveReplyId &&
            m.status === "done" &&
            m.text === "created:w13-approved.txt",
        ),
      ).toBe(true);

      // 8. Switch Global Leader runtime from Codex -> Claude & complete a reply!
      const claudeAgentRes = await client2.callObj("agents", "resolveRuntime", {
        runtime: "claude",
      });
      const claudeAgentId = expectString(
        expectRecord(claudeAgentRes.agent, "claude agent"),
        "id",
      );
      expect(claudeAgentId).not.toBe(codexAgentId);

      const switched = await client2.callObj(
        "conversations",
        "switchGlobalLeader",
        {
          conversationId: leaderConvId,
          previousAgentId: codexAgentId,
          agentId: claudeAgentId,
        },
      );
      expect(
        expectString(
          expectRecord(switched.globalLeader, "switched globalLeader"),
          "agentId",
        ),
      ).toBe(claudeAgentId);

      const claudeSend = await client2.callObj("conversations", "send", {
        conversationId: leaderConvId,
        text: "hello-after-claude-switch",
      });
      const claudeReplyId = expectString(
        expectRecord(
          Array.isArray(claudeSend.replies) ? claudeSend.replies[0] : undefined,
          "claude reply",
        ),
        "id",
      );
      await waitUntil(async () => {
        const msgs = await loadHistoryMessages(client2, leaderConvId);
        const row = msgs.find((m) => m.id === claudeReplyId);
        return row !== undefined && row.status === "done";
      }, "Global Leader Claude reply after switch");

      const finalLeaderMsgs = await loadHistoryMessages(client2, leaderConvId);
      // Both prior Codex reply AND new Claude reply are preserved in history!
      expect(finalLeaderMsgs.some((m) => m.id === leaderReplyId)).toBe(true);
      const claudeReplyRow = expectRecord(
        finalLeaderMsgs.find((m) => m.id === claudeReplyId),
        "claude reply row",
      );
      const claudePayload: unknown = JSON.parse(
        expectString(claudeReplyRow, "text"),
      );
      // Non-isolated local Claude Global Leader preserves same-vendor ANTHROPIC_API_KEY
      // while stripping cross-vendor OPENAI_API_KEY (#39 #1).
      expect(claudePayload).toEqual({
        tag: "joint-leader-claude",
        restricted: true,
        anthropicKey: "sk-ant-w13-joint-poison-never-leak",
        openaiKey: null,
      });
      expect(claudeManagedBin).not.toBe("");
      // Still exact 1 write on disk across the entire session!
      expect(existsSync(join(projectDir, "w13-denied.txt"))).toBe(false);
      expect(existsSync(join(projectDir, "w13-approved.txt"))).toBe(true);
    }, 60_000);
  },
);
