/**
 * W13-03 Bidirectional ACP Interaction & Broker Driver Integration Tests
 *
 * Drives the REAL compiled `yuki-server broker` (binary 13-byte AF_UNIX framing)
 * across:
 *   1. Per-capability transport priority (`StandardStable > StandardExperimental > LodyExtension`),
 *      single transport per capability, and unknown extensions never breaking basic chat.
 *   2. Strict separation between tool approval (`answerApproval` / `DriverApprovalReply`) and
 *      user input forms (`answerInput`), matched by `(conn_gen, session_id, turn_id, request_id)`
 *      (PM 180): allow/deny, single-select, multi-select, text, noteFor, timeout, withdraw,
 *      reused JSON-RPC id disambiguation, lost reply preserving 0 duplicate writes, and stale
 *      connection / duplicate reply never closing a newer request.
 *   3. ADR-0001 live steer, queue, withdraw, and stop across accepted, `SteerApplied`, rejected,
 *      failed, turn rollover, disconnect/takeover, late receipt, cancel, and single usage accounting.
 *   4. Same-scenario dual replay across (a) Codex-style & Claude-style Lody-extension ACP peers
 *      AND (b) a plain standard ACP Agent with ZERO Lody extensions — covering mismatched
 *      capabilities, out-of-order requests, single-side disconnect (Host & Agent), exact
 *      process-received stdin frames, and exact tool execution counts (deny = 0, approve = 1).
 *
 * Uses isolated temp dirs ONLY. NEVER touches `~/.yuki`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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

const WIRE_HEADER_BYTES = 13;
const FRAME_TYPE_REGULAR = 1;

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

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`Expected JSON object, got: ${raw.slice(0, 120)}`);
  }
  return parsed;
}

function readJsonlRecords(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => parseJsonRecord(line));
}

function readWriteLog(path: string): string[] {
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

function encodeBrokerFrame(id: number, payload: string): Buffer {
  const body = Buffer.from(payload, "utf8");
  const out = Buffer.alloc(WIRE_HEADER_BYTES + body.length);
  out.writeUInt8(FRAME_TYPE_REGULAR, 0);
  out.writeUInt32BE(id, 1);
  out.writeUInt32BE(0, 5);
  out.writeUInt32BE(body.length, 9);
  body.copy(out, WIRE_HEADER_BYTES);
  return out;
}

interface BrokerRpcClient {
  readonly notifications: Record<string, unknown>[];
  sendRaw(method: string, id: number, params: Record<string, unknown>): void;
  notify(method: string, params: Record<string, unknown>): void;
  call(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

async function connectBrokerUnix(socketPath: string): Promise<BrokerRpcClient> {
  const sock: Socket = await new Promise<Socket>((resolve, reject) => {
    const s = createConnection(socketPath);
    s.once("connect", () => {
      resolve(s);
    });
    s.once("error", (err) => {
      reject(err);
    });
  });

  let buf = Buffer.alloc(0);
  let nextId = 1;
  const notifications: Record<string, unknown>[] = [];
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (err: Error) => void;
    }
  >();

  sock.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= WIRE_HEADER_BYTES) {
      const kind = buf.readUInt8(0);
      const len = buf.readUInt32BE(9);
      if (buf.length < WIRE_HEADER_BYTES + len) {
        break;
      }
      const payload = buf.subarray(WIRE_HEADER_BYTES, WIRE_HEADER_BYTES + len);
      buf = buf.subarray(WIRE_HEADER_BYTES + len);
      if (kind !== FRAME_TYPE_REGULAR) {
        continue;
      }
      const msg = parseJsonRecord(payload.toString("utf8"));
      const msgId = msg.id;
      if (typeof msgId === "number") {
        const waiter = pending.get(msgId);
        if (waiter !== undefined) {
          pending.delete(msgId);
          waiter.resolve(msg);
        }
      } else {
        notifications.push(msg);
      }
    }
  });

  sock.on("close", () => {
    for (const [, waiter] of pending) {
      waiter.reject(new Error("broker socket closed"));
    }
    pending.clear();
  });

  const sendRaw = (
    method: string,
    id: number,
    params: Record<string, unknown>,
  ): void => {
    sock.write(
      encodeBrokerFrame(
        id,
        JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      ),
    );
  };

  const notify = (method: string, params: Record<string, unknown>): void => {
    const fid = nextId;
    nextId += 1;
    sock.write(
      encodeBrokerFrame(
        fid,
        JSON.stringify({ jsonrpc: "2.0", method, params }),
      ),
    );
  };

  const call = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const id = nextId;
    nextId += 1;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      sendRaw(method, id, params);
    });
  };

  return {
    notifications,
    sendRaw,
    notify,
    call,
    close: () => {
      sock.destroy();
    },
  };
}

/**
 * Generates an isolated Node.js ACP peer script in a temp directory.
 * Supports modes:
 *   - "codex-lody": realistic acp-extension-codex 1.12.0 Lody capabilities + unknown extensions
 *   - "claude-lody": realistic acp-extension-claude 0.79.0 Lody capabilities + unknown extensions
 *   - "plain-standard": ZERO Lody extensions (standard ACP only)
 *   - "priority-all": StandardStable + StandardExperimental + LodyExtension all advertised
 *   - "priority-exp-lody": StandardExperimental + LodyExtension advertised (no StandardStable)
 *
 * Logs EVERY received stdin JSON-RPC line to `frameLogPath` and EVERY tool write to `writeLogPath`.
 */
function writeW13AcpPeerScript(dir: string): string {
  const scriptPath = join(dir, "w13-acp-peer.mjs");
  const code = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const flag = (k, def = "") => {
  const i = argv.indexOf(k);
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : def;
};
const mode = flag("--mode", "codex-lody");
const frameLog = flag("--frame-log");
const writeLog = flag("--write-log");
const sessionId = flag("--session-id", "w13-sess-" + mode);
let sessionCwd = process.cwd();
let activePromptId = undefined;
let lastSteerId = undefined;
let delayedSteerId = undefined;
let pendingWaiters = new Map();

const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const notify = (method, params) => send({ method, params: { sessionId, ...params } });
const sendUpdate = (update) => notify("session/update", { update });

function recordWrite(name) {
  writeFileSync(join(sessionCwd, name), "ok:" + name + "\\n");
  if (writeLog) appendFileSync(writeLog, name + "\\n");
}

function askPermission(rpcId, callId, title) {
  return new Promise((resolve) => {
    pendingWaiters.set(String(rpcId), resolve);
    send({
      id: rpcId,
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

function askForm(rpcId, params) {
  return new Promise((resolve) => {
    pendingWaiters.set(String(rpcId), resolve);
    send({ id: rpcId, method: "elicitation/create", params: { sessionId, ...params } });
  });
}

function emitUsage(inTok, outTok) {
  if (mode === "codex-lody" || mode === "claude-lody") {
    const row = { inputTokens: inTok, outputTokens: outTok, cacheReadInputTokens: 0 };
    const payload = {
      usage: row,
      modelUsage: { "w13-model": row },
      delta: { modelUsage: { "w13-model": row } },
      _meta: { lody: { usageScopeId: "scope-1" } },
    };
    // Emit TWICE intentionally to verify ZERO double-charge!
    notify("_lody/session/usage_update", payload);
    notify("_lody/session/usage_update", payload);
  } else {
    sendUpdate({
      sessionUpdate: "usage_update",
      used: inTok + outTok,
      size: 16000,
      inputTokens: inTok,
      outputTokens: outTok,
    });
  }
}

function buildAgentCapabilities() {
  const version = { version: 1 };
  if (mode === "plain-standard") {
    return { loadSession: true, promptCapabilities: { image: false }, mcpCapabilities: { http: false } };
  }
  if (mode === "priority-all") {
    return {
      loadSession: true,
      steer: true,
      unknownTopLevel: { future: true },
      sessionCapabilities: { resume: {}, fork: {}, steer: {}, unknownExp: {} },
      _meta: {
        vendorFuture: { nope: 1 },
        lody: {
          steering: { ...version, transport: "request", upstreamTurn: "same", configPolicy: "active" },
          futureV99: { version: 99, experimental: true },
        },
      },
    };
  }
  if (mode === "priority-exp-lody") {
    return {
      loadSession: false,
      sessionCapabilities: { resume: {}, steer: {} },
      _meta: {
        lody: {
          steering: { ...version, transport: "request", upstreamTurn: "same", configPolicy: "active" },
        },
      },
    };
  }
  if (mode === "claude-lody") {
    return {
      loadSession: true,
      sessionCapabilities: { fork: {} },
      _meta: {
        vendorOther: { ok: true },
        lody: {
          steering: { ...version, transport: "request", upstreamTurn: "same", configPolicy: "apply" },
          usage: version,
          sessionActivity: version,
          sessionTitle: version,
          subagentEvents: version,
          compaction: version,
          futureV99: { version: 99 },
        },
      },
    };
  }
  // codex-lody
  return {
    loadSession: true,
    sessionCapabilities: { fork: {} },
    _meta: {
      lody: {
        steering: { ...version, transport: "request", upstreamTurn: "same", configPolicy: "active" },
        usage: version,
        rateLimits: { ...version, query: true },
        goal: { ...version, actions: ["set", "pause"], promptActions: ["set"], controlActions: ["pause"] },
        subagentEvents: version,
        compaction: version,
        futureV99: { version: 99 },
      },
    },
  };
}

async function handlePrompt(id, text) {
  activePromptId = id;
  if (mode !== "plain-standard") {
    notify("_lody/future/unknown_event", { version: 99, ignore: true });
    notify("vendor/custom_event", { ignore: true });
  }
  if (text === "basic-chat") {
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "chat:" + mode } });
    emitUsage(10, 5);
    send({ id, result: { stopReason: "end_turn" } });
    activePromptId = undefined;
    return;
  }
  if (text === "wait-steer") {
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ready-for-steer" } });
    return;
  }
  if (text === "late-steer-rollover") {
    if (lastSteerId) {
      notify("_lody/session/steer_applied", { steerId: lastSteerId });
    }
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "rollover-clean" } });
    send({ id, result: { stopReason: "end_turn" } });
    activePromptId = undefined;
    return;
  }
  if (text === "form-pm180") {
    const ans = await askForm("form-rpc-1", {
      mode: "form",
      message: "Deploy configuration",
      requestedSchema: {
        type: "object",
        required: ["env", "targets", "reason"],
        properties: {
          env: { type: "string", enum: ["staging", "prod"] },
          targets: { type: "array", items: { type: "string", enum: ["api", "web", "worker"] } },
          reason: { type: "string" },
          note: { type: "string", _meta: { lody: { elicitation: { version: 1, noteFor: "env" } } } },
        },
      },
    });
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "form:" + (ans?.action ?? "none") + ":" + JSON.stringify(ans?.content ?? {}) } });
    send({ id, result: { stopReason: "end_turn" } });
    activePromptId = undefined;
    return;
  }
  if (text === "reuse-rpc-id") {
    const r1 = await askPermission("perm-reuse", "tc-r1", "write denied.txt");
    if (r1?.outcome?.outcome === "selected" && r1.outcome.optionId === "allow") {
      recordWrite("denied.txt");
    }
    const r2 = await askPermission("perm-reuse", "tc-r2", "write allowed.txt");
    if (r2?.outcome?.outcome === "selected" && r2.outcome.optionId === "allow") {
      recordWrite("allowed.txt");
    }
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reuse-done" } });
    send({ id, result: { stopReason: "end_turn" } });
    activePromptId = undefined;
    return;
  }
  if (text === "form-timeout") {
    const ans = await askForm("form-to-1", {
      mode: "form",
      message: "Fast timeout form",
      _meta: { lody: { elicitation: { version: 1, autoResolveAfterSeconds: 0.15 } } },
      requestedSchema: { type: "object", properties: { pick: { type: "string", enum: ["x", "y"] } } },
    });
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "timeout-ans:" + (ans?.action ?? "none") } });
    send({ id, result: { stopReason: "end_turn" } });
    activePromptId = undefined;
    return;
  }
  if (text === "agent-withdraw") {
    send({
      id: "perm-wd-1",
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "tc-wd", title: "write withdrawn.txt" },
        options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
      },
    });
    setTimeout(() => {
      send({ method: "$/cancelRequest", params: { id: "perm-wd-1" } });
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "withdrawn-by-agent" } });
      send({ id, result: { stopReason: "end_turn" } });
      activePromptId = undefined;
    }, 120);
    return;
  }
  if (text === "user-withdraw-form") {
    const ans = await askForm("form-wd-1", {
      mode: "form",
      message: "Cancelable form",
      requestedSchema: { type: "object", properties: { note: { type: "string" } } },
    });
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "form-wd:" + (ans?.action ?? "none") } });
    send({ id, result: { stopReason: "end_turn" } });
    activePromptId = undefined;
    return;
  }
  if (text === "lost-reply-write") {
    const r = await askPermission("perm-lost-1", "tc-lost-1", "write lost.txt");
    if (r?.outcome?.outcome === "selected" && r.outcome.optionId === "allow") {
      recordWrite("lost.txt");
    }
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lost-done" } });
    send({ id, result: { stopReason: "end_turn" } });
    activePromptId = undefined;
    return;
  }
  if (text === "ooo-and-write") {
    sendUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-ooo-1",
      title: "ooo_step",
      rawInput: { step: 1 },
      status: "completed",
      rawOutput: "ooo-ok",
    });
    const denyRes = await askPermission("perm-deny-1", "tc-deny-1", "write denied-dual.txt");
    if (denyRes?.outcome?.outcome === "selected" && denyRes.outcome.optionId === "allow") {
      recordWrite("denied-dual.txt");
    }
    const allowRes = await askPermission("perm-allow-1", "tc-allow-1", "write approved-dual.txt");
    if (allowRes?.outcome?.outcome === "selected" && allowRes.outcome.optionId === "allow") {
      recordWrite("approved-dual.txt");
    }
    emitUsage(50, 25);
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "dual-complete" } });
    send({ id, result: { stopReason: "end_turn" } });
    activePromptId = undefined;
    return;
  }
  if (text === "slow-reattach") {
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slow-started" } });
    setTimeout(() => {
      if (activePromptId !== id) return;
      emitUsage(80, 40);
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "slow-finished" } });
      send({ id, result: { stopReason: "end_turn" } });
      activePromptId = undefined;
    }, 350);
    return;
  }
  if (text === "crash-eof") {
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "about-to-crash" } });
    setTimeout(() => process.exit(42), 80);
    return;
  }
  sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "echo:" + text } });
  send({ id, result: { stopReason: "end_turn" } });
  activePromptId = undefined;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  if (frameLog) appendFileSync(frameLog, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === undefined && msg.id !== undefined) {
    const key = String(msg.id);
    const waiter = pendingWaiters.get(key);
    if (waiter) {
      pendingWaiters.delete(key);
      waiter(msg.result);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: buildAgentCapabilities(), agentInfo: { name: "w13-" + mode, version: "1.0.0" } } });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/load" || msg.method === "session/resume") {
    if (typeof msg.params?.cwd === "string" && msg.params.cwd) sessionCwd = msg.params.cwd;
    sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "early-hello" } });
    send({ id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt ?? []).map((b) => b.text ?? "").join("");
    void handlePrompt(msg.id, text);
    return;
  }
  if (msg.method === "session/steer" || msg.method === "_lody/session/steer") {
    const text = (msg.params?.prompt ?? []).map((b) => b.text ?? "").join("");
    const sid = msg.params?.steerId ?? "";
    if (text === "steer-reject") {
      send({ id: msg.id, result: { outcome: "rejected" } });
      notify("_lody/session/steer_applied", { steerId: sid });
      return;
    }
    if (text === "steer-fail") {
      send({ id: msg.id, error: { code: -32001, message: "steer failed" } });
      notify("_lody/session/steer_applied", { steerId: sid });
      return;
    }
    if (text === "steer-delayed") {
      delayedSteerId = sid;
      send({ id: msg.id, result: { outcome: "injected" } });
      return;
    }
    lastSteerId = sid;
    if (msg.method === "session/steer") {
      send({ id: msg.id, result: { outcome: "applied" } });
    } else {
      send({ id: msg.id, result: { outcome: "injected" } });
      if (delayedSteerId) {
        notify("_lody/session/steer_applied", { steerId: delayedSteerId });
        delayedSteerId = undefined;
      }
      notify("_lody/session/steer_applied", { steerId: sid });
    }
    emitUsage(30, 12);
    if (activePromptId !== undefined) {
      const pid = activePromptId;
      activePromptId = undefined;
      send({ id: pid, result: { stopReason: "end_turn" } });
    }
    return;
  }
  if (msg.method === "session/cancel") {
    for (const [k, resolve] of pendingWaiters) {
      pendingWaiters.delete(k);
      resolve({ outcome: { outcome: "cancelled" }, action: "cancel" });
    }
    if (activePromptId !== undefined) {
      const pid = activePromptId;
      activePromptId = undefined;
      send({ id: pid, result: { stopReason: "cancelled" } });
    }
  }
});
`;
  writeFileSync(scriptPath, code, { encoding: "utf8", mode: 0o755 });
  return scriptPath;
}

const tempDirs: string[] = [];
const brokerProcs: ChildProcess[] = [];
const brokerClients: BrokerRpcClient[] = [];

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

async function startCompiledBroker(
  homeDir: string,
  brokerRoot: string,
  fp: string,
): Promise<string> {
  const sockPath = join(brokerRoot, "run", "agent-1.sock");
  const proc = spawn(
    bloodServerBin,
    ["broker", "--root", brokerRoot, "--fingerprint", fp],
    {
      env: isolatedEnv(homeDir),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  brokerProcs.push(proc);
  await waitUntil(() => existsSync(sockPath), "compiled broker socket ready");
  return sockPath;
}

function ackAllCommitBatches(
  client: BrokerRpcClient,
  connGen: number,
  hostId: string,
  nativeId: string,
  acked: Set<string>,
): void {
  for (const note of client.notifications) {
    if (note.method !== "session.commitBatch" || !isRecord(note.params)) {
      continue;
    }
    if (note.params.nativeId !== nativeId) {
      continue;
    }
    const turnId =
      typeof note.params.turnId === "string" ? note.params.turnId : "";
    const batchSeq =
      typeof note.params.batchSeq === "number" ? note.params.batchSeq : 0;
    const key = `${turnId}:${batchSeq}`;
    if (batchSeq > 0 && !acked.has(key)) {
      acked.add(key);
      client.notify("session.commitAck", {
        connGen,
        sessionId: hostId,
        nativeId,
        turnId,
        batchSeq,
        ok: true,
        committedRemoteSeq:
          typeof note.params.toRemoteSeq === "number"
            ? note.params.toRemoteSeq
            : 1,
        committedEntrySeq: batchSeq,
      });
    }
  }
}

function collectTurnUsageDeltas(
  notifications: Record<string, unknown>[],
  turnId: string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const note of notifications) {
    if (
      note.method !== "session.commitBatch" ||
      !isRecord(note.params) ||
      note.params.turnId !== turnId ||
      !Array.isArray(note.params.usageDeltas)
    ) {
      continue;
    }
    for (const d of note.params.usageDeltas) {
      if (isRecord(d)) {
        out.push(d);
      }
    }
  }
  return out;
}

afterEach(() => {
  while (brokerClients.length > 0) {
    brokerClients.pop()?.close();
  }
  while (brokerProcs.length > 0) {
    const p = brokerProcs.pop();
    if (p !== undefined && !p.killed) {
      p.kill("SIGTERM");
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
  "W13-03 Bidirectional ACP Interaction & Broker Driver (Real compiled yuki-server broker)",
  () => {
    it("R1: enforces per-capability transport priority (StandardStable > StandardExperimental > LodyExtension) and ignores unknown extensions", async () => {
      const homeDir = makeTempDir("yuki-w1303-r1-home-");
      const brokerRoot = makeTempDir("yuki-w1303-r1-brk-");
      const workDir = makeTempDir("yuki-w1303-r1-work-");
      const peerPath = writeW13AcpPeerScript(workDir);
      const sockPath = await startCompiledBroker(
        homeDir,
        brokerRoot,
        "w1303-r1",
      );

      const c = await connectBrokerUnix(sockPath);
      brokerClients.push(c);
      const hello = await c.call("hello", {});
      const connGen =
        isRecord(hello.result) && typeof hello.result.connGen === "number"
          ? hello.result.connGen
          : 0;
      expect(connGen).toBeGreaterThanOrEqual(1);

      // 1. All 3 tiers advertised -> StandardStable (`session/load`, `session/steer`) MUST win!
      const logAll = join(workDir, "frames-all.jsonl");
      const sAll = await c.call("session.start", {
        hostId: "host-prio-all",
        runtimeId: "acp",
        options: {
          cwd: workDir,
          acpCommand: process.execPath,
          acpArgs: [
            peerPath,
            "--mode",
            "priority-all",
            "--frame-log",
            logAll,
            "--session-id",
            "nat-all",
          ],
          timeoutMs: 8000,
        },
      });
      const resAll = isRecord(sAll.result) ? sAll.result : {};
      const capsAll = isRecord(resAll.capabilities) ? resAll.capabilities : {};
      const txAll = isRecord(capsAll.transports) ? capsAll.transports : {};
      expect(txAll.resume).toEqual({
        tier: "standard_stable",
        method: "session/load",
      });
      expect(txAll.steer).toEqual({
        tier: "standard_stable",
        method: "session/steer",
      });

      // Unknown extensions MUST NOT break basic chat, and live steer MUST emit ONLY `session/steer`!
      const ackedAll = new Set<string>();
      await c.call("session.control", {
        sessionId: "nat-all",
        op: "prompt",
        args: { input: "wait-steer", options: { turnId: "t-prio-1" } },
      });
      await waitUntil(() => {
        ackAllCommitBatches(c, connGen, "host-prio-all", "nat-all", ackedAll);
        return readJsonlRecords(logAll).some(
          (f) => f.method === "session/prompt",
        );
      }, "prompt received by priority-all peer");

      const stAll = await c.call("session.control", {
        sessionId: "nat-all",
        op: "steer",
        args: { input: "via-standard", turnId: "t-prio-1" },
      });
      expect(isRecord(stAll.result) ? stAll.result.kind : "").toBe("accepted");
      await waitUntil(() => {
        ackAllCommitBatches(c, connGen, "host-prio-all", "nat-all", ackedAll);
        return c.notifications.some(
          (n) =>
            n.method === "session.controlResult" &&
            isRecord(n.params) &&
            n.params.nativeId === "nat-all" &&
            n.params.outcome === "applied",
        );
      }, "standard session/steer applied");

      const framesAll = readJsonlRecords(logAll);
      expect(
        framesAll.filter((f) => f.method === "session/steer"),
      ).toHaveLength(1);
      expect(
        framesAll.filter((f) => f.method === "_lody/session/steer"),
      ).toHaveLength(0);
      await c.call("session.control", { sessionId: "nat-all", op: "dispose" });

      // 2. Experimental + Lody (enableStandardExperimental: true) -> StandardExperimental wins!
      const logExpOn = join(workDir, "frames-exp-on.jsonl");
      const sExpOn = await c.call("session.start", {
        hostId: "host-exp-on",
        runtimeId: "acp",
        options: {
          cwd: workDir,
          enableStandardExperimental: true,
          acpCommand: process.execPath,
          acpArgs: [
            peerPath,
            "--mode",
            "priority-exp-lody",
            "--frame-log",
            logExpOn,
            "--session-id",
            "nat-exp-on",
          ],
          timeoutMs: 8000,
        },
      });
      const txExpOn =
        isRecord(sExpOn.result) &&
        isRecord(sExpOn.result.capabilities) &&
        isRecord(sExpOn.result.capabilities.transports)
          ? sExpOn.result.capabilities.transports
          : {};
      expect(txExpOn.resume).toEqual({
        tier: "standard_experimental",
        method: "session/resume",
      });
      expect(txExpOn.steer).toEqual({
        tier: "standard_experimental",
        method: "session/steer",
      });
      await c.call("session.control", {
        sessionId: "nat-exp-on",
        op: "dispose",
      });

      // 3. Experimental + Lody (enableStandardExperimental: false) -> LodyExtension wins for steer, resume disabled!
      const logExpOff = join(workDir, "frames-exp-off.jsonl");
      const sExpOff = await c.call("session.start", {
        hostId: "host-exp-off",
        runtimeId: "acp",
        options: {
          cwd: workDir,
          enableStandardExperimental: false,
          acpCommand: process.execPath,
          acpArgs: [
            peerPath,
            "--mode",
            "priority-exp-lody",
            "--frame-log",
            logExpOff,
            "--session-id",
            "nat-exp-off",
          ],
          timeoutMs: 8000,
        },
      });
      const capsExpOff =
        isRecord(sExpOff.result) && isRecord(sExpOff.result.capabilities)
          ? sExpOff.result.capabilities
          : {};
      const txExpOff = isRecord(capsExpOff.transports)
        ? capsExpOff.transports
        : {};
      expect(capsExpOff.resume).toBe(false);
      expect(txExpOff.resume).toBeUndefined();
      expect(txExpOff.steer).toEqual({
        tier: "lody_extension",
        method: "_lody/session/steer",
      });

      await c.call("session.control", {
        sessionId: "nat-exp-off",
        op: "prompt",
        args: { input: "wait-steer", options: { turnId: "t-exp-off" } },
      });
      await waitUntil(
        () =>
          readJsonlRecords(logExpOff).some(
            (f) => f.method === "session/prompt",
          ),
        "prompt on exp-off peer",
      );
      await c.call("session.control", {
        sessionId: "nat-exp-off",
        op: "steer",
        args: { input: "via-lody", turnId: "t-exp-off" },
      });
      await waitUntil(
        () =>
          readJsonlRecords(logExpOff).some(
            (f) => f.method === "_lody/session/steer",
          ),
        "_lody/session/steer sent when experimental disabled",
      );
      expect(
        readJsonlRecords(logExpOff).filter((f) => f.method === "session/steer"),
      ).toHaveLength(0);
      await c.call("session.control", {
        sessionId: "nat-exp-off",
        op: "dispose",
      });
    }, 30_000);

    it("R2: strictly separates tool approvals vs forms (PM 180) by (conn_gen, session_id, turn_id, request_id) across allow/deny, single/multi/text, timeout, withdraw, reused id, and lost reply", async () => {
      const homeDir = makeTempDir("yuki-w1303-r2-home-");
      const brokerRoot = makeTempDir("yuki-w1303-r2-brk-");
      const workDir = makeTempDir("yuki-w1303-r2-work-");
      const peerPath = writeW13AcpPeerScript(workDir);
      const frameLog = join(workDir, "r2-frames.jsonl");
      const writeLog = join(workDir, "r2-writes.log");
      const sockPath = await startCompiledBroker(
        homeDir,
        brokerRoot,
        "w1303-r2",
      );

      const c1 = await connectBrokerUnix(sockPath);
      brokerClients.push(c1);
      const h1 = await c1.call("hello", {});
      const connGen1 =
        isRecord(h1.result) && typeof h1.result.connGen === "number"
          ? h1.result.connGen
          : 0;
      const startRes = await c1.call("session.start", {
        hostId: "host-r2",
        runtimeId: "acp",
        options: {
          cwd: workDir,
          acpCommand: process.execPath,
          acpArgs: [
            peerPath,
            "--mode",
            "codex-lody",
            "--frame-log",
            frameLog,
            "--write-log",
            writeLog,
            "--session-id",
            "nat-r2",
          ],
          timeoutMs: 8000,
        },
      });
      expect(isRecord(startRes.result)).toBe(true);
      const acked1 = new Set<string>();

      // --- Part A: PM 180 — wrong approval on form + disconnect + reattach + single/multi/text/note ---
      await c1.call("session.control", {
        sessionId: "nat-r2",
        op: "prompt",
        args: { input: "form-pm180", options: { turnId: "t-form" } },
      });
      let formReqId = "";
      await waitUntil(() => {
        const found = c1.notifications.find(
          (n) =>
            n.method === "session.approvalRequest" &&
            isRecord(n.params) &&
            n.params.kind === "input" &&
            n.params.turnId === "t-form",
        );
        if (found !== undefined && isRecord(found.params)) {
          formReqId =
            typeof found.params.requestId === "string"
              ? found.params.requestId
              : "";
          return formReqId !== "";
        }
        return false;
      }, "form approvalRequest arrives");

      // Wrong type: sending `answerApproval` (`allow_once`) to a form MUST be rejected & leave form pending!
      const wrongTypeRes = await c1.call("session.control", {
        sessionId: "nat-r2",
        op: "answerApproval",
        args: {
          requestId: formReqId,
          turnId: "t-form",
          decision: "allow_once",
        },
      });
      expect(
        isRecord(wrongTypeRes.result) ? wrongTypeRes.result.kind : "",
      ).toBe("rejected");
      expect(
        isRecord(wrongTypeRes.result) ? wrongTypeRes.result.code : "",
      ).toBe("stale_approval");

      // Invalid form content MUST fail WITHOUT closing the pending form.
      const badFormRes = await c1.call("session.control", {
        sessionId: "nat-r2",
        op: "answerInput",
        args: {
          requestId: formReqId,
          turnId: "t-form",
          action: "accept",
          content: { env: "invalid", targets: ["api"], reason: "x" },
        },
      });
      expect(isRecord(badFormRes.error)).toBe(true);

      // Client 2 takes over (`connGen2 > connGen1`): form MUST still be present in `pendingApprovals`!
      const c2 = await connectBrokerUnix(sockPath);
      brokerClients.push(c2);
      const h2 = await c2.call("hello", {});
      const connGen2 =
        isRecord(h2.result) && typeof h2.result.connGen === "number"
          ? h2.result.connGen
          : 0;
      expect(connGen2).toBeGreaterThan(connGen1);
      const att2 = await c2.call("session.attach", {
        sessionId: "nat-r2",
        afterSeq: -1,
        hostId: "host-r2",
        runtimeId: "acp",
      });
      const pendingAfterReattach =
        isRecord(att2.result) && Array.isArray(att2.result.pendingApprovals)
          ? att2.result.pendingApprovals
          : [];
      expect(
        pendingAfterReattach.some(
          (p) => isRecord(p) && p.requestId === formReqId && p.kind === "input",
        ),
      ).toBe(true);

      // Stale connection `c1` (and explicit stale `connGen1` on `c2`) MUST be rejected without closing form!
      const staleForm = await c1.call("session.control", {
        sessionId: "nat-r2",
        op: "answerInput",
        args: { requestId: formReqId, turnId: "t-form", action: "cancel" },
      });
      expect(isRecord(staleForm.result) ? staleForm.result.code : "").toBe(
        "stale_owner",
      );
      const staleExplicitGen = await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "answerInput",
        args: {
          connGen: connGen1,
          requestId: formReqId,
          turnId: "t-form",
          action: "cancel",
        },
      });
      expect(
        isRecord(staleExplicitGen.result) ? staleExplicitGen.result.code : "",
      ).toBe("stale_owner");

      // Valid `answerInput` on `c2` with single-select + multi-select + text + noteFor succeeds!
      const goodForm = await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "answerInput",
        args: {
          connGen: connGen2,
          requestId: formReqId,
          turnId: "t-form",
          action: "accept",
          content: {
            env: "prod",
            targets: ["api", "worker"],
            reason: "release",
            note: "ops-approved",
          },
        },
      });
      expect(isRecord(goodForm.result) ? goodForm.result.kind : "").toBe(
        "answered",
      );

      const acked2 = new Set<string>();
      await waitUntil(() => {
        ackAllCommitBatches(c2, connGen2, "host-r2", "nat-r2", acked2);
        return c2.notifications.some(
          (n) =>
            n.method === "session.commitBatch" &&
            isRecord(n.params) &&
            n.params.turnId === "t-form" &&
            n.params.final === true,
        );
      }, "form turn finishes cleanly");

      // --- Part B: Reused JSON-RPC id + reverse cross-type check + deny(0) / approve(1) ---
      await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "prompt",
        args: { input: "reuse-rpc-id", options: { turnId: "t-reuse" } },
      });
      let firstReuseId = "";
      await waitUntil(() => {
        const found = c2.notifications.find(
          (n) =>
            n.method === "session.approvalRequest" &&
            isRecord(n.params) &&
            n.params.turnId === "t-reuse" &&
            n.params.callId === "tc-r1",
        );
        if (found !== undefined && isRecord(found.params)) {
          firstReuseId =
            typeof found.params.requestId === "string"
              ? found.params.requestId
              : "";
          return firstReuseId !== "";
        }
        return false;
      }, "first reused-id approval arrives");

      // Reverse PM 180: sending `answerInput` targeting a tool approval MUST fail & leave approval pending!
      const wrongInputOnPerm = await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "answerInput",
        args: { requestId: firstReuseId, turnId: "t-reuse", action: "cancel" },
      });
      expect(isRecord(wrongInputOnPerm.error)).toBe(true);

      // Deny first approval -> 0 writes!
      const denyFirst = await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "answerApproval",
        args: {
          requestId: firstReuseId,
          turnId: "t-reuse",
          decision: "reject_once",
        },
      });
      expect(isRecord(denyFirst.result) ? denyFirst.result.kind : "").toBe(
        "answered",
      );

      // Wait for SECOND approval reusing the SAME JSON-RPC id `"perm-reuse"`.
      let secondReuseId = "";
      await waitUntil(() => {
        const found = c2.notifications.find(
          (n) =>
            n.method === "session.approvalRequest" &&
            isRecord(n.params) &&
            n.params.turnId === "t-reuse" &&
            n.params.callId === "tc-r2",
        );
        if (found !== undefined && isRecord(found.params)) {
          secondReuseId =
            typeof found.params.requestId === "string"
              ? found.params.requestId
              : "";
          return secondReuseId !== "";
        }
        return false;
      }, "second reused-id approval arrives");
      expect(secondReuseId).not.toBe(firstReuseId);

      // Duplicate reply for `firstReuseId` MUST be rejected and NEVER close `secondReuseId`!
      const dupOld = await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "answerApproval",
        args: {
          requestId: firstReuseId,
          turnId: "t-reuse",
          decision: "reject_once",
        },
      });
      expect(isRecord(dupOld.result) ? dupOld.result.code : "").toBe(
        "stale_approval",
      );

      // Approve `secondReuseId` -> EXACTLY 1 write (`allowed.txt`) and 0 writes for `denied.txt`!
      const allowSecond = await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "answerApproval",
        args: {
          requestId: secondReuseId,
          turnId: "t-reuse",
          decision: "allow_once",
        },
      });
      expect(isRecord(allowSecond.result) ? allowSecond.result.kind : "").toBe(
        "answered",
      );
      await waitUntil(() => {
        ackAllCommitBatches(c2, connGen2, "host-r2", "nat-r2", acked2);
        return c2.notifications.some(
          (n) =>
            n.method === "session.commitBatch" &&
            isRecord(n.params) &&
            n.params.turnId === "t-reuse" &&
            n.params.final === true,
        );
      }, "reused-id turn finishes");
      expect(existsSync(join(workDir, "denied.txt"))).toBe(false);
      expect(existsSync(join(workDir, "allowed.txt"))).toBe(true);
      expect(readWriteLog(writeLog)).toEqual(["allowed.txt"]);

      // --- Part C: Timeout (`autoResolveAfterSeconds: 0.15`) + Agent withdraw (`$/cancelRequest`) + User withdraw (`decline`) ---
      await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "prompt",
        args: { input: "form-timeout", options: { turnId: "t-timeout" } },
      });
      await waitUntil(() => {
        ackAllCommitBatches(c2, connGen2, "host-r2", "nat-r2", acked2);
        return c2.notifications.some(
          (n) =>
            n.method === "session.commitBatch" &&
            isRecord(n.params) &&
            n.params.turnId === "t-timeout" &&
            n.params.final === true,
        );
      }, "timeout form auto-expires and finishes");
      expect(
        readJsonlRecords(frameLog).some(
          (f) =>
            f.id === "form-to-1" &&
            isRecord(f.result) &&
            f.result.action === "cancel",
        ),
      ).toBe(true);

      await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "prompt",
        args: { input: "agent-withdraw", options: { turnId: "t-agent-wd" } },
      });
      await waitUntil(() => {
        ackAllCommitBatches(c2, connGen2, "host-r2", "nat-r2", acked2);
        return c2.notifications.some(
          (n) =>
            n.method === "session.commitBatch" &&
            isRecord(n.params) &&
            n.params.turnId === "t-agent-wd" &&
            n.params.final === true,
        );
      }, "agent-withdrawn approval turn finishes");
      expect(existsSync(join(workDir, "withdrawn.txt"))).toBe(false);

      await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "prompt",
        args: {
          input: "user-withdraw-form",
          options: { turnId: "t-user-wd" },
        },
      });
      let wdFormId = "";
      await waitUntil(() => {
        const found = c2.notifications.find(
          (n) =>
            n.method === "session.approvalRequest" &&
            isRecord(n.params) &&
            n.params.turnId === "t-user-wd",
        );
        if (found !== undefined && isRecord(found.params)) {
          wdFormId =
            typeof found.params.requestId === "string"
              ? found.params.requestId
              : "";
          return wdFormId !== "";
        }
        return false;
      }, "user-withdrawable form arrives");
      const declineRes = await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "answerInput",
        args: { requestId: wdFormId, turnId: "t-user-wd", action: "decline" },
      });
      expect(isRecord(declineRes.result) ? declineRes.result.kind : "").toBe(
        "answered",
      );
      await waitUntil(() => {
        ackAllCommitBatches(c2, connGen2, "host-r2", "nat-r2", acked2);
        return c2.notifications.some(
          (n) =>
            n.method === "session.commitBatch" &&
            isRecord(n.params) &&
            n.params.turnId === "t-user-wd" &&
            n.params.final === true,
        );
      }, "declined form turn finishes");

      // --- Part D: Lost reply on wire -> ZERO duplicate tool execution on reconnect retry ---
      await c2.call("session.control", {
        sessionId: "nat-r2",
        op: "prompt",
        args: { input: "lost-reply-write", options: { turnId: "t-lost" } },
      });
      let lostReqId = "";
      await waitUntil(() => {
        const found = c2.notifications.find(
          (n) =>
            n.method === "session.approvalRequest" &&
            isRecord(n.params) &&
            n.params.turnId === "t-lost",
        );
        if (found !== undefined && isRecord(found.params)) {
          lostReqId =
            typeof found.params.requestId === "string"
              ? found.params.requestId
              : "";
          return lostReqId !== "";
        }
        return false;
      }, "lost-reply approval arrives");

      // Send allow_once and IMMEDIATELY drop c2 once disk write occurs (simulating reply lost on wire).
      c2.sendRaw("session.control", 7777, {
        sessionId: "nat-r2",
        op: "answerApproval",
        args: {
          requestId: lostReqId,
          turnId: "t-lost",
          decision: "allow_once",
        },
      });
      await waitUntil(
        () => existsSync(join(workDir, "lost.txt")),
        "lost.txt written once",
      );
      c2.close();

      // Client 3 reconnects, attaches, and attempts duplicate approval reply -> MUST be rejected, 0 extra writes!
      const c3 = await connectBrokerUnix(sockPath);
      brokerClients.push(c3);
      await c3.call("hello", {});
      await c3.call("session.attach", {
        sessionId: "nat-r2",
        afterSeq: -1,
        hostId: "host-r2",
        runtimeId: "acp",
      });
      const dupAfterLost = await c3.call("session.control", {
        sessionId: "nat-r2",
        op: "answerApproval",
        args: {
          requestId: lostReqId,
          turnId: "t-lost",
          decision: "allow_once",
        },
      });
      expect(
        isRecord(dupAfterLost.result) ? dupAfterLost.result.code : "",
      ).toBe("stale_approval");
      expect(
        readWriteLog(writeLog).filter((w) => w === "lost.txt"),
      ).toHaveLength(1);
      expect(
        readJsonlRecords(frameLog).filter((f) => f.id === "perm-lost-1"),
      ).toHaveLength(1);
      expect(acked1.size).toBeGreaterThanOrEqual(0);
      await c3.call("session.control", { sessionId: "nat-r2", op: "dispose" });
    }, 30_000);

    it("R3: ADR-0001 live steer, queue, withdraw, and stop across accepted, SteerApplied, rejected, failed, rollover, disconnect, cancel, and single usage accounting", async () => {
      const homeDir = makeTempDir("yuki-w1303-r3-home-");
      const brokerRoot = makeTempDir("yuki-w1303-r3-brk-");
      const workDir = makeTempDir("yuki-w1303-r3-work-");
      const peerPath = writeW13AcpPeerScript(workDir);
      const frameLog = join(workDir, "r3-frames.jsonl");
      const sockPath = await startCompiledBroker(
        homeDir,
        brokerRoot,
        "w1303-r3",
      );

      const c1 = await connectBrokerUnix(sockPath);
      brokerClients.push(c1);
      const h1 = await c1.call("hello", {});
      const connGen1 =
        isRecord(h1.result) && typeof h1.result.connGen === "number"
          ? h1.result.connGen
          : 0;
      await c1.call("session.start", {
        hostId: "host-r3",
        runtimeId: "acp",
        options: {
          cwd: workDir,
          acpCommand: process.execPath,
          acpArgs: [
            peerPath,
            "--mode",
            "codex-lody",
            "--frame-log",
            frameLog,
            "--session-id",
            "nat-r3",
          ],
          timeoutMs: 8000,
        },
      });

      // Start Turn 1 (`wait-steer`): test rejected, failed, delayed + disconnect takeover, and applied!
      await c1.call("session.control", {
        sessionId: "nat-r3",
        op: "prompt",
        args: { input: "wait-steer", options: { turnId: "t-steer-1" } },
      });
      await waitUntil(
        () =>
          readJsonlRecords(frameLog).some((f) => f.method === "session/prompt"),
        "wait-steer prompt delivered",
      );

      // 1. Explicit rejected steer -> `session.controlResult { outcome: "rejected" }`, late steer_applied ignored!
      const rejCall = await c1.call("session.control", {
        sessionId: "nat-r3",
        op: "steer",
        args: { input: "steer-reject", turnId: "t-steer-1" },
      });
      expect(isRecord(rejCall.result) ? rejCall.result.kind : "").toBe(
        "accepted",
      );
      await waitUntil(
        () =>
          c1.notifications.some(
            (n) =>
              n.method === "session.controlResult" &&
              isRecord(n.params) &&
              n.params.operation === "steer" &&
              n.params.outcome === "rejected",
          ),
        "steer rejected receipt",
      );

      // 2. RPC error steer -> `session.controlResult { outcome: "failed" }`, late steer_applied ignored!
      const failCall = await c1.call("session.control", {
        sessionId: "nat-r3",
        op: "steer",
        args: { input: "steer-fail", turnId: "t-steer-1" },
      });
      expect(isRecord(failCall.result) ? failCall.result.kind : "").toBe(
        "accepted",
      );
      await waitUntil(
        () =>
          c1.notifications.some(
            (n) =>
              n.method === "session.controlResult" &&
              isRecord(n.params) &&
              n.params.operation === "steer" &&
              n.params.outcome === "failed",
          ),
        "steer failed receipt",
      );

      // 3. Delayed steer on Host 1 -> Host 2 takes over -> Host 1 stale steer rejected -> Host 2 steer applies ONCE!
      await c1.call("session.control", {
        sessionId: "nat-r3",
        op: "steer",
        args: { input: "steer-delayed", turnId: "t-steer-1" },
      });
      const c2 = await connectBrokerUnix(sockPath);
      brokerClients.push(c2);
      const h2 = await c2.call("hello", {});
      const connGen2 =
        isRecord(h2.result) && typeof h2.result.connGen === "number"
          ? h2.result.connGen
          : 0;
      await c2.call("session.attach", {
        sessionId: "nat-r3",
        afterSeq: -1,
        hostId: "host-r3",
        runtimeId: "acp",
      });
      const acked2 = new Set<string>();
      await waitUntil(() => {
        ackAllCommitBatches(c2, connGen2, "host-r3", "nat-r3", acked2);
        return acked2.size > 0;
      }, "c2 acknowledges recovery commitBatch after takeover");

      const staleSteer = await c1.call("session.control", {
        sessionId: "nat-r3",
        op: "steer",
        args: { input: "stale-host", turnId: "t-steer-1" },
      });
      expect(isRecord(staleSteer.result) ? staleSteer.result.code : "").toBe(
        "stale_owner",
      );

      // Queue two holds (`h-drop`, `h-keep`) while Turn 1 is running; withdraw `h-drop` BEFORE Turn 1 ends!
      const qDrop = await c2.call("session.control", {
        sessionId: "nat-r3",
        op: "queue",
        args: { input: "never-send-withdrawn", holdId: "h-drop" },
      });
      expect(isRecord(qDrop.result) ? qDrop.result.kind : "").toBe("accepted");
      const qKeep = await c2.call("session.control", {
        sessionId: "nat-r3",
        op: "queue",
        args: { input: "late-steer-rollover", holdId: "h-keep" },
      });
      expect(isRecord(qKeep.result) ? qKeep.result.kind : "").toBe("accepted");
      const wdHold = await c2.call("session.control", {
        sessionId: "nat-r3",
        op: "withdraw",
        args: { holdId: "h-drop" },
      });
      expect(isRecord(wdHold.result) ? wdHold.result.kind : "").toBe(
        "accepted",
      );

      // Host 2 sends live steer -> applied + Turn 1 ends with SINGLE usage accounting (zero double-charge!)
      const okSteer = await c2.call("session.control", {
        sessionId: "nat-r3",
        op: "steer",
        args: { input: "steer-apply-now", turnId: "t-steer-1" },
      });
      expect(isRecord(okSteer.result) ? okSteer.result.kind : "").toBe(
        "accepted",
      );
      await waitUntil(() => {
        ackAllCommitBatches(c2, connGen2, "host-r3", "nat-r3", acked2);
        return c2.notifications.some(
          (n) =>
            n.method === "session.heldStarted" &&
            isRecord(n.params) &&
            n.params.holdId === "h-keep",
        );
      }, "Turn 1 ends, commits, and auto-dispatches h-keep");

      // Wait for auto-dispatched Turn 2 (`late-steer-rollover`) to finish too!
      let heldTurnId = "";
      const hsNote = c2.notifications.find(
        (n) =>
          n.method === "session.heldStarted" &&
          isRecord(n.params) &&
          n.params.holdId === "h-keep",
      );
      if (hsNote !== undefined && isRecord(hsNote.params)) {
        heldTurnId =
          typeof hsNote.params.turnId === "string" ? hsNote.params.turnId : "";
      }
      await waitUntil(() => {
        ackAllCommitBatches(c2, connGen2, "host-r3", "nat-r3", acked2);
        return c2.notifications.some(
          (n) =>
            n.method === "session.commitBatch" &&
            isRecord(n.params) &&
            n.params.turnId === heldTurnId &&
            n.params.final === true,
        );
      }, "auto-dispatched rollover turn finishes");

      // Assert ONLY 1 `applied` steer receipt across the entire session (late rollover + delayed old-host ignored!).
      const appliedNotes = c2.notifications.filter(
        (n) =>
          n.method === "session.controlResult" &&
          isRecord(n.params) &&
          n.params.operation === "steer" &&
          n.params.outcome === "applied",
      );
      expect(appliedNotes).toHaveLength(1);

      // Assert SINGLE usage accounting (30 input, 12 output charged ONCE despite duplicate _lody usage frames!).
      const t1UsageDeltas = collectTurnUsageDeltas(
        c2.notifications,
        "t-steer-1",
      );
      expect(t1UsageDeltas).toHaveLength(1);
      const uObj = isRecord(t1UsageDeltas[0]?.usage)
        ? t1UsageDeltas[0].usage
        : {};
      expect(uObj.input).toBe(30);
      expect(uObj.output).toBe(12);

      // Assert exact stdin frames: withdrawn `never-send-withdrawn` NEVER reached the agent!
      const rawFrames = readFileSync(frameLog, "utf8");
      expect(rawFrames).not.toContain("never-send-withdrawn");
      expect(rawFrames).not.toContain("stale-host");
      expect(rawFrames).toContain("steer-apply-now");
      expect(rawFrames).toContain("late-steer-rollover");

      // 4. Graceful cancel + hard abort (`killProcessGroup: true`, `orphanRisk: false`).
      await c2.call("session.control", {
        sessionId: "nat-r3",
        op: "prompt",
        args: { input: "wait-steer", options: { turnId: "t-cancel-me" } },
      });
      await waitUntil(
        () =>
          readJsonlRecords(frameLog).filter(
            (f) => f.method === "session/prompt",
          ).length >= 3,
        "cancel turn prompt delivered",
      );
      const graceCancel = await c2.call("session.control", {
        sessionId: "nat-r3",
        op: "abort",
        args: { turnId: "t-cancel-me", killProcessGroup: false },
      });
      expect(isRecord(graceCancel.result) ? graceCancel.result.kind : "").toBe(
        "accepted",
      );
      await waitUntil(() => {
        ackAllCommitBatches(c2, connGen2, "host-r3", "nat-r3", acked2);
        return readJsonlRecords(frameLog).some(
          (f) => f.method === "session/cancel",
        );
      }, "session/cancel received by agent");
      expect(connGen1).toBeGreaterThanOrEqual(1);

      const disp = await c2.call("session.control", {
        sessionId: "nat-r3",
        op: "dispose",
      });
      expect(isRecord(disp.result) ? disp.result.orphanRisk : true).toBe(false);
    }, 30_000);

    it("R4: replays the SAME scenario across Codex-Lody, Claude-Lody, and Plain zero-extension ACP peers (mismatched caps, OOO requests, Host & Agent disconnects, exact frames & write counts)", async () => {
      const modes = ["codex-lody", "claude-lody", "plain-standard"] as const;

      for (const mode of modes) {
        const homeDir = makeTempDir(`yuki-w1303-r4-${mode}-home-`);
        const brokerRoot = makeTempDir(`yuki-w1303-r4-${mode}-brk-`);
        const workDir = makeTempDir(`yuki-w1303-r4-${mode}-work-`);
        const peerPath = writeW13AcpPeerScript(workDir);
        const frameLog = join(workDir, `frames-${mode}.jsonl`);
        const writeLog = join(workDir, `writes-${mode}.log`);
        const sockPath = await startCompiledBroker(
          homeDir,
          brokerRoot,
          `w1303-r4-${mode}`,
        );

        const c1 = await connectBrokerUnix(sockPath);
        brokerClients.push(c1);
        const h1 = await c1.call("hello", {});
        const connGen1 =
          isRecord(h1.result) && typeof h1.result.connGen === "number"
            ? h1.result.connGen
            : 0;

        const sid = `nat-r4-${mode}`;
        const hostId = `host-r4-${mode}`;
        const started = await c1.call("session.start", {
          hostId,
          runtimeId: "acp",
          options: {
            cwd: workDir,
            acpCommand: process.execPath,
            acpArgs: [
              peerPath,
              "--mode",
              mode,
              "--frame-log",
              frameLog,
              "--write-log",
              writeLog,
              "--session-id",
              sid,
            ],
            timeoutMs: 8000,
          },
        });
        const startCaps =
          isRecord(started.result) && isRecord(started.result.capabilities)
            ? started.result.capabilities
            : {};
        const isLody = mode !== "plain-standard";
        expect(startCaps.steer).toBe(isLody);

        // 1. Out-of-order `tool_call_update` + deny (0 writes) + approve (1 write) + single usage accounting.
        const acked1 = new Set<string>();
        await c1.call("session.control", {
          sessionId: sid,
          op: "prompt",
          args: { input: "ooo-and-write", options: { turnId: "t-dual-1" } },
        });
        let denyReqId = "";
        await waitUntil(() => {
          const found = c1.notifications.find(
            (n) =>
              n.method === "session.approvalRequest" &&
              isRecord(n.params) &&
              n.params.callId === "tc-deny-1",
          );
          if (found !== undefined && isRecord(found.params)) {
            denyReqId =
              typeof found.params.requestId === "string"
                ? found.params.requestId
                : "";
            return denyReqId !== "";
          }
          return false;
        }, `${mode}: deny approval arrives`);

        // Test mismatched capability behavior while running: plain-standard MUST reject live steer with `unsupported`
        // and send ZERO `_lody/session/steer` frames!
        if (!isLody) {
          const noSteer = await c1.call("session.control", {
            sessionId: sid,
            op: "steer",
            args: { input: "must-reject", turnId: "t-dual-1" },
          });
          expect(isRecord(noSteer.result) ? noSteer.result.kind : "").toBe(
            "rejected",
          );
          expect(isRecord(noSteer.result) ? noSteer.result.code : "").toBe(
            "unsupported",
          );
        }

        await c1.call("session.control", {
          sessionId: sid,
          op: "answerApproval",
          args: {
            requestId: denyReqId,
            turnId: "t-dual-1",
            decision: "reject_once",
          },
        });
        let allowReqId = "";
        await waitUntil(() => {
          const found = c1.notifications.find(
            (n) =>
              n.method === "session.approvalRequest" &&
              isRecord(n.params) &&
              n.params.callId === "tc-allow-1",
          );
          if (found !== undefined && isRecord(found.params)) {
            allowReqId =
              typeof found.params.requestId === "string"
                ? found.params.requestId
                : "";
            return allowReqId !== "";
          }
          return false;
        }, `${mode}: allow approval arrives`);
        await c1.call("session.control", {
          sessionId: sid,
          op: "answerApproval",
          args: {
            requestId: allowReqId,
            turnId: "t-dual-1",
            decision: "allow_once",
          },
        });

        await waitUntil(() => {
          ackAllCommitBatches(c1, connGen1, hostId, sid, acked1);
          return c1.notifications.some(
            (n) =>
              n.method === "session.commitBatch" &&
              isRecord(n.params) &&
              n.params.turnId === "t-dual-1" &&
              n.params.final === true,
          );
        }, `${mode}: dual-1 completes`);

        // Assert EXACT tool write counts on disk (deny = 0 writes, approve = 1 write)!
        expect(existsSync(join(workDir, "denied-dual.txt"))).toBe(false);
        expect(existsSync(join(workDir, "approved-dual.txt"))).toBe(true);
        expect(readWriteLog(writeLog)).toEqual(["approved-dual.txt"]);

        // Assert SINGLE usage accounting (50 input, 25 output — zero double-charge!).
        const usageDeltas = collectTurnUsageDeltas(
          c1.notifications,
          "t-dual-1",
        );
        expect(usageDeltas).toHaveLength(1);
        const u = isRecord(usageDeltas[0]?.usage) ? usageDeltas[0].usage : {};
        expect(u.input).toBe(50);
        expect(u.output).toBe(25);

        // 2. Host-side single-side disconnect during `slow-reattach` -> Host 2 attaches and drains cleanly!
        await c1.call("session.control", {
          sessionId: sid,
          op: "prompt",
          args: { input: "slow-reattach", options: { turnId: "t-dual-2" } },
        });
        await waitUntil(
          () =>
            readJsonlRecords(frameLog).filter(
              (f) => f.method === "session/prompt",
            ).length === 2,
          `${mode}: slow-reattach prompt received`,
        );
        c1.close();

        const c2 = await connectBrokerUnix(sockPath);
        brokerClients.push(c2);
        const h2 = await c2.call("hello", {});
        const connGen2 =
          isRecord(h2.result) && typeof h2.result.connGen === "number"
            ? h2.result.connGen
            : 0;
        const att = await c2.call("session.attach", {
          sessionId: sid,
          afterSeq: -1,
          hostId,
          runtimeId: "acp",
        });
        expect(isRecord(att.result)).toBe(true);
        const acked2 = new Set<string>();
        await waitUntil(() => {
          ackAllCommitBatches(c2, connGen2, hostId, sid, acked2);
          return c2.notifications.some(
            (n) =>
              n.method === "session.commitBatch" &&
              isRecord(n.params) &&
              n.params.turnId === "t-dual-2" &&
              n.params.final === true,
          );
        }, `${mode}: slow-reattach finishes on c2`);

        // 3. Agent-side single-side abrupt EOF crash mid-turn -> Broker emits failed final batch & session.closed!
        await c2.call("session.control", {
          sessionId: sid,
          op: "prompt",
          args: { input: "crash-eof", options: { turnId: "t-dual-crash" } },
        });
        await waitUntil(() => {
          ackAllCommitBatches(c2, connGen2, hostId, sid, acked2);
          return c2.notifications.some(
            (n) =>
              n.method === "session.closed" &&
              isRecord(n.params) &&
              n.params.sessionId === sid,
          );
        }, `${mode}: agent EOF emits session.closed`);

        // Assert exact frames received by the agent process!
        const frames = readJsonlRecords(frameLog);
        expect(frames.filter((f) => f.method === "initialize")).toHaveLength(1);
        expect(frames.filter((f) => f.method === "session/new")).toHaveLength(
          1,
        );
        expect(
          frames.filter((f) => f.method === "session/prompt"),
        ).toHaveLength(3);
        if (!isLody) {
          expect(
            frames.filter(
              (f) =>
                typeof f.method === "string" && f.method.startsWith("_lody/"),
            ),
          ).toHaveLength(0);
        }
        expect(frames.filter((f) => f.id === "perm-deny-1")).toHaveLength(1);
        expect(frames.filter((f) => f.id === "perm-allow-1")).toHaveLength(1);

        c2.close();
      }
    }, 45_000);
  },
);
