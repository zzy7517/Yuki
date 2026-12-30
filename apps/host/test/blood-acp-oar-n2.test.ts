import { AgentProfileStore } from "@yuki/runtimes";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sanitizeSecretText } from "../src/redact";
import {
  AdapterDependencyError,
  buildIsolatedAdapterEnv,
  resolveAdapterLaunchPlan,
} from "../src/runtime-adapters";

const repoRoot = resolvePath(import.meta.dirname, "../../..");
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  join(repoRoot, "native/server/dist/yuki-server");
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const test = it.skipIf(
  process.platform === "win32" ||
    (!requireBloodBin && !existsSync(bloodServerBin)),
);
const mockAcpAgentPath = join(
  repoRoot,
  "apps/host/test/fixtures/mock-acp-agent.mjs",
);
const acpExtensionsAgentPath = join(
  repoRoot,
  "apps/host/test/fixtures/acp-extensions/agent.mjs",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function asRecordOrEmpty(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseDriverEvent(raw: unknown): DriverEventMsg | null {
  if (
    !isRecord(raw) ||
    typeof raw.sessionId !== "string" ||
    typeof raw.nativeId !== "string" ||
    typeof raw.seq !== "number" ||
    typeof raw.receivedAtMs !== "number" ||
    !isRecord(raw.payload)
  ) {
    return null;
  }
  return {
    sessionId: raw.sessionId,
    nativeId: raw.nativeId,
    seq: raw.seq,
    receivedAtMs: raw.receivedAtMs,
    payload: raw.payload,
  };
}

function parseRpcResponse(raw: Record<string, unknown>): RpcResponse | null {
  if (typeof raw.id !== "number") {
    return null;
  }
  const errRaw = raw.error;
  const error =
    isRecord(errRaw) &&
    typeof errRaw.code === "number" &&
    typeof errRaw.message === "string"
      ? { code: errRaw.code, message: errRaw.message }
      : undefined;
  return {
    id: raw.id,
    ...(isRecord(raw.result) ? { result: raw.result } : {}),
    ...(error === undefined ? {} : { error }),
  };
}

class ContractBClient {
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

  constructor(command: string, args: readonly string[]) {
    this.proc = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    const stdout = this.proc.stdout;
    if (stdout === null) {
      throw new Error("driver stdout unavailable");
    }
    let lineBuf = "";
    const handleLine = (line: string): void => {
      if (line.trim() === "") {
        return;
      }
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        return;
      }
      if (parsed.method === "driver.event") {
        const ev = parseDriverEvent(parsed.params);
        if (ev === null) {
          return;
        }
        this.events.push(ev);
        for (let i = this.#waiters.length - 1; i >= 0; i--) {
          const waiter = this.#waiters[i];
          if (waiter !== undefined && waiter.pred(ev)) {
            this.#waiters.splice(i, 1);
            waiter.resolve(ev);
          }
        }
        return;
      }
      const resp = parseRpcResponse(parsed);
      if (resp !== null) {
        const entry = this.#pending.get(resp.id);
        if (entry !== undefined) {
          this.#pending.delete(resp.id);
          entry.resolve(resp);
        }
      }
    };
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
            `driver exited unexpectedly (code=${String(code)}, signal=${String(signal)}): ${this.stderr}`,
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
    const stdin = this.proc.stdin;
    if (stdin === null) {
      throw new Error("driver stdin unavailable");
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

function isPidGone(pid: number): boolean {
  if (pid <= 0) {
    return true;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return isRecord(error) && error.code === "ESRCH";
  }
}

async function waitPidGone(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isPidGone(pid)) {
      return true;
    }
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        resolve();
      }, 20);
    });
  }
  return isPidGone(pid);
}

/**
 * Writes an offline ACP agent script that supports:
 * - `dump-env`: echoes `process.env` as JSON in `agent_message_chunk`
 * - `fail-secret`: emits stderr secrets & JSON-RPC error, then keeps serving later prompts
 * - `exit-now`: exits spontaneously so the caller can prove dead-session reopen
 * - `--slow-init-pid <file>`: writes its PID and stalls before replying to `initialize`
 */
async function writeEnvAndRecoveryAcpAgent(dir: string): Promise<string> {
  const scriptPath = join(dir, "env-recovery-acp-agent.mjs");
  const source = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const slowPidIdx = argv.indexOf("--slow-init-pid");
const slowPidFile = slowPidIdx !== -1 ? argv[slowPidIdx + 1] : undefined;
const sid = "env-rec-" + process.pid;

const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const sendUpdate = (update) =>
  send({ method: "session/update", params: { sessionId: sid, update } });

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    if (slowPidFile) {
      writeFileSync(slowPidFile, String(process.pid) + "\\n");
      setTimeout(() => {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      }, 30_000);
      return;
    }
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === "session/prompt") {
    const text = (msg.params?.prompt ?? []).map((b) => b?.text ?? "").join("\\n").trim();
    if (text === "dump-env") {
      sendUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify(process.env) },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    if (text === "fail-secret") {
      process.stderr.write(
        "upstream failed with Bearer tok~secret123456789 and https://u:pass99@host/x\\n",
      );
      send({
        id: msg.id,
        error: {
          code: -32005,
          message: "upstream failed with Bearer tok~secret123456789 and https://u:pass99@host/x",
        },
      });
      return;
    }
    if (text === "exit-now") {
      process.exit(0);
    }
    sendUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "ok:" + text },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  await writeFile(scriptPath, source, "utf8");
  return scriptPath;
}

const tempDirs: string[] = [];
const liveClients: ContractBClient[] = [];

afterEach(async () => {
  for (const client of liveClients.splice(0)) {
    await client.shutdown();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Wave 1 N2: Blood Native ACP Client + Lody Adapter", () => {
  test("Blood yuki-server acp-run drives mock-acp-agent end-to-end: approval creates 1 file, denial creates 0 files, handles fragmented/invalid/out-of-order/stale/duplicate approvals, and redacts stderr", async () => {
    const binStat = await stat(bloodServerBin);
    expect(binStat.isFile()).toBe(true);
    const scratch = await mkdtemp(join(tmpdir(), "yuki-n2-acp-"));
    tempDirs.push(scratch);
    const workDir = join(scratch, "work");
    await mkdir(workDir, { recursive: true });

    const client = new ContractBClient(bloodServerBin, ["acp-run"]);
    liveClients.push(client);

    const opened = await client.call("driver.open", {
      hostId: "host-acp-1",
      runtimeId: "acp.mock",
      cwd: workDir,
      command: process.execPath,
      args: [
        mockAcpAgentPath,
        "--fragmented",
        "--early-notification",
        "--emit-secret-stderr",
        "--refuse-option",
        "effort",
        "--images",
        "true",
      ],
      effort: "high",
    });
    expect(opened.error).toBeUndefined();
    expect(opened.result?.sessionId).toBe("host-acp-1");
    expect(opened.result?.nativeId).toBe("mock-acp-sess-1");
    const openCaps = asRecordOrEmpty(opened.result?.capabilities);
    expect(openCaps.images).toBe(true);
    expect(openCaps.resume).toBe(false);

    const earlyEv = await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "text_delta" &&
        ev.payload.text === "early-before-open",
    );
    expect(earlyEv.nativeId).toBe("mock-acp-sess-1");

    const dupOpen = await client.call("driver.open", {
      hostId: "host-acp-1",
      runtimeId: "acp.mock",
      cwd: workDir,
      command: process.execPath,
      args: [mockAcpAgentPath],
    });
    expect(dupOpen.error?.code).toBe(-32_006);

    // Opening a DIFFERENT hostId while a session is active must return -32007 (busy)
    // and MUST NOT kill the active session.
    const busyOpen = await client.call("driver.open", {
      hostId: "host-acp-other",
      runtimeId: "acp.mock",
      cwd: workDir,
      command: process.execPath,
      args: [mockAcpAgentPath],
    });
    expect(busyOpen.error?.code).toBe(-32_007);

    const p1 = await client.call("driver.prompt", {
      sessionId: "host-acp-1",
      turnId: "turn-approve",
      text: "create-file:approved.txt",
    });
    expect(p1.result?.accepted).toBe(true);

    const req1 = await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" &&
        ev.payload.turnId === "turn-approve",
    );
    const reqId1 = asString(req1.payload.requestId);

    const wrongTurn = await client.call("driver.answerApproval", {
      sessionId: "host-acp-1",
      turnId: "turn-wrong",
      requestId: reqId1,
      decision: "allow_once",
    });
    expect(wrongTurn.result?.kind).toBe("rejected");
    expect(wrongTurn.result?.code).toBe("stale_approval");

    const ans1 = await client.call("driver.answerApproval", {
      sessionId: "host-acp-1",
      turnId: "turn-approve",
      requestId: reqId1,
      decision: "allow_once",
    });
    expect(ans1.result?.kind).toBe("answered");

    const dupAns = await client.call("driver.answerApproval", {
      sessionId: "host-acp-1",
      turnId: "turn-approve",
      requestId: reqId1,
      decision: "allow_once",
    });
    expect(dupAns.result?.kind).toBe("rejected");
    expect(dupAns.result?.code).toBe("stale_approval");

    await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-approve",
    );
    expect(await readdir(workDir)).toEqual(["approved.txt"]);
    expect(await readFile(join(workDir, "approved.txt"), "utf8")).toBe(
      "approved:approved.txt\n",
    );

    const p2 = await client.call("driver.prompt", {
      sessionId: "host-acp-1",
      turnId: "turn-deny",
      text: "create-file:denied.txt",
    });
    expect(p2.result?.accepted).toBe(true);
    const req2 = await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" && ev.payload.turnId === "turn-deny",
    );
    const reqId2 = asString(req2.payload.requestId);
    const ans2 = await client.call("driver.answerApproval", {
      sessionId: "host-acp-1",
      turnId: "turn-deny",
      requestId: reqId2,
      decision: "reject_once",
    });
    expect(ans2.result?.kind).toBe("answered");
    await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" && ev.payload.turnId === "turn-deny",
    );
    expect(await readdir(workDir)).toEqual(["approved.txt"]);

    await client.call("driver.prompt", {
      sessionId: "host-acp-1",
      turnId: "turn-invalid",
      text: "invalid-frame",
    });
    const protoErr = await client.waitForEvent(
      (ev) => ev.payload.kind === "protocol_error",
    );
    expect(asString(protoErr.payload.detail)).toContain("framing");
    await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-invalid",
    );

    await client.call("driver.prompt", {
      sessionId: "host-acp-1",
      turnId: "turn-ooo",
      text: "ooo-tool",
    });
    await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "tool_call_started" &&
        ev.payload.callId === "tc-ooo-1",
    );
    await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "tool_call_finished" &&
        ev.payload.callId === "tc-ooo-1",
    );
    await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" && ev.payload.turnId === "turn-ooo",
    );

    const errRes = await client.call("driver.stderr", {
      sessionId: "host-acp-1",
    });
    const errText = asString(errRes.result?.text);
    expect(errText).not.toContain("mock_secret_bearer_token_xyz");
    expect(errText).not.toContain("mock_cookie_val");
    expect(errText).not.toContain("sk-proj-mocksecret123456");
    expect(errText).toContain("[REDACTED]");

    await client.shutdown();
  });

  test("Blood yuki-server acp-run mid-turn cancel leaves 0 orphan processes and 0 pending approvals", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-n2-cancel-"));
    tempDirs.push(scratch);
    const pidFile = join(scratch, "grandchild.pid");

    const client = new ContractBClient(bloodServerBin, ["acp-run"]);
    liveClients.push(client);

    const opened = await client.call("driver.open", {
      hostId: "host-cancel-1",
      runtimeId: "acp.mock",
      cwd: scratch,
      command: process.execPath,
      args: [mockAcpAgentPath],
    });
    expect(opened.error).toBeUndefined();
    const agentPid = Number(opened.result?.pid ?? 0);
    expect(agentPid).toBeGreaterThan(0);

    await client.call("driver.prompt", {
      sessionId: "host-cancel-1",
      turnId: "turn-slow",
      text: `slow-subchild:${pidFile}`,
    });

    const gcEv = await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "text_delta" &&
        asString(ev.payload.text).startsWith("grandchild:"),
    );
    const grandchildPid = Number(
      asString(gcEv.payload.text).slice("grandchild:".length),
    );
    expect(grandchildPid).toBeGreaterThan(0);

    await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" && ev.payload.turnId === "turn-slow",
    );

    const beforeStatus = await client.call("driver.status", {});
    expect(beforeStatus.result?.pendingApprovals).toBe(1);

    for (const abort of [false, true]) {
      const stale = await client.call("driver.cancel", {
        sessionId: "host-cancel-1",
        turnId: "previous-turn",
        abort,
      });
      expect(stale.error?.code).toBe(-32_008);
    }
    const receiptRes = await client.call("driver.cancel", {
      sessionId: "host-cancel-1",
      turnId: "turn-slow",
      abort: true,
      graceMs: 100,
    });
    expect(receiptRes.error).toBeUndefined();
    expect(receiptRes.result?.status).toBe("aborted");
    expect(receiptRes.result?.orphanRisk).toBe(false);
    expect(receiptRes.result?.pendingApprovalsCleared).toBe(1);

    expect(await waitPidGone(agentPid, 2000)).toBe(true);
    expect(await waitPidGone(grandchildPid, 2000)).toBe(true);

    const afterStatus = await client.call("driver.status", {});
    expect(afterStatus.result?.activeSessions).toBe(0);
    expect(afterStatus.result?.pendingApprovals).toBe(0);
    expect(afterStatus.result?.reservedHostIds).toEqual([]);

    await client.shutdown();
  });

  test("Sibling Blood Native ACP + Lody Adapter runs tool approval/denial/cancel, rejects legacy OAR protocol, and SIGKILLing one ACP subprocess leaves another active Blood ACP session unaffected", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-n2-acp-iso-"));
    tempDirs.push(scratch);
    const siblingWork = join(scratch, "sibling-work");
    const survivorWork = join(scratch, "survivor-work");
    await mkdir(siblingWork, { recursive: true });
    await mkdir(survivorWork, { recursive: true });

    const survivorClient = new ContractBClient(bloodServerBin, ["acp-run"]);
    liveClients.push(survivorClient);

    // Fail-closed rejection of legacy OAR protocol on Blood ACP CLI.
    const rejectedOar = await survivorClient.call("driver.open", {
      protocol: "oar",
      hostId: "host-legacy-oar",
      runtimeId: "codex",
      cwd: survivorWork,
      command: process.execPath,
      args: [mockAcpAgentPath],
    });
    expect(rejectedOar.error?.code).toBe(-32_602);
    expect(rejectedOar.error?.message).toContain(
      "legacy OAR protocol removed; use Blood ACP",
    );

    const survivorOpen = await survivorClient.call("driver.open", {
      hostId: "host-acp-survivor",
      runtimeId: "acp.mock",
      cwd: survivorWork,
      command: process.execPath,
      args: [mockAcpAgentPath, "--session-id", "acp-survivor-1"],
    });
    expect(survivorOpen.error).toBeUndefined();

    const siblingClient = new ContractBClient(bloodServerBin, ["acp-run"]);
    liveClients.push(siblingClient);
    const siblingOpen = await siblingClient.call("driver.open", {
      hostId: "host-acp-sibling",
      runtimeId: "acp.mock",
      cwd: siblingWork,
      command: process.execPath,
      args: [mockAcpAgentPath, "--session-id", "acp-sibling-1"],
    });
    expect(siblingOpen.error).toBeUndefined();
    expect(siblingOpen.result?.sessionId).toBe("host-acp-sibling");
    const siblingChildPid = Number(siblingOpen.result?.pid ?? 0);
    expect(siblingChildPid).toBeGreaterThan(0);

    // Tool approval creates 1 file; duplicate approval is rejected as stale.
    await siblingClient.call("driver.prompt", {
      sessionId: "host-acp-sibling",
      turnId: "turn-sib-approve",
      text: "create-file:sibling-approved.txt",
    });
    const sibReq1 = await siblingClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" &&
        ev.payload.turnId === "turn-sib-approve",
    );
    const sibReqId1 = asString(sibReq1.payload.requestId);
    const sibAns1 = await siblingClient.call("driver.answerApproval", {
      sessionId: "host-acp-sibling",
      turnId: "turn-sib-approve",
      requestId: sibReqId1,
      decision: "allow_once",
    });
    expect(sibAns1.result?.kind).toBe("answered");

    const sibDup = await siblingClient.call("driver.answerApproval", {
      sessionId: "host-acp-sibling",
      turnId: "turn-sib-approve",
      requestId: sibReqId1,
      decision: "allow_once",
    });
    expect(sibDup.result?.kind).toBe("rejected");
    expect(sibDup.result?.code).toBe("stale_approval");

    await siblingClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-sib-approve",
    );
    expect(await readdir(siblingWork)).toEqual(["sibling-approved.txt"]);

    // Tool denial writes 0 files.
    await siblingClient.call("driver.prompt", {
      sessionId: "host-acp-sibling",
      turnId: "turn-sib-deny",
      text: "create-file:sibling-denied.txt",
    });
    const sibReq2 = await siblingClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" &&
        ev.payload.turnId === "turn-sib-deny",
    );
    const sibAns2 = await siblingClient.call("driver.answerApproval", {
      sessionId: "host-acp-sibling",
      turnId: "turn-sib-deny",
      requestId: asString(sibReq2.payload.requestId),
      decision: "reject_once",
    });
    expect(sibAns2.result?.kind).toBe("answered");
    await siblingClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-sib-deny",
    );
    expect(await readdir(siblingWork)).toEqual(["sibling-approved.txt"]);

    // Mid-turn cancel rejects stale turnId and clears pending approvals on matching turnId.
    await siblingClient.call("driver.prompt", {
      sessionId: "host-acp-sibling",
      turnId: "turn-sib-cancel",
      text: "create-file:sibling-cancelled.txt",
    });
    await siblingClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" &&
        ev.payload.turnId === "turn-sib-cancel",
    );
    for (const abort of [false, true]) {
      const stale = await siblingClient.call("driver.cancel", {
        sessionId: "host-acp-sibling",
        turnId: "previous-turn",
        abort,
      });
      expect(stale.error?.code).toBe(-32_008);
    }
    const sibCancel = await siblingClient.call("driver.cancel", {
      sessionId: "host-acp-sibling",
      turnId: "turn-sib-cancel",
      abort: false,
    });
    expect(sibCancel.result?.pendingApprovalsCleared).toBe(1);
    await siblingClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-sib-cancel" &&
        ev.payload.status === "aborted",
    );
    expect(await readdir(siblingWork)).toEqual(["sibling-approved.txt"]);

    // CRASH ISOLATION: hard-kill (SIGKILL) the sibling ACP subprocess and verify
    // the active survivor Blood ACP session continues completely unaffected.
    process.kill(siblingChildPid, "SIGKILL");
    expect(await waitPidGone(siblingChildPid, 2500)).toBe(true);
    await siblingClient.waitForEvent((ev) => ev.payload.kind === "exited");

    await survivorClient.call("driver.prompt", {
      sessionId: "host-acp-survivor",
      turnId: "turn-after-sibling-kill",
      text: "create-file:survived.txt",
    });
    const survReq = await survivorClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" &&
        ev.payload.turnId === "turn-after-sibling-kill",
    );
    const survAns = await survivorClient.call("driver.answerApproval", {
      sessionId: "host-acp-survivor",
      turnId: "turn-after-sibling-kill",
      requestId: asString(survReq.payload.requestId),
      decision: "allow_once",
    });
    expect(survAns.result?.kind).toBe("answered");
    await survivorClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-after-sibling-kill",
    );
    expect(await readdir(survivorWork)).toEqual(["survived.txt"]);

    // Also verify Lody ACP extension peer opens cleanly through Blood Native ACP.
    const lodyClient = new ContractBClient(bloodServerBin, ["acp-run"]);
    liveClients.push(lodyClient);
    const lodyOpen = await lodyClient.call("driver.open", {
      hostId: "host-lody-peer",
      runtimeId: "codex",
      cwd: survivorWork,
      command: process.execPath,
      args: [acpExtensionsAgentPath],
    });
    expect(lodyOpen.error).toBeUndefined();
    const lodyCaps = asRecordOrEmpty(lodyOpen.result?.capabilities);
    expect(lodyCaps.steer).toBe(true);
    expect(lodyCaps.stopTask).toBe(true);
    expect(lodyCaps.goal).toBe(true);

    await lodyClient.shutdown();
    await siblingClient.shutdown();
    await survivorClient.shutdown();
  });

  test("Blood Native ACP + Lody Adapter preserves 0700 account profile isolation, env layering (inherited < extraEnv < profileEnv), and profileEnv non-downgrade", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-n2-acp-profile-"));
    tempDirs.push(scratch);
    const workDir = join(scratch, "work");
    await mkdir(workDir, { recursive: true });
    const envAgent = await writeEnvAndRecoveryAcpAgent(scratch);

    // 1. Real 0700 isolated profile directory via AgentProfileStore.
    const profileStore = new AgentProfileStore(join(scratch, "agent-profiles"));
    const profileId = crypto.randomUUID();
    const prepared = await profileStore.prepare("claude", profileId, {
      sharedHostAssets: false,
    });
    const profileStat = await stat(prepared.home);
    expect(profileStat.mode & 0o777).toBe(0o700);

    // 2. Env layering: inherited < extraEnv < profileEnv (profileEnv cannot be overridden or leaked).
    const isolated = await buildIsolatedAdapterEnv("claude", prepared.home, {
      inherited: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        LAYER_ORDER: "from-login",
        LOGIN_ONLY: "yes",
        CLAUDE_CONFIG_DIR: "/should-be-overridden-by-profile",
        ANTHROPIC_API_KEY: "ambient-must-be-scrubbed",
        LD_PRELOAD: "/tmp/evil.so",
      },
      extraEnv: {
        LAYER_ORDER: "from-given",
        CLAUDE_CONFIG_DIR: "/should-also-be-overridden-by-profile",
        NODE_OPTIONS: "--require=/tmp/evil.js",
      },
    });
    expect(isolated.env.LOGIN_ONLY).toBe("yes");
    expect(isolated.env.LAYER_ORDER).toBe("from-given");
    expect(isolated.env.CLAUDE_CONFIG_DIR).toBe(prepared.home);
    expect(isolated.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(isolated.env.LD_PRELOAD).toBeUndefined();
    expect(isolated.env.NODE_OPTIONS).toBeUndefined();

    // 3. Real Blood ACP child process inherits the exact layered profile envPairs.
    const client = new ContractBClient(bloodServerBin, ["acp-run"]);
    liveClients.push(client);
    const opened = await client.call("driver.open", {
      hostId: "host-prof-1",
      runtimeId: "claude",
      cwd: workDir,
      command: process.execPath,
      args: [envAgent],
      hasProfileEnv: true,
      envPairs: isolated.envPairs,
    });
    expect(opened.error).toBeUndefined();

    await client.call("driver.prompt", {
      sessionId: "host-prof-1",
      turnId: "turn-env",
      text: "dump-env",
    });
    const envEv = await client.waitForEvent(
      (ev) => ev.payload.kind === "text_delta",
    );
    const observedEnv = asRecordOrEmpty(
      JSON.parse(asString(envEv.payload.text)),
    );
    expect(observedEnv.LOGIN_ONLY).toBe("yes");
    expect(observedEnv.LAYER_ORDER).toBe("from-given");
    expect(observedEnv.CLAUDE_CONFIG_DIR).toBe(prepared.home);
    expect(observedEnv.ANTHROPIC_API_KEY).toBeUndefined();
    expect(observedEnv.LD_PRELOAD).toBeUndefined();
    expect(observedEnv.NODE_OPTIONS).toBeUndefined();
    await client.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" && ev.payload.turnId === "turn-env",
    );

    // 4. Duplicate hostId fails closed with -32006.
    const dup = await client.call("driver.open", {
      hostId: "host-prof-1",
      runtimeId: "claude",
      cwd: workDir,
      command: process.execPath,
      args: [envAgent],
    });
    expect(dup.error?.code).toBe(-32_006);

    // 5. Non-downgrade: non-isolated runtime or missing profile home throws AdapterDependencyError (never downgrades to host env).
    await expect(
      resolveAdapterLaunchPlan("opencode", {
        profileHome: prepared.home,
        probeVersion: false,
      }),
    ).rejects.toBeInstanceOf(AdapterDependencyError);
    await expect(
      buildIsolatedAdapterEnv("codex", join(scratch, "does-not-exist")),
    ).rejects.toMatchObject({ code: "isolation_error", fallbackToOar: false });

    await client.shutdown();
  });

  test("Blood Native ACP handles shutdown-during-open, dead-session reopen, prompt error recovery, and secret redaction", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-n2-acp-races-"));
    tempDirs.push(scratch);
    const workDir = join(scratch, "work");
    await mkdir(workDir, { recursive: true });
    const envAgent = await writeEnvAndRecoveryAcpAgent(scratch);

    // 1. Prompt error unlocks activeTurnId, redacts stderr secrets, and allows dead-session reopen.
    const client1 = new ContractBClient(bloodServerBin, ["acp-run"]);
    liveClients.push(client1);
    const open1 = await client1.call("driver.open", {
      hostId: "host-flaky",
      runtimeId: "acp.mock",
      cwd: workDir,
      command: process.execPath,
      args: [envAgent],
    });
    expect(open1.error).toBeUndefined();

    const failPrompt = await client1.call("driver.prompt", {
      sessionId: "host-flaky",
      turnId: "turn-fail",
      text: "fail-secret",
    });
    expect(failPrompt.result?.accepted).toBe(true);
    const failedEnd = await client1.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" && ev.payload.turnId === "turn-fail",
    );
    expect(failedEnd.payload.status).toBe("failed");

    // Next prompt on the SAME session succeeds (proving activeTurnId was unlocked!).
    const recoverPrompt = await client1.call("driver.prompt", {
      sessionId: "host-flaky",
      turnId: "turn-recover",
      text: "recovered",
    });
    expect(recoverPrompt.result?.accepted).toBe(true);
    const recText = await client1.waitForEvent(
      (ev) =>
        ev.payload.kind === "text_delta" && ev.payload.text === "ok:recovered",
    );
    expect(recText.payload.text).toBe("ok:recovered");
    await client1.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-recover",
    );

    // Blood ACP stderr ring redacts Bearer & URL credentials.
    const stderrRes = await client1.call("driver.stderr", {
      sessionId: "host-flaky",
    });
    const stderrText = asString(stderrRes.result?.text);
    expect(stderrText).not.toContain("tok~secret123456789");
    expect(stderrText).not.toContain("pass99");
    expect(stderrText).toContain("[REDACTED]");

    // Spontaneous child exit -> dead session can reopen the SAME hostId cleanly.
    await client1.call("driver.prompt", {
      sessionId: "host-flaky",
      turnId: "turn-exit",
      text: "exit-now",
    });
    await client1.waitForEvent((ev) => ev.payload.kind === "exited");

    const reopened = await client1.call("driver.open", {
      hostId: "host-flaky",
      runtimeId: "acp.mock",
      cwd: workDir,
      command: process.execPath,
      args: [envAgent],
    });
    expect(reopened.error).toBeUndefined();
    expect(reopened.result?.sessionId).toBe("host-flaky");
    const statusAfterReopen = await client1.call("driver.status", {});
    expect(statusAfterReopen.result?.reservedHostIds).toEqual(["host-flaky"]);
    await client1.shutdown();

    // 2. Timeout / shutdown-during-open MUST abort and reap the slow ACP child with 0 orphan processes.
    const slowPidFile = join(scratch, "slow-init.pid");
    const client2 = new ContractBClient(bloodServerBin, ["acp-run"]);
    liveClients.push(client2);
    const openResp = await client2.call("driver.open", {
      hostId: "host-slow-open",
      runtimeId: "acp.mock",
      cwd: workDir,
      command: process.execPath,
      args: [envAgent, "--slow-init-pid", slowPidFile],
      timeoutMs: 400,
    });
    expect(openResp.error).toBeDefined();
    expect(existsSync(slowPidFile)).toBe(true);
    const slowPidContent = await readFile(slowPidFile, "utf8");
    const slowPid = Number(slowPidContent.trim());
    expect(slowPid).toBeGreaterThan(0);
    expect(await waitPidGone(slowPid, 2500)).toBe(true);
    const statusAfterTimeout = await client2.call("driver.status", {});
    expect(statusAfterTimeout.result?.reservedHostIds).toEqual([]);
    await client2.shutdown();

    // 3. Verify Host secret redaction helper scrubs PEM, URL creds, API keys, and Bearer tokens.
    const clean = sanitizeSecretText(
      "https://bob:pw123@h/p\n-----BEGIN PRIVATE KEY-----\nSECRET_KEY\n-----END PRIVATE KEY-----\nX-Api-Key: sk-proj-mocksecret123456\nBearer tok~secret123456789",
    );
    expect(clean).not.toContain("pw123");
    expect(clean).not.toContain("SECRET_KEY");
    expect(clean).not.toContain("sk-proj-mocksecret123456");
    expect(clean).not.toContain("tok~secret123456789");
  });
});
