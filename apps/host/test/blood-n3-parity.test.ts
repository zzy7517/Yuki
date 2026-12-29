/*
 * Wave 4 Track 2 (T03) — N3 Full Production Session Parity & 6-Row Fault-Injection Matrix
 * on REAL Formal Host (`startHost()`) + compiled native Blood `yuki-server broker` + real temp SQLite.
 *
 * Legacy TS `Fold` / `Live` / `SessionStore.append` / `Sessions.open` are HARD-POISONED
 * throughout every test: any fallback to the old TS session state machine throws immediately.
 *
 * Covers:
 * 1. Steer (ADR-0001) vs Queue / Withdraw fallback, Compact, Goals (setGoal/readGoal/clearGoal + /goal),
 *    Commands (`availableCommands` caching + explicit `[]`), Native Title, and Context (`SessionContextState`).
 * 2. Native Children (`task_started`/`task_updated`/`task_ended`, `no_terminal_event` deterministic convergence,
 *    background child surviving parent turn end & completing asynchronously, `stopTask`, `sessions.nativeChildDetail`).
 * 3. Full 6-Row N3 Fault-Injection Matrix (`docs/blood-server-migration.md`):
 *    - Row 1: Committed cursor baseline, DB rollback on subsequent batch -> cursor frozen, recovery commits once with exact billing.
 *    - Row 2: Commit succeeds, `commitAck` lost -> reconnect verifies committed position, replay dedupes with 0 dup rows/tools/billing.
 *    - Row 3: Host exits while Blood Broker + Agent remain alive -> Agent finishes, Host #2 rejoins same Broker PID without respawning.
 *    - Row 4: Broker/Agent crashes -> distinguishes log recovery vs run resumption (`nativeId` + resume capability vs explicit interrupted).
 *    - Row 5: Evicted replay gap + stale `connGen` callback -> explicit gap reported, stale callback never overwrites/releases live instance (PM 083).
 *    - Row 6: Parent turn ends with live background child + late approval arrives -> bg child preserved & completes, late approval rejected.
 * 4. Named / Leader `restricted` isolation and account switching (`profileId` A -> B).
 *
 * Headless only; isolated temp dirs; NEVER touches `~/.yuki`.
 */
import type {
  AgentResults,
  ConversationResults,
  MessageView,
  NativeChildDetail,
  NativeChildView,
  ProjectResults,
  RuntimeProfileResults,
  SessionBreakdownResult,
  TaskResults,
  TimelineSection,
} from "@yuki/client-contracts";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startHost } from "../src/host";
import { LocalDaemon } from "../src/local-daemon";
import { Live } from "../src/sessions";
import { Fold } from "../src/sessions/fold";
import { SessionStore } from "../src/sessions/store";
import { connect, section, until } from "./client";

const GAP_ERROR_CODE = -32_001;
const tempRoot = process.env.TMPDIR ?? "/tmp";

async function rawBrokerRequest(
  conn: object,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const fn: unknown = Reflect.get(conn, "request");
  if (typeof fn !== "function") {
    throw new TypeError("missing request method");
  }
  const result: unknown = await Reflect.apply(fn, conn, [method, params]);
  return result;
}

function readJsonLines(path: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of readFileSync(path, "utf8").trim().split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(parsed)) {
        obj[k] = v;
      }
      out.push(obj);
    }
  }
  return out;
}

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

function forbidLegacy(): never {
  throw new Error(
    "LEGACY TS FOLD / LIVE / APPEND / OPEN INVOKED DURING FORMAL N3 BLOOD HOST RUN",
  );
}

function poisonLegacyTsSessionPaths(): void {
  vi.spyOn(Fold.prototype, "see").mockImplementation(forbidLegacy);
  vi.spyOn(Fold.prototype, "user").mockImplementation(forbidLegacy);
  vi.spyOn(Fold.prototype, "end").mockImplementation(forbidLegacy);
  vi.spyOn(Fold.prototype, "peekRows").mockImplementation(forbidLegacy);
  vi.spyOn(Live.prototype, "prompt").mockImplementation(forbidLegacy);
  vi.spyOn(Live.prototype, "steer").mockImplementation(forbidLegacy);
  vi.spyOn(Live.prototype, "enqueue").mockImplementation(forbidLegacy);
  vi.spyOn(Live.prototype, "compact").mockImplementation(forbidLegacy);
  vi.spyOn(SessionStore.prototype, "append").mockImplementation(forbidLegacy);
}

function requirePresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function readAskRequestId(row: MessageView): string | undefined {
  const raw: unknown = row.data.ask;
  if (typeof raw !== "object" || raw === null || !("requestId" in raw)) {
    return undefined;
  }
  const reqId: unknown = Reflect.get(raw, "requestId");
  return typeof reqId === "string" ? reqId : undefined;
}

async function followTarget(
  client: ReturnType<typeof connect>,
  target: string,
): Promise<void> {
  client.wire.subscribe(target);
  await until(
    () => (client.state().targets[target]?.version ?? 0) > 0,
    `${target} to be followed`,
    15_000,
  );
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

async function waitPidGone(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
  }
  return false;
}

/**
 * Self-contained offline ACP agent script written into an isolated temp dir.
 * Speaks strict ACP JSON-RPC 2.0 over stdio and exercises commands, titles,
 * context usage, approvals, delayed turns, background subagents, `no_terminal_event`
 * subagents, and multi-chunk output for replay-gap eviction.
 */
function writeN3AcpAgent(dir: string): string {
  const scriptPath = join(dir, "n3-acp-agent.mjs");
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const flagValue = (name) => {
  const idx = argv.indexOf(name);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
};

const advertiseLoadSession = hasFlag("--load-session");
const agentName = flagValue("--agent-name") ?? "n3-mock-acp";
const logFile = flagValue("--log-file");
let sessionId = hasFlag("--unique-session")
  ? randomUUID()
  : (flagValue("--session-id") ?? "n3-acp-sess-1");
let sessionCwd = process.cwd();
let nextReqId = 100;
const pendingPermissions = new Map();
const activePrompts = [];

function recordEvent(ev) {
  if (logFile) {
    appendFileSync(logFile, JSON.stringify(ev) + "\\n");
  }
}

function sendFrame(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sendUpdate(update) {
  sendFrame({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestPermission(toolCallId, title) {
  const reqId = "perm-" + String(nextReqId++);
  return new Promise((resolve) => {
    pendingPermissions.set(reqId, resolve);
    sendFrame({
      jsonrpc: "2.0",
      id: reqId,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId, title },
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow once" },
          { optionId: "deny", kind: "reject_once", name: "Reject once" },
        ],
      },
    });
  });
}

function extractPromptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks
    .map((b) => (b && typeof b.text === "string" ? b.text : ""))
    .join("\\n");
}

function extractDirective(raw) {
  const match =
    /(?:emit-meta|emit-empty-commands|usage-tool|delayed-turn|bg-and-approval|bg-stop-task|flood-chunks):[^\\r\\n]*/u.exec(
      raw,
    );
  return match ? match[0].trim() : raw.trim();
}

async function handlePrompt(id, params) {
  const text = extractDirective(extractPromptText(params));
  recordEvent({ kind: "prompt", sessionId, text });
  let cancelled = false;
  const entry = {
    id,
    abort: () => {
      cancelled = true;
      for (const [reqId, resolve] of pendingPermissions) {
        pendingPermissions.delete(reqId);
        resolve({ outcome: "cancelled" });
      }
    },
  };
  activePrompts.push(entry);

  try {
    if (text.startsWith("emit-meta:")) {
      const title = "Blood Native Title";
      sendUpdate({
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "/review", description: "Review code" },
          { name: "/status", description: "Show status" },
        ],
      });
      sendUpdate({
        sessionUpdate: "session_info_update",
        title,
      });
      sendUpdate({
        sessionUpdate: "usage_update",
        used: 1200,
        size: 10000,
        inputTokens: 120,
        outputTokens: 30,
      });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "meta-ok:" + title },
      });
      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.startsWith("emit-empty-commands:")) {
      sendUpdate({
        sessionUpdate: "available_commands_update",
        availableCommands: [],
      });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "empty-commands-ok" },
      });
      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.startsWith("usage-tool:")) {
      const parts = text.slice("usage-tool:".length).split(":");
      const filename = (parts[0] ?? "out.txt").trim();
      const inputTokens = Number(parts[1] ?? "400");
      const outputTokens = Number(parts[2] ?? "100");
      const callId = "tc-" + String(nextReqId++);
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "running:" + filename },
      });
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: callId,
        name: "write_file",
        title: "write_file " + filename,
        rawInput: { filename },
        status: "in_progress",
      });
      const decision = await requestPermission(callId, "write_file " + filename);
      if (cancelled) {
        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "cancelled",
          rawOutput: "cancelled",
        });
        sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
        return;
      }
      if (decision.outcome === "selected" && decision.optionId === "allow") {
        appendFileSync(join(sessionCwd, filename), "approved:" + filename + "\\n");
        sendUpdate({
          sessionUpdate: "usage_update",
          used: inputTokens + outputTokens,
          size: 10000,
          inputTokens,
          outputTokens,
        });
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
          rawOutput: "denied",
        });
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "denied:" + filename },
        });
      }
      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.startsWith("delayed-turn:")) {
      const parts = text.slice("delayed-turn:".length).split(":");
      const delayMs = Number(parts[0] ?? "200");
      const inputTokens = Number(parts[1] ?? "200");
      const outputTokens = Number(parts[2] ?? "50");
      const replyText = parts.slice(3).join(":") || "delayed-done";
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "working:" },
      });
      await sleepMs(Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 50);
      if (cancelled) {
        sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
        return;
      }
      sendUpdate({
        sessionUpdate: "usage_update",
        used: inputTokens + outputTokens,
        size: 10000,
        inputTokens,
        outputTokens,
      });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: replyText },
      });
      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.startsWith("bg-and-approval:")) {
      const bgDelayMs = Number(text.slice("bg-and-approval:".length).trim() || "450");
      // 1. Standard background child (noTerminalEvent: false) that continues past parent turn end!
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "bg-child-1",
        name: "subagent_task",
        rawInput: {
          taskId: "bg-child-1",
          description: "Background Analyzer",
          background: true,
          noTerminalEvent: false,
        },
        status: "in_progress",
      });
      // 2. no_terminal_event child (Antigravity/Vibe pattern) that MUST converge on parent turn end!
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "noterm-spawn-1",
        name: "invoke_subagent",
        rawInput: {
          taskId: "noterm-child-1",
          Role: "Vibe Helper",
          background: true,
        },
        status: "in_progress",
      });
      sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "noterm-spawn-1",
        status: "completed",
        rawOutput: "spawned",
      });
      // 3. Interactive approval on Turn 1.
      const callId = "tc-t1-" + String(nextReqId++);
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: callId,
        name: "approve_step",
        rawInput: { step: "turn1" },
        status: "in_progress",
      });
      const decision = await requestPermission(callId, "approve_step turn1");
      sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: decision.outcome === "selected" && decision.optionId === "allow" ? "completed" : "cancelled",
        rawOutput: "turn1-step-done",
      });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "turn1-finished-with-bg" },
      });
      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });

      // Schedule background child completion AFTER parent Turn 1 ended!
      setTimeout(() => {
        sendUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-child-1",
          status: "completed",
          rawOutput: "bg-analysis-complete",
        });
      }, Number.isFinite(bgDelayMs) && bgDelayMs > 0 ? bgDelayMs : 450);
      return;
    }

    if (text.startsWith("bg-stop-task:")) {
      const taskId = text.slice("bg-stop-task:".length).trim() || "stoppable-child-1";
      sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: taskId,
        name: "subagent_task",
        rawInput: {
          taskId,
          description: "Long Worker",
          background: true,
          noTerminalEvent: false,
        },
        status: "in_progress",
      });
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "spawned:" + taskId },
      });
      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.startsWith("flood-chunks:")) {
      const parts = text.slice("flood-chunks:".length).split(":");
      const count = Number(parts[0] ?? "20");
      const size = Number(parts[1] ?? "256");
      const pad = "A".repeat(size);
      for (let i = 0; i < count; i++) {
        sendUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "chunk-" + String(i) + ":" + pad },
        });
      }
      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    sendUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "echo:" + text },
    });
    sendUpdate({
      sessionUpdate: "usage_update",
      used: 150,
      size: 10000,
      inputTokens: 100,
      outputTokens: 50,
    });
    sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  } finally {
    const idx = activePrompts.indexOf(entry);
    if (idx !== -1) activePrompts.splice(idx, 1);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.method === undefined && msg.id !== undefined) {
    const key = String(msg.id);
    const resolve = pendingPermissions.get(key);
    if (resolve) {
      pendingPermissions.delete(key);
      resolve(msg.result?.outcome ?? { outcome: "cancelled" });
    }
    return;
  }
  if (msg.method === "initialize") {
    recordEvent({ kind: "initialize", loadSession: advertiseLoadSession });
    sendFrame({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: advertiseLoadSession,
          promptCapabilities: { image: false },
          mcpCapabilities: { http: false },
        },
        agentInfo: { name: agentName, version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    if (typeof msg.params?.cwd === "string" && msg.params.cwd !== "") {
      sessionCwd = msg.params.cwd;
    }
    recordEvent({ kind: "session/new", sessionId });
    sendFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/load") {
    if (!advertiseLoadSession) {
      sendFrame({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "loadSession not supported" },
      });
      return;
    }
    if (typeof msg.params?.sessionId === "string" && msg.params.sessionId !== "") {
      sessionId = msg.params.sessionId;
    }
    if (typeof msg.params?.cwd === "string" && msg.params.cwd !== "") {
      sessionCwd = msg.params.cwd;
    }
    recordEvent({ kind: "session/load", sessionId });
    sendFrame({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    void handlePrompt(msg.id, msg.params);
    return;
  }
  if (msg.method === "session/cancel") {
    for (const active of activePrompts) active.abort();
  }
});
`,
    { mode: 0o755 },
  );
  return scriptPath;
}

describe.skipIf(process.platform === "win32")(
  "Wave 4 Track 2 (N3): Full Production Session Parity & 6-Row Fault Matrix on Formal Host",
  () => {
    const cleanups: (() => Promise<void> | void)[] = [];

    afterEach(async () => {
      vi.restoreAllMocks();
      for (const fn of cleanups.splice(0).toReversed()) {
        await fn();
      }
    }, 60_000);

    bloodTest(
      "N3 Parity: Steer/Queue/Withdraw (ADR-0001), Compact, Goals, Commands caching + explicit [], Native Title & Context on Formal Host",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = mkdtempSync(join(tempRoot, "yuki-n3-parity-"));
        const dataDir = join(dir, "data");
        const projectDir = join(dir, "project");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });
        const acpScript = writeN3AcpAgent(dir);
        const acpLog = join(dir, "acp-events.jsonl");
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });

        poisonLegacyTsSessionPaths();

        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            acpCommand: process.execPath,
            acpArgs: [acpScript, "--unique-session", "--log-file", acpLog],
            root: join(dir, "broker"),
            fingerprint: "fp-n3-parity",
            idleMs: 60_000,
            unattendedMs: 60_000,
            remote: { helloMs: 5000, requestMs: 10_000 },
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true).catch(() => undefined);
          await host.stop().catch(() => undefined);
        });
        vi.spyOn(host.product.sessions, "open").mockImplementation(
          forbidLegacy,
        );

        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });

        const { project } = await client.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: projectDir, name: "N3Parity" },
        );
        const { agent } = await client.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "N3Acp", runtime: "acp" },
        );
        const { conversation: chat } = await client.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          agentIds: [agent.id],
        });
        await followTarget(client, `conversations.${chat.id}`);

        const timeline = (): MessageView[] =>
          section<TimelineSection>(
            client,
            `conversations.${chat.id}`,
            "timeline",
          )?.messages ?? [];

        // 1. Commands + Native Title + Context reading via real ACP updates.
        const sentMeta = await client.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId: chat.id, text: "emit-meta:" },
        );
        const metaReplyId = requirePresent(
          sentMeta.replies[0]?.id,
          "meta reply",
        );
        await until(
          () =>
            timeline().some((m) => m.id === metaReplyId && m.status === "done"),
          "meta reply done",
          15_000,
        );

        const sessionId = String(
          requirePresent(
            host.store.value(
              "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
              chat.id,
              agent.id,
            ),
            "chat session id",
          ),
        );
        const sessions = host.product.sessions;
        const record = requirePresent(
          sessions.get(sessionId),
          "session record",
        );

        // The configured ACP runtime has no OAR seat. Both menu endpoints must
        // still see the broker's catalog and its original observation time.
        const scope = {
          machineId: requirePresent(host.localDaemon, "broker").machineId,
          runtime: record.runtime,
          cwd: projectDir,
        };
        const commands = async () =>
          client.call<ConversationResults["commands"]>(
            "conversations",
            "commands",
            {
              conversationId: chat.id,
            },
          );
        const inventory = async () =>
          client.call<ConversationResults["inventory"]>(
            "conversations",
            "inventory",
            {
              agentId: agent.id,
              projectId: project.id,
              kind: "commands",
            },
          );
        const observed = requirePresent(
          await sessions.observedCommands({ ...scope, sessionId }),
          "live command catalog",
        );
        const expected = [{ name: "review" }, { name: "status" }];
        expect(observed.live).toBe(true);
        expect(observed.commands).toMatchObject(expected);
        expect(await sessions.observedCommands(scope)).toEqual({
          ...observed,
          live: false,
        });
        expect(await commands()).toMatchObject({
          status: "ok",
          commands: expected,
        });
        expect(await inventory()).toMatchObject({
          kind: "ok",
          view: "context",
          observedAt: observed.observedAt,
          items: expected,
        });
        for (const other of [
          { machineId: "ssh-other" },
          { runtime: "acp.other" },
          { cwd: dataDir },
        ]) {
          expect(
            await sessions.observedCommands({ ...scope, ...other, sessionId }),
          ).toBeUndefined();
        }

        // Verify Native Title propagated from Blood -> Host!
        expect(host.product.engine.conversations.get(chat.id)?.name).toBe(
          "Blood Native Title",
        );

        // Verify Context Reading persisted in SQLite (`context_used`, `context_window`, `context_reason = NULL`)!
        await until(
          () => sessions.get(sessionId)?.context?.used === 1200,
          "context persisted in SQLite",
          5000,
        );
        const ctxAfterMeta = requirePresent(
          sessions.get(sessionId)?.context,
          "persisted context",
        );
        expect(ctxAfterMeta.used).toBe(1200);
        expect(ctxAfterMeta.window).toBe(10_000);
        expect(ctxAfterMeta.reason).toBeNull();

        // Verify `sessions.breakdown` formal RPC returns hostSources without opening legacy Live.
        const breakdown = await client.call<SessionBreakdownResult>(
          "sessions",
          "breakdown",
          { session: sessionId, includeRuntime: false },
        );
        expect(breakdown.hostSources?.basis).toBe("observed");

        // Verify explicit empty commands `[]` overrides prior command list (distinct from unknown).
        const sentEmptyCmd = await client.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId: chat.id, text: "emit-empty-commands:" },
        );
        const emptyReplyId = requirePresent(
          sentEmptyCmd.replies[0]?.id,
          "empty cmd reply",
        );
        await until(
          () =>
            timeline().some(
              (m) => m.id === emptyReplyId && m.status === "done",
            ),
          "empty commands reply done",
          15_000,
        );
        expect(await commands()).toEqual({ status: "ok", commands: [] });
        expect(await inventory()).toMatchObject({ kind: "ok", items: [] });

        // 2. Honest fail-closed capabilities on ACP across `session.start`, `session.attach`, AND `session.members`:
        //    ACP lacks `steer`, `compact`, `stopTask`, and `goal` -> MUST advertise `false` everywhere and
        //    fail closed with ZERO fake in-memory success and ZERO RPCs sent to the ACP subprocess!
        const acpCaps = requirePresent(
          sessions.blood.drivers.capabilitiesOf(sessionId),
          "acp caps",
        );
        expect(acpCaps.steer).toBe(false);
        expect(acpCaps.compact).toBe(false);
        expect(acpCaps.stopTask).toBe(false);
        expect(acpCaps.goal).toBe(false);

        const brokerProg = requirePresent(
          host.localDaemon?.program,
          "broker prog",
        );
        await expect(
          sessions.blood.controls.goalCommand(record, "unsupported goal"),
        ).rejects.toThrow("does not support");
        const caps = vi
          .spyOn(sessions.blood.drivers, "capabilitiesOf")
          .mockReturnValue({
            ...acpCaps,
            features: {
              goal: true,
              "promptActions.set": true,
              "controlActions.set": true,
            },
          });
        await expect(
          sessions.blood.controls.goalCommand(record, "--tokens 0 work"),
        ).rejects.toThrow("positive integer");
        await expect(
          sessions.blood.controls.goalCommand(record, "--tokens 20 work"),
        ).rejects.toThrow("do not support token budgets");
        await expect(
          sessions.blood.controls.goalCommand(record, "work"),
        ).resolves.toEqual({ objective: "work", goalAction: "set" });
        caps.mockRestore();
        const acpNativeId = requirePresent(record.nativeId, "acp nativeId");
        const membersReply = await rawBrokerRequest(
          brokerProg,
          "session.members",
          { sessionId: acpNativeId },
        );
        expect(membersReply).toMatchObject({
          capabilities: {
            steer: false,
            compact: false,
            stopTask: false,
            goal: false,
          },
        });
        const attachStatus = await brokerProg.request("daemon.status", {});
        const acpEntry = requirePresent(
          attachStatus.sessions.find((s) => s.sessionId === acpNativeId),
          "acp broker entry",
        );
        const attachReply = await brokerProg.request("session.attach", {
          sessionId: acpNativeId,
          hostId: sessionId,
          runtimeId: "acp",
          afterSeq: Number(Reflect.get(acpEntry, "lastSeq") ?? 0),
        });
        expect(attachReply).toMatchObject({
          capabilities: {
            steer: false,
            compact: false,
            stopTask: false,
            goal: false,
          },
          members: {
            steer: false,
            compact: false,
            stopTask: false,
            goal: false,
          },
        });

        const acpCountBeforeUnsupported = readJsonLines(acpLog).length;
        const acpGoalRes = await client.call<{ set: boolean }>(
          "sessions",
          "setGoal",
          { session: sessionId, objective: "Must reject on ACP" },
        );
        expect(acpGoalRes.set).toBe(false);
        expect(sessions.blood.controls.goalOf(sessionId)).toBeNull();

        const acpCompactRes = await sessions.compact(
          record,
          agent,
          "/compact",
          "N3Chat",
        );
        expect(acpCompactRes.end.status).toBe("failed");
        expect(sessions.get(sessionId)?.context?.used).toBe(1200);
        expect(sessions.get(sessionId)?.context?.reason).toBeNull();

        const acpStopRes = await client.call<{ stopped: boolean }>(
          "sessions",
          "stopTask",
          { session: sessionId, taskId: "nonexistent-acp-task" },
        );
        expect(acpStopRes.stopped).toBe(false);
        // Zero RPCs leaked to ACP subprocess during rejected unsupported ops!
        expect(readJsonLines(acpLog).length).toBe(acpCountBeforeUnsupported);

        // 3. Steer (ADR-0001 fallback on non-steer ACP) + Queue / Withdraw + Auto-Drain + Idle `sendHeld`!
        const runningTurn = sessions.run(
          requirePresent(sessions.get(sessionId), "rec"),
          agent,
          "delayed-turn:350:110:40:turn-1-done",
          "N3Chat",
          { chat: chat.id },
        );
        await until(
          () => sessions.blood.isRunning(sessionId),
          "turn 1 actively running in Blood",
          5000,
        );

        // Mid-turn steer on non-steer ACP MUST cleanly return `false` (ADR-0001 fallback, not throw).
        expect(await sessions.steer(sessionId, "cannot-steer-acp")).toBe(false);

        // Queue TWO holds in Blood `SessionEngine.holds`: withdraw the first, let the second auto-drain!
        let hold2Started = false;
        const held1 = await sessions.enqueue(
          sessionId,
          "withdrawn-input-never-sent",
          "hold-withdraw-1",
          { chat: chat.id },
        );
        const held2 = await sessions.enqueue(
          sessionId,
          "delayed-turn:40:60:20:queued-turn-2-ok",
          "hold-run-2",
          {
            chat: chat.id,
            onStart: () => {
              hold2Started = true;
            },
          },
        );
        expect(held1).toBeDefined();
        expect(held2).toBeDefined();

        // Withdraw hold 1 BEFORE Turn 1 ends -> succeeds and resolves held1 as aborted.
        expect(await sessions.withdrawHold(sessionId, "hold-withdraw-1")).toBe(
          true,
        );
        const withdrawnOutcome = await requirePresent(held1, "held1").done;
        expect(withdrawnOutcome.end.status).toBe("aborted");

        // Turn 1 finishes -> Blood Broker automatically dispatches hold-run-2 as Turn 2!
        const turn1Outcome = await runningTurn;
        expect(turn1Outcome.end.status).toBe("completed");
        const turn2Outcome = await requirePresent(held2, "held2").done;
        expect(hold2Started).toBe(true);
        expect(turn2Outcome.end.status).toBe("completed");

        // Sending the middle hold first must leave both neighbours runnable.
        const idleRecord = requirePresent(sessions.get(sessionId), "idle ACP");
        const earlier = await sessions.blood.holds.enqueue(
          idleRecord,
          "delayed-turn:30:20:10:earlier-acp",
          "hold-earlier-acp",
          { holdOnly: true },
        );
        let idleHoldStarted = false;
        const heldIdle = await sessions.blood.holds.enqueue(
          requirePresent(sessions.get(sessionId), "rec for idle hold"),
          "delayed-turn:30:20:10:idle-sendheld-acp-ok",
          "hold-idle-acp",
          {
            holdOnly: true,
            onStart: () => {
              idleHoldStarted = true;
            },
          },
        );
        expect(heldIdle).toBeDefined();
        let laterStarted = false;
        const later = await sessions.blood.holds.enqueue(
          idleRecord,
          "delayed-turn:30:20:10:later-acp",
          "hold-later-acp",
          {
            holdOnly: true,
            onStart: () => {
              laterStarted = true;
            },
          },
        );
        const idleLanded = await sessions.sendHeld(sessionId, "hold-idle-acp");
        expect(idleLanded).toBe("prompted");
        const idleOutcome = await requirePresent(heldIdle, "heldIdle").done;
        expect(idleHoldStarted).toBe(true);
        expect(idleOutcome.end.status).toBe("completed");
        const earlierOutcome = await requirePresent(earlier, "earlier").done;
        expect(earlierOutcome.end.status).toBe("completed");
        await until(
          () => laterStarted,
          "hold after priority input starts",
          5000,
        );
        const laterOutcome = await requirePresent(later, "later").done;
        expect(laterOutcome.end.status).toBe("completed");

        // Verify ACP agent received Turn 2 and idle sendHeld, and NEVER received the withdrawn input!
        const acpEvents = readJsonLines(acpLog);
        const promptTexts = acpEvents
          .filter((e) => e.kind === "prompt")
          .map((e) => (typeof e.text === "string" ? e.text : ""));
        expect(promptTexts.some((t) => t.includes("queued-turn-2-ok"))).toBe(
          true,
        );
        expect(promptTexts.slice(-3)).toEqual([
          expect.stringContaining("idle-sendheld-acp-ok"),
          expect.stringContaining("earlier-acp"),
          expect.stringContaining("later-acp"),
        ]);
        expect(
          promptTexts.some((t) => t.includes("withdrawn-input-never-sent")),
        ).toBe(false);

        // 4. Full-capability OAR driver (`steer: true, compact: true, stopTask: true, goal: true`):
        //    EVERY control RPC MUST reach the live OAR driver subprocess (verified via oar-calls.jsonl)!
        const steerDir = join(dir, "steer-oar");
        mkdirSync(steerDir, { recursive: true });
        const oarCallsLog = join(steerDir, "oar-driver-calls.jsonl");
        const steerOarMod = join(steerDir, "steer-oar-runtime.cjs");
        writeFileSync(
          steerOarMod,
          `"use strict";
const fs = require("node:fs");
const CALLS_LOG = ${JSON.stringify(oarCallsLog)};
function logCall(entry) {
  fs.appendFileSync(CALLS_LOG, JSON.stringify(entry) + "\\n");
}
module.exports = async function offlineOarFull({ oar, kernel: kernelNs }) {
  const { defineRuntime } = oar;
  const { createSessionKernel, sealSession } = kernelNs;
  const rt = defineRuntime({
    id: "oar-steer",
    brand: { name: "Offline OAR Full", icon: null },
    execution: "in-process",
    placement: "isolated",
    credentials: {
      scope: "single_account",
      management: "native",
      signInPaste: "code",
      usageDirectoryEnv: "CLAUDE_CONFIG_DIR",
      env: [],
      stores: [],
    },
    installation: async () => ({
      kind: "available",
      via: "executable",
      command: "offline-oar-steer",
    }),
    session: async (_inst, _options, context) => {
      const kernel = createSessionKernel();
      kernel.opened(context ?? { requested: "auto", placement: "isolated" });
      let currentGoal = null;
      function reportGoal(type) {
        kernel.frame({
          type,
          native: { goal: currentGoal },
          events: [{ kind: "goal_changed", goal: currentGoal }],
        });
      }
      const base = {
        id: kernel.sessionId,
        capabilities: { queue: { durable: false }, attribution: "none", images: false },
        steer: async (input) =>
          kernel.control({ kind: "steer", input }, () => {
            logCall({ op: "steer", input });
            return { kind: "accepted" };
          }),
        compact: async () => {
          logCall({ op: "compact" });
          const req = kernel.request("compact");
          const resp = kernel.respond(req.id, { kind: "accepted" });
          return { kind: "compacted", request: req, response: resp };
        },
        stopTask: async (taskId) =>
          kernel.control({ kind: "stopTask", taskId }, () => {
            logCall({ op: "stopTask", taskId });
            return { kind: "accepted" };
          }),
        goal: {
          set: async (opts) =>
            kernel.control({ kind: "goal_set", options: opts }, () => {
              logCall({ op: "goalSet", options: opts });
              if (opts.objective === "refused goal") {
                return { kind: "rejected", code: "runtime_refused", reason: "goal refused" };
              }
              currentGoal = { status: "active", ...opts };
              reportGoal("thread/goal/set");
              return { kind: "accepted" };
            }),
          read: async () =>
            kernel.control({ kind: "goal_read" }, () => {
              if (currentGoal?.objective === "Ship N3 Parity" && currentGoal.status === "active") {
                currentGoal = { ...currentGoal, status: "blocked" };
              }
              reportGoal("thread/goal/get");
              logCall({ op: "goalRead", goal: currentGoal });
              return { kind: "accepted" };
            }),
          clear: async () =>
            kernel.control({ kind: "goal_clear" }, () => {
              currentGoal = null;
              reportGoal("thread/goal/clear");
              logCall({ op: "goalClear" });
              return { kind: "accepted" };
            }),
        },
        prompt: async (input) =>
          kernel.control({ kind: "prompt", input }, () => {
            logCall({ op: "prompt", input });
            if (String(input).includes("reject-hold-prompt")) {
              return {
                kind: "rejected",
                code: "busy",
                reason: "simulated driver prompt rejection",
              };
            }
            const delayMs = String(input).includes("initial-steer-turn") ? 350 : 60;
            setTimeout(() => {
              kernel.frame({
                type: "mock",
                native: {},
                events: [{ kind: "text_delta", text: "steer-base:" + input }],
              });
            }, 25);
            setTimeout(() => {
              kernel.frame({
                type: "mock",
                native: {},
                events: [{ kind: "turn_ended", outcome: { kind: "completed" } }],
              });
            }, delayMs);
            return { kind: "accepted" };
          }),
        queue: async (input) =>
          kernel.control({ kind: "queue", input }, () => ({
            kind: "rejected",
            code: "unsupported",
            reason: "unused",
          })),
        abort: async () =>
          kernel.control({ kind: "abort" }, () => ({
            kind: "rejected", code: "runtime_refused", reason: "cannot stop now",
          })),
        dispose: async () => {
          await kernel.dispose(async (req) => {
            kernel.respond(req.id, { kind: "accepted" });
          });
        },
        rawEvents: (obs, cur) => kernel.rawEvents(obs, cur),
        records: () => kernel.records(),
        graph: () => kernel.graph(),
      };
      return sealSession(base);
    },
  });
  return [rt];
};
`,
        );
        const hostTsxLoader = join(
          repoRoot,
          "apps/host/node_modules/tsx/dist/loader.mjs",
        );
        const tsxLoader = `file://${existsSync(hostTsxLoader) ? hostTsxLoader : join(repoRoot, "node_modules/tsx/dist/loader.mjs")}`;
        const oarAdapterPath = join(
          repoRoot,
          "apps/remote/src/daemon/oar-adapter.ts",
        );
        const { conversation: steerChat } = await client.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "SteerChat",
          agentIds: [agent.id],
        });
        const steerAgent = { ...agent, runtime: "oar-steer" };
        const steerRec = sessions.ensure(steerAgent, steerChat.id, projectDir);
        const oarLaunch = {
          driverProtocol: "oar" as const,
          oarCommand: process.execPath,
          oarArgs: [
            "--import",
            tsxLoader,
            oarAdapterPath,
            "--root",
            steerDir,
            "--with-runtimes",
            steerOarMod,
            "--no-login-shell",
          ],
        };
        const oarStart = await sessions.blood.drivers.start(
          steerRec,
          oarLaunch,
        );
        const oarCaps = requirePresent(
          sessions.blood.drivers.capabilitiesOf(steerRec.id),
          "oar caps",
        );
        expect(oarCaps.steer).toBe(true);
        expect(oarCaps.compact).toBe(true);
        expect(oarCaps.stopTask).toBe(true);
        expect(oarCaps.goal).toBe(true);

        // Verify `session.attach` and `session.members` match `session.start` 100%!
        const oarMembers = await rawBrokerRequest(
          brokerProg,
          "session.members",
          { sessionId: oarStart.nativeId },
        );
        expect(oarMembers).toMatchObject({
          capabilities: {
            steer: true,
            compact: true,
            stopTask: true,
            goal: true,
          },
        });
        const oarAttach = await brokerProg.request("session.attach", {
          sessionId: oarStart.nativeId,
          hostId: steerRec.id,
          runtimeId: "oar-steer",
          afterSeq: oarStart.lastSeq,
        });
        expect(oarAttach).toMatchObject({
          capabilities: {
            steer: true,
            compact: true,
            stopTask: true,
            goal: true,
          },
          members: {
            steer: true,
            compact: true,
            stopTask: true,
            goal: true,
          },
        });

        // Queue both inputs before the timed turn so a slow machine cannot bypass auto-dispatch.
        const heldReject = await sessions.blood.holds.enqueue(
          steerRec,
          "reject-hold-prompt",
          "hold-oar-reject",
          { holdOnly: true },
        );
        let nextStarted = false;
        const next = await sessions.blood.holds.enqueue(
          steerRec,
          "after-rejected-hold",
          "hold-oar-next",
          {
            holdOnly: true,
            onStart: () => {
              nextStarted = true;
            },
          },
        );

        // 4a. Real mid-turn `steer` + `sendHeld` steered branch + rejected queued hold (`session.heldFailed`)!
        const steerTurn = sessions.blood.prompt(steerRec, "initial-steer-turn");
        await until(
          () => sessions.blood.isRunning(steerRec.id),
          "steer-capable turn running",
          5000,
        );
        expect(await sessions.blood.cancel(steerRec)).toMatchObject({
          kind: "rejected",
          reason: "cannot stop now",
        });
        expect(
          await sessions.steer(steerRec.id, "mid-turn-steer-injection"),
        ).toBe(true);

        const heldToSteer = await sessions.enqueue(
          steerRec.id,
          "held-steer-injection",
          "hold-oar-steer",
          { chat: steerChat.id },
        );
        expect(heldToSteer).toBeDefined();
        expect(await sessions.sendHeld(steerRec.id, "hold-oar-steer")).toBe(
          "steered",
        );
        const heldSteerOut = await requirePresent(heldToSteer, "heldToSteer")
          .done;
        expect(heldSteerOut.end.status).toBe("aborted");

        const steerDone = await steerTurn;
        expect(steerDone.end.status).toBe("completed");
        const rejectedOutcome = await requirePresent(heldReject, "heldReject")
          .done;
        expect(rejectedOutcome.end.status).toBe("failed");
        await until(
          () => nextStarted,
          "hold after driver rejection starts",
          5000,
        );
        const nextOutcome = await requirePresent(next, "next").done;
        expect(nextOutcome.end.status).toBe("completed");

        // 4b. Idle `sendHeld` on OAR dispatches real `driver.prompt` & completes cleanly!
        let oarIdleStarted = false;
        const heldOarIdle = await sessions.blood.holds.enqueue(
          steerRec,
          "idle-oar-sendheld",
          "hold-oar-idle",
          {
            holdOnly: true,
            onStart: () => {
              oarIdleStarted = true;
            },
          },
        );
        expect(heldOarIdle).toBeDefined();
        expect(await sessions.sendHeld(steerRec.id, "hold-oar-idle")).toBe(
          "prompted",
        );
        const oarIdleOut = await requirePresent(heldOarIdle, "heldOarIdle")
          .done;
        expect(oarIdleStarted).toBe(true);
        expect(oarIdleOut.end.status).toBe("completed");

        // 4c. Real Goals (`setGoal`/`readGoal`/`clearGoal` + `/goal`) forwarded to OAR driver!
        const setRes = await client.call<{ set: boolean }>(
          "sessions",
          "setGoal",
          {
            session: steerRec.id,
            objective: "Ship N3 Parity",
            status: "active",
            tokenBudget: 50_000,
          },
        );
        expect(setRes.set).toBe(true);
        expect(await sessions.blood.controls.readGoal(steerRec)).toEqual({
          objective: "Ship N3 Parity",
          status: "blocked",
          tokenBudget: 50_000,
        });
        await expect(
          sessions.blood.controls.goalCommand(steerRec, "refused goal"),
        ).rejects.toThrow("goal refused");
        await expect(
          sessions.blood.controls.goalCommand(steerRec, "pause"),
        ).resolves.toHaveProperty("controlText");
        expect(await sessions.blood.controls.readGoal(steerRec)).toEqual({
          objective: "Ship N3 Parity",
          status: "paused",
          tokenBudget: 50_000,
        });
        expect(sessions.blood.controls.goalOf(steerRec.id)?.objective).toBe(
          "Ship N3 Parity",
        );
        await expect(
          sessions.blood.controls.goalCommand(steerRec, "resume"),
        ).resolves.toHaveProperty("controlText");
        expect(sessions.blood.controls.goalOf(steerRec.id)).toEqual({
          objective: "Ship N3 Parity",
          status: "active",
          tokenBudget: 50_000,
        });
        await expect(
          sessions.blood.controls.goalCommand(steerRec, "--tokens 0 invalid"),
        ).rejects.toThrow("positive integer");
        const clearRes = await client.call<{ cleared: boolean }>(
          "sessions",
          "clearGoal",
          { session: steerRec.id },
        );
        expect(clearRes.cleared).toBe(true);
        expect(await sessions.blood.controls.readGoal(steerRec)).toBeNull();
        const goalReadEmpty = await sessions.blood.controls.goalCommand(
          steerRec,
          "",
        );
        expect(
          "controlText" in goalReadEmpty ? goalReadEmpty.controlText : "",
        ).toContain("No active goal");
        const goalSetCmd = await sessions.blood.controls.goalCommand(
          steerRec,
          "--tokens 123 Finish Blood N3",
        );
        expect("objective" in goalSetCmd ? goalSetCmd.objective : "").toBe(
          "Finish Blood N3",
        );
        const readAfterCmd = await sessions.blood.controls.readGoal(steerRec);
        expect(readAfterCmd?.objective).toBe("Finish Blood N3");
        expect(readAfterCmd?.tokenBudget).toBe(123);

        // 4d. Real `compact` forwarded to OAR driver -> invalidates Blood context with `compacted`!
        const compactRes = await sessions.blood.compact(
          requirePresent(sessions.get(steerRec.id), "steer saved"),
          oarLaunch,
        );
        expect(compactRes.end.status).toBe("completed");
        const ctxAfterCompact = requirePresent(
          sessions.get(steerRec.id)?.context,
          "compacted context",
        );
        expect(ctxAfterCompact.reason).toBe("compacted");
        expect(ctxAfterCompact.used).toBeNull();
        expect(ctxAfterCompact.compactedAt).toBeGreaterThan(0);

        // 4e. Real `stopTask` forwarded to OAR driver!
        const oarStopRes = await client.call<{ stopped: boolean }>(
          "sessions",
          "stopTask",
          { session: steerRec.id, taskId: "oar-bg-1" },
        );
        expect(oarStopRes.stopped).toBe(true);

        // Verify ALL driver calls ACTUALLY reached the live OAR subprocess (zero fake in-memory success)!
        const oarCalls = readJsonLines(oarCallsLog);
        expect(
          oarCalls.filter((c) => c.op === "prompt").map((c) => c.input),
        ).toEqual([
          "initial-steer-turn",
          "reject-hold-prompt",
          "after-rejected-hold",
          "idle-oar-sendheld",
        ]);
        expect(
          oarCalls.some(
            (c) => c.op === "steer" && c.input === "mid-turn-steer-injection",
          ),
        ).toBe(true);
        expect(
          oarCalls.some(
            (c) => c.op === "steer" && c.input === "held-steer-injection",
          ),
        ).toBe(true);
        expect(
          oarCalls.some(
            (c) => c.op === "prompt" && c.input === "idle-oar-sendheld",
          ),
        ).toBe(true);
        expect(oarCalls.some((c) => c.op === "compact")).toBe(true);
        expect(
          oarCalls.some((c) => c.op === "stopTask" && c.taskId === "oar-bg-1"),
        ).toBe(true);
        expect(oarCalls.some((c) => c.op === "goalSet")).toBe(true);
        expect(oarCalls.some((c) => c.op === "goalRead")).toBe(true);
        expect(oarCalls.some((c) => c.op === "goalClear")).toBe(true);

        const steerSaved = requirePresent(
          sessions.get(steerRec.id),
          "steer rec",
        );
        const steerTranscript = JSON.stringify(
          sessions.transcript(steerSaved).messages,
        );
        expect(steerTranscript).toContain("mid-turn-steer-injection");
        expect(steerTranscript).toContain("held-steer-injection");
      },
      60_000,
    );

    bloodTest(
      "Fault Matrix Rows 1 & 2 (Formal Host + Real SQLite): Rollback freezes cursor then commits once; Lost commitAck dedupes with 0 dup rows/tools/billing",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = mkdtempSync(join(tempRoot, "yuki-n3-row12-"));
        const dataDir = join(dir, "data");
        const projectDir = join(dir, "project");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });
        const acpScript = writeN3AcpAgent(dir);
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });

        poisonLegacyTsSessionPaths();

        const daemonOpts = {
          backend: "blood" as const,
          bloodServerBin,
          acpCommand: process.execPath,
          acpArgs: [acpScript, "--unique-session"],
          root: join(dir, "broker"),
          fingerprint: "fp-n3-row12",
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 5000, requestMs: 10_000 },
        };

        async function boot() {
          const host = await startHost({
            dataDir,
            port: 0,
            timer: false,
            localDaemon: daemonOpts,
          });
          cleanups.push(async () => {
            await host.localDaemon?.stopBroker(true).catch(() => undefined);
            await host.stop().catch(() => undefined);
          });
          vi.spyOn(host.product.sessions, "open").mockImplementation(
            forbidLegacy,
          );
          const client = await openPipeClient(host.port, host.token);
          cleanups.push(() => {
            client.close();
          });
          return { host, client };
        }

        const commits = vi.spyOn(SessionStore.prototype, "applyCommitBatch");
        const { host: host1, client: client1 } = await boot();
        const { project } = await client1.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: projectDir, name: "Row12" },
        );
        const { agent } = await client1.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "Row12Acp", runtime: "acp" },
        );
        const { conversation: chat } = await client1.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "Row12Chat",
          agentIds: [agent.id],
        });
        await followTarget(client1, `conversations.${chat.id}`);
        const timelineOf = (c: ReturnType<typeof connect>): MessageView[] =>
          section<TimelineSection>(c, `conversations.${chat.id}`, "timeline")
            ?.messages ?? [];

        // Establish committed baseline (remote_seq >= 10) across two clean turns
        // (cumulative counters: Turn 1 = 100/25, Turn 2 = 200/50 -> +100/+25 each).
        for (let i = 1; i <= 2; i++) {
          const s = await client1.call<ConversationResults["send"]>(
            "conversations",
            "send",
            {
              conversationId: chat.id,
              text: `delayed-turn:15:${String(i * 100)}:${String(i * 25)}:baseline-${String(i)}`,
            },
          );
          const rid = requirePresent(s.replies[0]?.id, "baseline reply");
          await until(
            () =>
              timelineOf(client1).some(
                (m) => m.id === rid && m.status === "done",
              ),
            `baseline ${String(i)} done`,
            15_000,
          );
        }

        const sessionId = String(
          requirePresent(
            host1.store.value(
              "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
              chat.id,
              agent.id,
            ),
            "session id",
          ),
        );
        const committedBefore = Number(
          host1.store.value(
            "SELECT remote_seq FROM session WHERE id = ?",
            sessionId,
          ) ?? -1,
        );
        const usageCountBefore = Number(
          host1.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            sessionId,
          ) ?? 0,
        );
        expect(committedBefore).toBeGreaterThanOrEqual(10);
        expect(usageCountBefore).toBe(2);

        // === ROW 1: Inject real SQLite rollback on the next turn's usage/session commit ===
        let failUsage = true;
        host1.store.db.function("n3_fail_row1", () => (failUsage ? 1 : 0));
        host1.store.db.exec(`
          CREATE TEMP TRIGGER n3_row1_rollback
          BEFORE INSERT ON usage
          WHEN n3_fail_row1()
          BEGIN
            SELECT RAISE(ABORT, 'simulated SQLite rollback on seq 11-14');
          END;
        `);

        const sentRb = await client1.call<ConversationResults["send"]>(
          "conversations",
          "send",
          {
            conversationId: chat.id,
            text: "usage-tool:row1-tool.txt:700:150",
          },
        );
        const rbReplyId = requirePresent(sentRb.replies[0]?.id, "rb reply");
        await until(
          () =>
            timelineOf(client1).some(
              (m) =>
                m.id === rbReplyId &&
                m.status === "waiting_for_input" &&
                readAskRequestId(m) !== undefined,
            ),
          "row1 approval card",
          15_000,
        );
        const rbRow = requirePresent(
          timelineOf(client1).find((m) => m.id === rbReplyId),
          "rb row",
        );
        const rbReqId = requirePresent(readAskRequestId(rbRow), "rb reqId");
        await client1.call("conversations", "answerAsk", {
          conversationId: chat.id,
          messageId: rbReplyId,
          requestId: rbReqId,
          answer: {
            kind: "answered",
            answers: { decision: { selected: ["allow_once"] } },
          },
        });

        // Wait until Blood sends final batch and SQLite rolls it back (ok: false ack sent!).
        await until(
          () =>
            commits.mock.results.some(
              (result) =>
                result.type === "return" &&
                result.value.sessionId === sessionId &&
                !result.value.ok,
            ),
          "row1 rollback ack recorded",
          15_000,
        );

        // Persisted cursor MUST stay frozen at `committedBefore` (zero advance past rolled-back rows)!
        expect(
          host1.store.value(
            "SELECT remote_seq FROM session WHERE id = ?",
            sessionId,
          ),
        ).toBe(committedBefore);
        expect(
          host1.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            sessionId,
          ),
        ).toBe(usageCountBefore);

        // Lift SQLite fault -> Blood recovery commits the frozen batch ONCE with exact billing!
        failUsage = false;
        host1.store.db.exec("DROP TRIGGER n3_row1_rollback;");
        await until(
          () =>
            timelineOf(client1).some(
              (m) => m.id === rbReplyId && m.status === "done",
            ),
          "row1 reply recovered & done",
          15_000,
        );
        const committedAfterRow1 = Number(
          host1.store.value(
            "SELECT remote_seq FROM session WHERE id = ?",
            sessionId,
          ) ?? -1,
        );
        expect(committedAfterRow1).toBeGreaterThan(committedBefore);
        expect(
          host1.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            sessionId,
          ),
        ).toBe(usageCountBefore + 1);
        // Tool file written EXACTLY once!
        expect(
          readFileSync(join(projectDir, "row1-tool.txt"), "utf8")
            .trim()
            .split("\n"),
        ).toHaveLength(1);
        const usageAfterRow1 = host1.product.sessions.usage(
          requirePresent(host1.product.sessions.get(sessionId), "rec row1"),
        );
        expect(usageAfterRow1.input).toBe(200 + 500);
        expect(usageAfterRow1.output).toBe(50 + 100);

        // === ROW 2: Commit succeeds in SQLite, `commitAck` is lost -> reconnect verifies & dedupes ===
        const prog1 = requirePresent(
          host1.localDaemon?.program,
          "broker program 1",
        );
        const brokerPid = prog1.hello.pid;
        const origNotify = prog1.notify.bind(prog1);
        let droppedAck = false;
        vi.spyOn(prog1, "notify").mockImplementation((method, params) => {
          if (
            method === "session.commitAck" &&
            params !== undefined &&
            params.sessionId === sessionId &&
            params.ok === true &&
            !droppedAck &&
            commits.mock.calls.some(
              ([batch]) =>
                batch.sessionId === sessionId &&
                batch.final &&
                batch.batchSeq === params.batchSeq &&
                batch.toRemoteSeq > committedAfterRow1,
            )
          ) {
            droppedAck = true;
            return;
          }
          origNotify(method, params);
        });

        const sentLost = await client1.call<ConversationResults["send"]>(
          "conversations",
          "send",
          {
            conversationId: chat.id,
            text: "usage-tool:row2-lost-ack.txt:1020:230",
          },
        );
        const lostReplyId = requirePresent(
          sentLost.replies[0]?.id,
          "lost reply",
        );
        await until(
          () =>
            timelineOf(client1).some(
              (m) =>
                m.id === lostReplyId &&
                m.status === "waiting_for_input" &&
                readAskRequestId(m) !== undefined,
            ),
          "row2 approval card",
          15_000,
        );
        const lostRow = requirePresent(
          timelineOf(client1).find((m) => m.id === lostReplyId),
          "lost row",
        );
        const lostReqId = requirePresent(
          readAskRequestId(lostRow),
          "lost reqId",
        );
        await client1.call("conversations", "answerAsk", {
          conversationId: chat.id,
          messageId: lostReplyId,
          requestId: lostReqId,
          answer: {
            kind: "answered",
            answers: { decision: { selected: ["allow_once"] } },
          },
        });
        await until(
          () =>
            timelineOf(client1).some(
              (m) => m.id === lostReplyId && m.status === "done",
            ),
          "row2 reply done locally despite dropped commitAck",
          15_000,
        );
        expect(droppedAck).toBe(true);

        const entriesBeforeReconnect = Number(
          host1.store.value(
            "SELECT COUNT(*) FROM session_entry WHERE session_id = ?",
            sessionId,
          ) ?? 0,
        );
        const usageRowsBeforeReconnect = Number(
          host1.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            sessionId,
          ) ?? 0,
        );
        expect(usageRowsBeforeReconnect).toBe(usageCountBefore + 2);

        // Stop Host #1 (Broker stays alive with unacked final batch!) -> boot Host #2!
        client1.close();
        await host1.stop();

        commits.mockClear();
        const { host: host2 } = await boot();
        expect(host2.localDaemon?.program?.hello.pid).toBe(brokerPid);

        // Reattach -> Blood replays unacked final batch -> Host #2 dedupes with 0 dup rows/tools/billing!
        const rec2 = requirePresent(
          host2.product.sessions.get(sessionId),
          "reloaded session row2",
        );
        await host2.product.sessions.blood.reattach(rec2);
        await until(
          () =>
            commits.mock.results.some(
              (result) =>
                result.type === "return" &&
                result.value.sessionId === sessionId &&
                result.value.ok,
            ),
          "host2 replayed batch acked cleanly",
          10_000,
        );
        expect(
          host2.store.value(
            "SELECT COUNT(*) FROM session_entry WHERE session_id = ?",
            sessionId,
          ),
        ).toBe(entriesBeforeReconnect);
        expect(
          host2.store.value(
            "SELECT COUNT(*) FROM usage WHERE session_id = ?",
            sessionId,
          ),
        ).toBe(usageRowsBeforeReconnect);
        expect(
          readFileSync(join(projectDir, "row2-lost-ack.txt"), "utf8")
            .trim()
            .split("\n"),
        ).toHaveLength(1);
        const finalUsage = host2.product.sessions.usage(
          requirePresent(host2.product.sessions.get(sessionId), "rec2 final"),
        );
        expect(finalUsage.input).toBe(200 + 500 + 320);
        expect(finalUsage.output).toBe(50 + 100 + 80);
      },
      60_000,
    );

    bloodTest(
      "Fault Matrix Rows 3 & 4 (Formal Host + Real SQLite): Host exit rejoin without respawn; Broker/Agent crash distinguishes log recovery vs run resumption",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = mkdtempSync(join(tempRoot, "yuki-n3-row34-"));
        const dataDir = join(dir, "data");
        const projectDir = join(dir, "project");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });
        const acpScript = writeN3AcpAgent(dir);
        const acpLog = join(dir, "acp-row34.jsonl");
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });

        poisonLegacyTsSessionPaths();

        async function bootWith(opts: {
          readonly loadSession: boolean;
          readonly fp: string;
          readonly rootDir: string;
        }) {
          const host = await startHost({
            dataDir,
            port: 0,
            timer: false,
            localDaemon: {
              backend: "blood",
              bloodServerBin,
              acpCommand: process.execPath,
              acpArgs: [
                acpScript,
                "--unique-session",
                "--log-file",
                acpLog,
                ...(opts.loadSession ? ["--load-session"] : []),
              ],
              root: opts.rootDir,
              fingerprint: opts.fp,
              idleMs: 60_000,
              unattendedMs: 60_000,
              remote: { helloMs: 5000, requestMs: 10_000 },
            },
          });
          cleanups.push(async () => {
            await host.localDaemon?.stopBroker(true).catch(() => undefined);
            await host.stop().catch(() => undefined);
          });
          vi.spyOn(host.product.sessions, "open").mockImplementation(
            forbidLegacy,
          );
          const client = await openPipeClient(host.port, host.token);
          cleanups.push(() => {
            client.close();
          });
          return { host, client };
        }

        const brokerRoot = join(dir, "broker");

        // === ROW 3: Host #1 exits while Broker + Agent keep running -> Agent finishes -> Host #2 rejoins same Broker PID without respawning ===
        const { host: host1, client: client1 } = await bootWith({
          loadSession: true,
          fp: "fp-n3-row34",
          rootDir: brokerRoot,
        });
        const { project } = await client1.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: projectDir, name: "Row34" },
        );
        const { agent } = await client1.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "Row34Acp", runtime: "acp" },
        );
        const { conversation: chat } = await client1.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "Row34Chat",
          agentIds: [agent.id],
        });
        await followTarget(client1, `conversations.${chat.id}`);
        const timelineOf = (c: ReturnType<typeof connect>): MessageView[] =>
          section<TimelineSection>(c, `conversations.${chat.id}`, "timeline")
            ?.messages ?? [];

        const sentLive = await client1.call<ConversationResults["send"]>(
          "conversations",
          "send",
          {
            conversationId: chat.id,
            text: "delayed-turn:500:610:90:finished-while-host-down",
          },
        );
        const liveReplyId = requirePresent(
          sentLive.replies[0]?.id,
          "live reply",
        );
        await until(
          () => {
            const sid = host1.store.value(
              "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
              chat.id,
              agent.id,
            );
            return (
              typeof sid === "string" &&
              host1.localDaemon?.program?.hello.pid !== undefined &&
              host1.product.sessions.blood.isRunning(sid) &&
              (host1.product.sessions.get(sid)?.lastSeq ?? 0) >= 1
            );
          },
          "blood broker connected and turn prompt accepted & committed before host1 exits",
          15_000,
        );
        const brokerPid1 = requirePresent(
          host1.localDaemon?.program?.hello.pid,
          "broker pid 1",
        );
        const connGen1 = host1.product.sessions.blood.connGen;
        const sessionId = String(
          requirePresent(
            host1.store.value(
              "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
              chat.id,
              agent.id,
            ),
            "session id",
          ),
        );
        const nativeIdBefore = requirePresent(
          host1.product.sessions.get(sessionId)?.nativeId,
          "native id before host stop",
        );

        // Host #1 exits while Blood Broker + Agent remain alive!
        client1.close();
        await host1.stop();

        // Wait until the detached ACP agent finishes with NO Host connected.
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 650);
        });

        // Host #2 boots -> rejoins SAME Broker PID without respawning agent!
        const { host: host2, client: client2 } = await bootWith({
          loadSession: true,
          fp: "fp-n3-row34",
          rootDir: brokerRoot,
        });
        expect(host2.localDaemon?.program?.hello.pid).toBe(brokerPid1);
        expect(host2.product.sessions.blood.connGen).toBeGreaterThan(connGen1);

        await followTarget(client2, `conversations.${chat.id}`);
        await until(
          () =>
            timelineOf(client2).some(
              (m) => m.id === liveReplyId && m.status === "done",
            ),
          "row3 reply completed losslessly on host2",
          15_000,
        );
        const recAfterRow3 = requirePresent(
          host2.product.sessions.get(sessionId),
          "rec after row3",
        );
        expect(recAfterRow3.nativeId).toBe(nativeIdBefore);
        const transcript3 = host2.product.sessions.transcript(recAfterRow3);
        expect(JSON.stringify(transcript3.messages)).toContain(
          "finished-while-host-down",
        );
        const usage3 = host2.product.sessions.usage(recAfterRow3);
        expect(usage3.input).toBe(610);
        expect(usage3.output).toBe(90);

        // === ROW 4: Crash the Broker process (SIGKILL) -> distinguish log recovery vs run resumption ===
        // 4a. With `nativeId` AND `loadSession: true` (`supportsResume: true`):
        client2.close();
        await host2.stop();
        process.kill(brokerPid1, "SIGKILL");
        expect(await waitPidGone(brokerPid1, 4000)).toBe(true);

        const { host: host3, client: client3 } = await bootWith({
          loadSession: true,
          fp: "fp-n3-row34",
          rootDir: brokerRoot,
        });
        await host3.localDaemon?.ensureConnected();
        const brokerPid3 = requirePresent(
          host3.localDaemon?.program?.hello.pid,
          "broker pid 3",
        );
        expect(brokerPid3).not.toBe(brokerPid1);
        const recAfterCrash = requirePresent(
          host3.product.sessions.get(sessionId),
          "persisted session after crash",
        );
        // Blood `session.planRecovery` classifies resumable vs non-resumable vs missing nativeId!
        const planResumable =
          await host3.product.sessions.blood.drivers.planRecovery(
            recAfterCrash,
          );
        expect(planResumable).toEqual({
          kind: "resume_run",
          nativeId: nativeIdBefore,
          canRecoverLog: true,
          canResumeRun: true,
        });

        // 4b. When runtime lacks resume capability (`runtimeSupportsResume: false`) -> explicit interrupted!
        const planNoResume =
          await host3.product.sessions.blood.drivers.planRecovery(
            recAfterCrash,
            { runtimeSupportsResume: false },
          );
        expect(planNoResume.kind).toBe("log_recovered_interrupted");
        expect(planNoResume.canRecoverLog).toBe(true);
        expect(planNoResume.canResumeRun).toBe(false);

        // 4c. When `nativeId` is absent -> explicit interrupted (cannot resume run)!
        const planNoNativeId =
          await host3.product.sessions.blood.drivers.planRecovery(
            { ...recAfterCrash, nativeId: null },
            { runtimeSupportsResume: true },
          );
        expect(planNoNativeId.kind).toBe("log_recovered_interrupted");
        expect(planNoNativeId.canRecoverLog).toBe(true);
        expect(planNoNativeId.canResumeRun).toBe(false);

        // Next turn on resumable session actually calls ACP `session/load` keeping the SAME `nativeId`!
        await followTarget(client3, `conversations.${chat.id}`);
        const sentResumed = await client3.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId: chat.id, text: "after-broker-crash-resumed" },
        );
        const resumedReplyId = requirePresent(
          sentResumed.replies[0]?.id,
          "resumed reply",
        );
        await until(
          () =>
            timelineOf(client3).some(
              (m) => m.id === resumedReplyId && m.status === "done",
            ),
          "resumed reply done via session/load",
          15_000,
        );
        expect(host3.product.sessions.get(sessionId)?.nativeId).toBe(
          nativeIdBefore,
        );
        const logEvents = readJsonLines(acpLog);
        expect(
          logEvents.some(
            (e) => e.kind === "session/load" && e.sessionId === nativeIdBefore,
          ),
        ).toBe(true);

        // 4d. Non-resumable runtime (`loadSession: false`) after crash: persisted transcript intact,
        // `resumeChat` returns explicit `{ gone: true }`, and fresh turn opens new session (never `session/load`).
        const { conversation: noResChat } = await client3.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "NoResumeChat",
          agentIds: [agent.id],
        });
        client3.close();
        await host3.localDaemon?.stopBroker(true);
        await host3.stop();

        const { host: host4, client: client4 } = await bootWith({
          loadSession: false,
          fp: "fp-n3-row4-nores",
          rootDir: join(dir, "broker-nores"),
        });
        await followTarget(client4, `conversations.${noResChat.id}`);
        const sentNoRes = await client4.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId: noResChat.id, text: "before-crash-nores" },
        );
        const noResReplyId = requirePresent(
          sentNoRes.replies[0]?.id,
          "nores reply",
        );
        await until(
          () =>
            (
              section<TimelineSection>(
                client4,
                `conversations.${noResChat.id}`,
                "timeline",
              )?.messages ?? []
            ).some((m) => m.id === noResReplyId && m.status === "done"),
          "nores first turn done",
          15_000,
        );
        const noResSessionId = String(
          requirePresent(
            host4.store.value(
              "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
              noResChat.id,
              agent.id,
            ),
            "nores session id",
          ),
        );
        const noResNativeBefore = requirePresent(
          host4.product.sessions.get(noResSessionId)?.nativeId,
          "nores native id",
        );
        // Crash broker -> boot fresh host -> resumeChat returns explicit gone; planRecovery reports interrupted!
        const noResBrokerPid = requirePresent(
          host4.localDaemon?.program?.hello.pid,
          "nores broker pid",
        );
        client4.close();
        await host4.stop();
        process.kill(noResBrokerPid, "SIGKILL");
        expect(await waitPidGone(noResBrokerPid, 4000)).toBe(true);

        const { host: host5 } = await bootWith({
          loadSession: false,
          fp: "fp-n3-row4-nores",
          rootDir: join(dir, "broker-nores"),
        });
        await host5.localDaemon?.ensureConnected();
        const noResRec = requirePresent(
          host5.product.sessions.get(noResSessionId),
          "nores rec after crash",
        );
        // Persisted transcript log is recovered intact!
        expect(
          JSON.stringify(host5.product.sessions.transcript(noResRec).messages),
        ).toContain("before-crash-nores");
        const noResPlan =
          await host5.product.sessions.blood.drivers.planRecovery(noResRec);
        expect(noResPlan.kind).toBe("log_recovered_interrupted");
        expect(noResPlan.canRecoverLog).toBe(true);
        expect(noResPlan.canResumeRun).toBe(false);
        const resumeOutcome = await host5.product.sessions.resumeChat(
          noResRec,
          agent,
        );
        expect("gone" in resumeOutcome && resumeOutcome.gone).toBe(true);
        // 4e. Also SIGKILL the live ACP agent process directly while Blood Broker stays alive ->
        // Broker detects EOF, marks session dead/failed, and planRecovery distinguishes log recovery vs run resumption!
        const liveTurnBeforeKill = host5.product.sessions.run(
          noResRec,
          agent,
          "delayed-turn:5000:50:10:killed-mid-turn",
          "KillAgentChat",
        );
        await until(
          () => host5.product.sessions.blood.isRunning(noResSessionId),
          "agent turn running before SIGKILL",
          10_000,
        );
        const stBeforeKill = await requirePresent(
          host5.localDaemon?.program,
          "host5 prog",
        ).request("daemon.status", {});
        const liveSessEntry = requirePresent(
          stBeforeKill.sessions.find((s) => s.hostId === noResSessionId),
          "live session before agent kill",
        );
        const agentChildPid = Number(
          Reflect.get(liveSessEntry, "childPid") ?? 0,
        );
        expect(agentChildPid).toBeGreaterThan(0);
        process.kill(agentChildPid, "SIGKILL");
        const killedOutcome = await liveTurnBeforeKill;
        expect(killedOutcome.end.status).toBe("failed");
        const planAfterAgentKill =
          await host5.product.sessions.blood.drivers.planRecovery(
            requirePresent(
              host5.product.sessions.get(noResSessionId),
              "rec after agent kill",
            ),
          );
        expect(planAfterAgentKill.kind).toBe("log_recovered_interrupted");
        expect(planAfterAgentKill.canRecoverLog).toBe(true);
        expect(planAfterAgentKill.canResumeRun).toBe(false);
        expect(noResRec.nativeId).toBe(noResNativeBefore);
      },
      60_000,
    );

    bloodTest(
      "Fault Matrix Row 5 (Formal Host + Real Broker): Evicted replay gap reported explicitly & stale connGen callback cannot overwrite or release live instance (Postmortem 083)",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = mkdtempSync(join(tempRoot, "yuki-n3-row5-"));
        const dataDir = join(dir, "data");
        const projectDir = join(dir, "project");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });
        const acpScript = writeN3AcpAgent(dir);
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });

        poisonLegacyTsSessionPaths();

        // Small retention window (`retainBytes: 2048`, `journalBytes: 0`) so multi-chunk output evicts early seqs!
        const brokerRoot = join(dir, "broker");
        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            acpCommand: process.execPath,
            acpArgs: [acpScript, "--unique-session"],
            root: brokerRoot,
            fingerprint: "fp-n3-row5",
            retainBytes: 2048,
            journalBytes: 0,
            idleMs: 60_000,
            unattendedMs: 60_000,
            remote: { helloMs: 5000, requestMs: 10_000 },
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true).catch(() => undefined);
          await host.stop().catch(() => undefined);
        });
        vi.spyOn(host.product.sessions, "open").mockImplementation(
          forbidLegacy,
        );

        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });

        const { project } = await client.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: projectDir, name: "Row5" },
        );
        const { agent } = await client.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "Row5Acp", runtime: "acp" },
        );
        const { conversation: chat } = await client.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "Row5Chat",
          agentIds: [agent.id],
        });
        await followTarget(client, `conversations.${chat.id}`);

        // Emit enough chunk records to evict early seqs (0..N) from the 2 KiB ring!
        const sentFlood = await client.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId: chat.id, text: "flood-chunks:30:256" },
        );
        const floodReplyId = requirePresent(
          sentFlood.replies[0]?.id,
          "flood reply",
        );
        await until(
          () =>
            (
              section<TimelineSection>(
                client,
                `conversations.${chat.id}`,
                "timeline",
              )?.messages ?? []
            ).some((m) => m.id === floodReplyId && m.status === "done"),
          "flood turn done",
          15_000,
        );

        const sessionId = String(
          requirePresent(
            host.store.value(
              "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
              chat.id,
              agent.id,
            ),
            "row5 session id",
          ),
        );
        const rec = requirePresent(
          host.product.sessions.get(sessionId),
          "row5 rec",
        );
        const nativeId = requirePresent(rec.nativeId, "row5 nativeId");

        // 5a. Evicted replay gap: asking for `afterSeq: 0` MUST return explicit `ErrorCode.gap` (-32001)!
        const prog1 = requirePresent(host.localDaemon?.program, "prog1");
        let gapError: unknown = null;
        try {
          await prog1.request("session.attach", {
            sessionId: nativeId,
            hostId: sessionId,
            runtimeId: "acp",
            afterSeq: 0,
          });
        } catch (error) {
          gapError = error;
        }
        expect(gapError).toBeInstanceOf(Error);
        expect(
          typeof gapError === "object" && gapError !== null
            ? Reflect.get(gapError, "remoteCode")
            : null,
        ).toBe(GAP_ERROR_CODE);

        // Blood `session.planRecovery` ALSO reports explicit `resync_after_gap` for evicted cursor!
        const gapPlan = await host.product.sessions.blood.drivers.planRecovery({
          ...rec,
          remoteSeq: 0,
        });
        expect(gapPlan.kind).toBe("resync_after_gap");
        if (gapPlan.kind === "resync_after_gap") {
          expect(gapPlan.earliestSeq).toBeGreaterThan(1);
        }

        // 5b. Stale `connGen` callback (Postmortem 083):
        // Open 2 additional live socket connections (`connGen` = 2 and 3) to the SAME Blood Broker!
        const openBrokerConn = async () => {
          const daemon = new LocalDaemon({
            dataDir,
            primaryId: "local",
            store: host.store,
            warn: () => undefined,
            options: {
              backend: "blood",
              bloodServerBin,
              root: brokerRoot,
              fingerprint: "fp-n3-row5",
              remote: { helloMs: 5000, requestMs: 10_000 },
            },
          });
          const connected = await daemon.tryConnectExisting();
          expect(connected).toBe(true);
          cleanups.push(() => {
            daemon.detach();
          });
          return requirePresent(daemon.program, "broker connection program");
        };
        const staleConn = await openBrokerConn();
        const liveConn = await openBrokerConn();

        const staleGen = Number(Reflect.get(staleConn.hello, "connGen"));
        const liveGen = Number(Reflect.get(liveConn.hello, "connGen"));
        expect(liveGen).toBeGreaterThan(staleGen);

        // Live connection (higher connGen) attaches and owns the session!
        const statusNow = await liveConn.request("daemon.status", {});
        const liveEntry = requirePresent(
          statusNow.sessions.find((s) => s.sessionId === nativeId),
          "live broker session",
        );
        const liveLastSeq = Number(Reflect.get(liveEntry, "lastSeq") ?? 0);
        const takeOver = await liveConn.request("session.attach", {
          sessionId: nativeId,
          hostId: sessionId,
          runtimeId: "acp",
          afterSeq: liveLastSeq,
        });
        expect(takeOver.dead).toBe(false);

        // Start a turn on the live connection (waiting for approval).
        const approvalArrived =
          Promise.withResolvers<Record<string, unknown>>();
        liveConn.on("session.approvalRequest", (p) => {
          approvalArrived.resolve(p);
        });
        const livePrompt = await rawBrokerRequest(liveConn, "session.control", {
          sessionId: nativeId,
          op: "prompt",
          args: {
            input: "usage-tool:row5-live.txt:150:40",
            options: { turnId: "turn-row5-live" },
          },
        });
        expect(livePrompt).toMatchObject({ kind: "accepted" });
        const approvalReq = await approvalArrived.promise;

        // Stale connection (older connGen!) tries EVERY destructive mutation:
        // attach, abort, dispose, prompt, goalSet, commitAck -> ALL MUST BE REJECTED!
        await expect(
          staleConn.request("session.attach", {
            sessionId: nativeId,
            hostId: sessionId,
            runtimeId: "acp",
            afterSeq: liveLastSeq,
          }),
        ).rejects.toThrow(/does not match the session owner/u);

        const staleDispose = await staleConn.control({
          sessionId: nativeId,
          op: "dispose",
        });
        expect(staleDispose).toMatchObject({
          kind: "rejected",
          code: "stale_owner",
        });

        const staleAbort = await rawBrokerRequest(
          staleConn,
          "session.control",
          {
            sessionId: nativeId,
            op: "abort",
            args: { turnId: "turn-row5-live", killProcessGroup: true },
          },
        );
        expect(staleAbort).toMatchObject({
          kind: "rejected",
          code: "stale_owner",
        });

        const staleGoal = await staleConn.control({
          sessionId: nativeId,
          op: "goalSet",
          args: { options: { objective: "Hijacked goal" } },
        });
        expect(staleGoal).toMatchObject({
          kind: "rejected",
          code: "stale_owner",
        });

        const staleAck = await rawBrokerRequest(
          staleConn,
          "session.commitAck",
          {
            connGen: staleGen,
            sessionId,
            nativeId,
            turnId: "turn-row5-live",
            batchSeq: 1,
            ok: true,
            committedRemoteSeq: liveLastSeq + 1,
            committedEntrySeq: 99,
            error: null,
          },
        );
        expect(staleAck).toMatchObject({ ok: false });
        expect(
          typeof staleAck === "object" && staleAck !== null
            ? String(Reflect.get(staleAck, "outcome"))
            : "",
        ).toContain("stale_owner");

        // Live session MUST STILL BE ALIVE and approval STILL INTACT -> complete cleanly!
        const liveAns = await liveConn.control({
          sessionId: nativeId,
          op: "answerQuestion",
          args: {
            requestId: String(approvalReq.requestId),
            answer: {
              kind: "answered",
              answers: {
                decision: { text: "allow_once" },
                turnId: { text: "turn-row5-live" },
              },
            },
          },
        });
        expect(liveAns).toMatchObject({ kind: "answered" });
        await until(
          () => existsSync(join(projectDir, "row5-live.txt")),
          "live turn completed unaffected by stale connGen attacks",
          10_000,
        );
      },
      60_000,
    );

    bloodTest(
      "Fault Matrix Row 6 (Formal Host + Real SQLite): Background child survives parent turn end & completes, no_terminal_event converges deterministically, late approval rejected across turns, stopTask works",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = mkdtempSync(join(tempRoot, "yuki-n3-row6-"));
        const dataDir = join(dir, "data");
        const projectDir = join(dir, "project");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });
        const acpScript = writeN3AcpAgent(dir);
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });

        poisonLegacyTsSessionPaths();

        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            acpCommand: process.execPath,
            acpArgs: [acpScript, "--unique-session"],
            root: join(dir, "broker"),
            fingerprint: "fp-n3-row6",
            idleMs: 60_000,
            unattendedMs: 60_000,
            remote: { helloMs: 5000, requestMs: 10_000 },
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true).catch(() => undefined);
          await host.stop().catch(() => undefined);
        });
        vi.spyOn(host.product.sessions, "open").mockImplementation(
          forbidLegacy,
        );

        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });

        const { project } = await client.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: projectDir, name: "Row6" },
        );
        const { agent } = await client.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "Row6Acp", runtime: "acp" },
        );
        const { conversation: chat } = await client.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "Row6Chat",
          agentIds: [agent.id],
        });
        await followTarget(client, `conversations.${chat.id}`);
        const timeline = (): MessageView[] =>
          section<TimelineSection>(
            client,
            `conversations.${chat.id}`,
            "timeline",
          )?.messages ?? [];

        // Turn 1: spawns BOTH a standard background child (`bg-child-1`, delayed 600ms after turn end)
        // AND a `no_terminal_event` child (`noterm-child-1`), plus requests an approval (`perm-t1`).
        const sent1 = await client.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId: chat.id, text: "bg-and-approval:600" },
        );
        const reply1Id = requirePresent(sent1.replies[0]?.id, "reply 1");
        await until(
          () =>
            timeline().some(
              (m) =>
                m.id === reply1Id &&
                m.status === "waiting_for_input" &&
                readAskRequestId(m) !== undefined,
            ),
          "turn 1 approval card appeared",
          15_000,
        );
        const sessionId = String(
          requirePresent(
            host.store.value(
              "SELECT session_id FROM participant WHERE conversation_id = ? AND agent_id = ?",
              chat.id,
              agent.id,
            ),
            "row6 session id",
          ),
        );
        const turn1Approval = requirePresent(
          host.product.sessions.blood.approvals.pendingApprovals(sessionId)[0],
          "turn 1 pending approval",
        );

        // Approve Turn 1 -> Turn 1 finishes!
        await client.call("conversations", "answerAsk", {
          conversationId: chat.id,
          messageId: reply1Id,
          requestId: turn1Approval.requestId,
          answer: {
            kind: "answered",
            answers: { decision: { selected: ["allow_once"] } },
          },
        });
        await until(
          () =>
            timeline().some((m) => m.id === reply1Id && m.status === "done"),
          "turn 1 done",
          15_000,
        );

        // Immediately after Turn 1 ended:
        // 1. `noterm-child-1` (`no_terminal_event: 1`) MUST have converged to `completed`!
        // 2. `bg-child-1` (`no_terminal_event: 0`) MUST STILL BE `running` (preserved)!
        await followTarget(client, `sessions.${sessionId}`);
        const childrenAfterT1 = (): NativeChildView[] =>
          section<NativeChildView[]>(
            client,
            `sessions.${sessionId}`,
            "nativeChildren",
          ) ?? [];
        await until(
          () => childrenAfterT1().length >= 2,
          "both native children visible in Wire & SQLite",
          5000,
        );
        const noTermChild = requirePresent(
          childrenAfterT1().find((c) => c.name === "Vibe Helper"),
          "no_terminal_event child",
        );
        const bgChild = requirePresent(
          childrenAfterT1().find((c) => c.name === "Background Analyzer"),
          "background child",
        );
        expect(noTermChild.noTerminalEvent).toBe(true);
        expect(noTermChild.status).toBe("completed");
        expect(bgChild.noTerminalEvent).toBeUndefined();
        expect(bgChild.status).toBe("running");

        // Start Turn 2 (which waits for its OWN approval `perm-t2`):
        const sent2 = await client.call<ConversationResults["send"]>(
          "conversations",
          "send",
          {
            conversationId: chat.id,
            text: "usage-tool:row6-turn2.txt:210:45",
          },
        );
        const reply2Id = requirePresent(sent2.replies[0]?.id, "reply 2");
        await until(
          () =>
            timeline().some(
              (m) =>
                m.id === reply2Id &&
                m.status === "waiting_for_input" &&
                readAskRequestId(m) !== undefined,
            ),
          "turn 2 approval card appeared",
          15_000,
        );
        const turn2Approval = requirePresent(
          host.product.sessions.blood.approvals.pendingApprovals(sessionId)[0],
          "turn 2 pending approval",
        );
        expect(turn2Approval.turnId).not.toBe(turn1Approval.turnId);
        expect(turn2Approval.requestId).not.toBe(turn1Approval.requestId);

        // Send LATE approval from Turn 1 (both with Turn 1's turnId AND forged with Turn 2's turnId)!
        // MUST BE REJECTED as `stale_approval` and NEVER applied to Turn 2!
        const rec = requirePresent(
          host.product.sessions.get(sessionId),
          "row6 rec",
        );
        const late1 =
          await host.product.sessions.blood.approvals.answerApproval(
            rec,
            turn1Approval.requestId,
            turn1Approval.turnId,
            "allow_once",
          );
        expect(late1).toMatchObject({
          kind: "rejected",
          code: "stale_approval",
        });
        const late2 =
          await host.product.sessions.blood.approvals.answerApproval(
            rec,
            turn1Approval.requestId,
            turn2Approval.turnId,
            "allow_once",
          );
        expect(late2).toMatchObject({
          kind: "rejected",
          code: "stale_approval",
        });
        // Turn 2's file MUST NOT have been written by Turn 1's late approval!
        expect(existsSync(join(projectDir, "row6-turn2.txt"))).toBe(false);

        // Now answer Turn 2's REAL approval -> Turn 2 completes!
        await client.call("conversations", "answerAsk", {
          conversationId: chat.id,
          messageId: reply2Id,
          requestId: turn2Approval.requestId,
          answer: {
            kind: "answered",
            answers: { decision: { selected: ["allow_once"] } },
          },
        });
        await until(
          () =>
            timeline().some((m) => m.id === reply2Id && m.status === "done"),
          "turn 2 done",
          15_000,
        );
        expect(existsSync(join(projectDir, "row6-turn2.txt"))).toBe(true);

        // Wait for `bg-child-1` to complete asynchronously AFTER parent Turn 1 ended!
        await until(
          () =>
            childrenAfterT1().find((c) => c.name === "Background Analyzer")
              ?.status === "completed",
          "background child completed asynchronously",
          10_000,
        );
        const completedBg = requirePresent(
          childrenAfterT1().find((c) => c.name === "Background Analyzer"),
          "completed bg child",
        );
        expect(completedBg.output).toContain("bg-analysis-complete");

        // Verify formal Host RPC `sessions.nativeChildDetail` returns persisted steps from SQLite!
        const detail = await client.call<NativeChildDetail>(
          "sessions",
          "nativeChildDetail",
          {
            session: sessionId,
            conversationId: chat.id,
            childKey: completedBg.id,
          },
        );
        expect(detail.child.status).toBe("completed");
        expect(detail.steps.length).toBeGreaterThanOrEqual(2);

        // A damaged reattach snapshot must not replace previously persisted child steps.
        const program = requirePresent(host.localDaemon?.program, "broker");
        const attached = await program.request("session.attach", {
          sessionId: requirePresent(rec.nativeId, "native session"),
          hostId: sessionId,
          runtimeId: rec.runtime,
          afterSeq: rec.remoteSeq ?? -1,
        });
        const snapshots: unknown = Reflect.get(attached, "nativeChildren");
        if (!Array.isArray(snapshots)) {
          throw new TypeError("missing native children on attach");
        }
        const children: unknown[] = snapshots;
        const child = children.find(
          (item) =>
            typeof item === "object" &&
            item !== null &&
            Reflect.get(item, "childKey") === completedBg.id,
        );
        if (typeof child !== "object" || child === null) {
          throw new TypeError("missing completed child");
        }
        Reflect.set(child, "steps", [detail.steps[0], null]);
        const request = vi
          .spyOn(program, "request")
          .mockResolvedValueOnce(attached);
        try {
          await host.product.sessions.blood.reattach(rec);
        } finally {
          request.mockRestore();
        }
        const retained = await client.call<NativeChildDetail>(
          "sessions",
          "nativeChildDetail",
          {
            session: sessionId,
            conversationId: chat.id,
            childKey: completedBg.id,
          },
        );
        expect(retained.steps).toEqual(detail.steps);

        // Also verify `sessions.stopTask` fails closed on ACP (`stopTask: false`) without faking child convergence!
        const sentStop = await client.call<ConversationResults["send"]>(
          "conversations",
          "send",
          { conversationId: chat.id, text: "bg-stop-task:stop-me-1" },
        );
        const stopReplyId = requirePresent(
          sentStop.replies[0]?.id,
          "stop reply",
        );
        await until(
          () =>
            timeline().some(
              (m) => m.id === stopReplyId && m.status === "done",
            ) &&
            childrenAfterT1().some(
              (c) => c.name === "Long Worker" && c.status === "running",
            ),
          "stoppable child running",
          15_000,
        );
        const stoppedRes = await client.call<{ stopped: boolean }>(
          "sessions",
          "stopTask",
          { session: sessionId, taskId: "stop-me-1" },
        );
        expect(stoppedRes.stopped).toBe(false);
        expect(
          childrenAfterT1().find((c) => c.name === "Long Worker")?.status,
        ).toBe("running");
      },
      60_000,
    );

    bloodTest(
      "N3 Isolation: Named/Leader restricted isolation, account switching (profileId A -> B), and ACP fail-closed rejection on restricted/profile",
      async () => {
        expect(existsSync(bloodServerBin)).toBe(true);
        const dir = mkdtempSync(join(tempRoot, "yuki-n3-isolation-"));
        const dataDir = join(dir, "data");
        const cwd = join(dir, "project");
        mkdirSync(cwd, { recursive: true });
        cleanups.push(() => {
          vi.unstubAllEnvs();
          rmSync(dir, { recursive: true, force: true });
        });

        poisonLegacyTsSessionPaths();

        const cli = join(import.meta.dirname, "fixtures/blood-codex.mjs");
        const bin = join(dir, "codex");
        writeFileSync(
          bin,
          `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`,
          { mode: 0o755 },
        );
        vi.stubEnv("HOME", dir);
        vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
        vi.stubEnv("CODEX_PATH", bin);
        vi.stubEnv("OPENAI_API_KEY", "fixture-key");

        const host = await startHost({
          dataDir,
          port: 0,
          timer: false,
          localDaemon: {
            backend: "blood",
            bloodServerBin,
            loginShell: false,
            root: join(dir, "broker"),
            fingerprint: "fp-n3-iso",
          },
        });
        cleanups.push(async () => {
          await host.localDaemon?.stopBroker(true).catch(() => undefined);
          await host.stop().catch(() => undefined);
        });
        vi.spyOn(host.product.sessions, "open").mockImplementation(
          forbidLegacy,
        );

        const client = await openPipeClient(host.port, host.token);
        cleanups.push(() => {
          client.close();
        });

        const { profile: profA } = await client.call<
          RuntimeProfileResults["create"]
        >("runtimeProfiles", "create", { label: "AcctA", runtime: "codex" });
        const { profile: profB } = await client.call<
          RuntimeProfileResults["create"]
        >("runtimeProfiles", "create", { label: "AcctB", runtime: "codex" });
        const { agent } = await client.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "IsoCodex", runtime: "codex", profileId: profA.id },
        );
        const { project } = await client.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: cwd, name: "IsoProj" },
        );
        const { conversation } = await client.call<
          ConversationResults["create"]
        >("conversations", "create", {
          projectId: project.id,
          name: "IsoChat",
          agentIds: [agent.id],
        });

        const sessions = host.product.sessions;
        const rec = sessions.ensure(agent, conversation.id, cwd);

        // 1. Account A run
        const rA = await sessions.run(rec, agent, "acct-a-turn", "IsoChat");
        expect(rA.end.status).toBe("completed");
        const nativeA = requirePresent(rA.record.nativeId, "nativeA");

        // 2. Switch agent to Account B -> Blood disposes Account A session and opens isolated Account B!
        const { agent: agentB } = await client.call<AgentResults["update"]>(
          "agents",
          "update",
          { agentId: agent.id, profileId: profB.id },
        );
        const rB = await sessions.run(
          rA.record,
          agentB,
          "acct-b-turn",
          "IsoChat",
        );
        expect(rB.end.status).toBe("completed");
        expect(rB.record.nativeId).not.toBe(nativeA);

        // 3. Restricted / Leader isolation (`restrictFork: true`) -> opens read-only sandbox + never-escalate!
        const rRestricted = await sessions.run(
          rB.record,
          agentB,
          "leader-restricted-turn",
          "IsoChat",
          { restrictFork: true },
        );
        expect(rRestricted.end.status).toBe("completed");
        expect(sessions.blood.drivers.isRestricted(rec.id)).toBe(true);

        // Verify distinct isolated HOME directories and Leader read-only sandbox in opens.jsonl!
        const opens = readJsonLines(join(cwd, "opens.jsonl"));
        expect(opens).toHaveLength(3);
        expect(opens[0]?.home).toBe(
          join(dataDir, "agent-profiles", "codex", profA.id, "home"),
        );
        expect(opens[1]?.home).toBe(
          join(dataDir, "agent-profiles", "codex", profB.id, "home"),
        );
        expect(opens[2]?.params).toMatchObject({ approvalPolicy: "never" });

        // 4. Native ACP MUST fail-closed on `restricted: true` and `profileId` (Postmortem 151).
        const acpScript = writeN3AcpAgent(dir);
        const acpRec = sessions.ensure(
          { ...agentB, runtime: "acp", profileId: null },
          conversation.id,
          cwd,
        );
        await expect(
          sessions.blood.drivers.start(acpRec, {
            driverProtocol: "acp",
            acpCommand: process.execPath,
            acpArgs: [acpScript, "--unique-session"],
            restricted: true,
          }),
        ).rejects.toThrow(/Leader restrictions|isolated profiles/u);
        await expect(
          sessions.blood.drivers.start(acpRec, {
            driverProtocol: "acp",
            acpCommand: process.execPath,
            acpArgs: [acpScript, "--unique-session"],
            profile: { id: profA.id, sharedHostAssets: false },
          }),
        ).rejects.toThrow(/Leader restrictions|isolated profiles/u);
      },
      45_000,
    );

    bloodTest(
      "Task Restart Recovery (#393/#394 P1): Blood ACP task with pending approval survives Host restart via SessionRecovery.resumeTask, restores ask, and completes cleanly",
      async () => {
        poisonLegacyTsSessionPaths();
        const dir = mkdtempSync(join(tempRoot, "yuki-n3-task-restart-"));
        cleanups.push(() => {
          rmSync(dir, { recursive: true, force: true });
        });
        const dataDir = join(dir, "data");
        const projectDir = join(dir, "project");
        const brokerRoot = join(dir, "broker");
        mkdirSync(projectDir, { recursive: true });
        const acpScript = writeN3AcpAgent(dir);

        const daemonOpts = {
          backend: "blood" as const,
          bloodServerBin,
          acpCommand: process.execPath,
          acpArgs: [acpScript, "--unique-session"],
          root: brokerRoot,
          fingerprint: "fp-n3-task-restart",
          idleMs: 60_000,
          unattendedMs: 60_000,
          remote: { helloMs: 5000, requestMs: 10_000 },
        };

        // Host #1: boot formal Host, create ACP task that pauses waiting for tool approval.
        const host1 = await startHost({
          dataDir,
          port: 0,
          timer: false,
          localDaemon: daemonOpts,
        });
        vi.spyOn(host1.product.sessions, "open").mockImplementation(
          forbidLegacy,
        );
        const client1 = await openPipeClient(host1.port, host1.token);

        const { project } = await client1.call<ProjectResults["add"]>(
          "projects",
          "add",
          { path: projectDir, name: "TaskRestartProj" },
        );
        const { agent } = await client1.call<AgentResults["create"]>(
          "agents",
          "create",
          { name: "TaskRestartAcp", runtime: "acp" },
        );
        const made = await client1.call<TaskResults["create"]>(
          "tasks",
          "create",
          {
            projectId: project.id,
            tasks: [
              {
                title: "RestartApprovalTask",
                description: "usage-tool:task-restart-ok.txt:210:45",
                assignee: agent.id,
              },
            ],
          },
        );
        const task = requirePresent(made.tasks[0], "created task");

        // Locate task execution conversation and wait until approval is pending (`waiting_for_input`).
        let taskConvId = "";
        await until(
          () => {
            const raw = host1.store.value(
              "SELECT id FROM conversation WHERE task_id = ? LIMIT 1",
              task.id,
            );
            if (typeof raw === "string" && raw !== "") {
              taskConvId = raw;
              return true;
            }
            return false;
          },
          "task execution conversation created",
          10_000,
        );
        await followTarget(client1, `conversations.${taskConvId}`);

        let replyId = "";
        let initialRequestId = "";
        await until(
          () => {
            const msgs =
              section<TimelineSection>(
                client1,
                `conversations.${taskConvId}`,
                "timeline",
              )?.messages ?? [];
            const found = msgs.find(
              (m) =>
                m.author === "agent" &&
                m.status === "waiting_for_input" &&
                readAskRequestId(m) !== undefined,
            );
            const reqId =
              found === undefined ? undefined : readAskRequestId(found);
            if (found !== undefined && reqId !== undefined) {
              replyId = found.id;
              initialRequestId = reqId;
              return true;
            }
            return false;
          },
          "task paused waiting for tool approval on Host #1",
          15_000,
        );

        const brokerPid1 = requirePresent(
          host1.localDaemon?.program?.hello.pid,
          "host1 broker pid",
        );

        // STOP Host #1 while Blood Broker + live ACP task session remain paused on approval!
        client1.close();
        await host1.stop();

        // Host #2: restart on SAME dataDir + brokerRoot with legacy TS Fold/Live/open STILL poisoned!
        const host2 = await startHost({
          dataDir,
          port: 0,
          timer: false,
          localDaemon: daemonOpts,
        });
        cleanups.push(async () => {
          await host2.localDaemon?.stopBroker(true).catch(() => undefined);
          await host2.stop().catch(() => undefined);
        });
        vi.spyOn(host2.product.sessions, "open").mockImplementation(
          forbidLegacy,
        );
        const client2 = await openPipeClient(host2.port, host2.token);
        cleanups.push(() => {
          client2.close();
        });
        await followTarget(client2, `conversations.${taskConvId}`);

        // Same Blood Broker PID — zero respawn!
        const brokerPid2 = requirePresent(
          host2.localDaemon?.program?.hello.pid,
          "host2 broker pid",
        );
        expect(brokerPid2).toBe(brokerPid1);

        // Pending approval MUST be restored on Host #2's task execution reply (never dropped!).
        let restoredAskId = "";
        await until(
          () => {
            const msgs =
              section<TimelineSection>(
                client2,
                `conversations.${taskConvId}`,
                "timeline",
              )?.messages ?? [];
            const row = msgs.find((m) => m.id === replyId);
            const reqId =
              row?.status === "waiting_for_input"
                ? readAskRequestId(row)
                : undefined;
            if (reqId !== undefined) {
              restoredAskId = reqId;
              return true;
            }
            return false;
          },
          "pending task approval restored on Host #2",
          15_000,
        );
        expect(restoredAskId).toBe(initialRequestId);

        // Approve on Host #2 -> ACP tool runs, file created, reply & task_run complete cleanly!
        const ans = await client2.call<{ answered: boolean }>(
          "conversations",
          "answerAsk",
          {
            conversationId: taskConvId,
            messageId: replyId,
            requestId: restoredAskId,
            answer: {
              kind: "answered",
              answers: { decision: { selected: ["allow_once"] } },
            },
          },
        );
        expect(ans.answered).toBe(true);

        await until(
          () =>
            (
              section<TimelineSection>(
                client2,
                `conversations.${taskConvId}`,
                "timeline",
              )?.messages ?? []
            ).some((m) => m.id === replyId && m.status === "done"),
          "resumed task reply completed after approval on Host #2",
          15_000,
        );

        // Task run finished cleanly (never hung in `running`), file written, exact single usage!
        await until(
          () =>
            host2.store.value(
              "SELECT status FROM task_run WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
              task.id,
            ) === "completed",
          "task_run transitioned to completed",
          10_000,
        );
        expect(existsSync(join(projectDir, "task-restart-ok.txt"))).toBe(true);
        const usageCount = Number(
          host2.store.value(
            "SELECT count(*) FROM usage u JOIN task_run tr ON tr.id = u.task_run_id WHERE tr.task_id = ?",
            task.id,
          ) ?? 0,
        );
        expect(usageCount).toBe(1);
      },
      45_000,
    );
  },
);
