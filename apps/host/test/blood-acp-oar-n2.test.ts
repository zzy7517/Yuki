import { UnsupportedOptionError, type Seat } from "@yuki/runtimes";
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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOarAdapter,
  redactAdapterSecrets,
} from "../../remote/src/daemon/oar-adapter";
import {
  createSessionKernel,
  sealSession,
  type SessionKernel,
} from "../src/sessions/session-kernel";

type Runtime = Seat["runtime"];

const unsupportedInventory = async (): Promise<
  Extract<
    Awaited<ReturnType<Runtime["skills"]>>,
    { readonly kind: "unsupported" }
  >
> => ({
  kind: "unsupported",
  code: "transport_unavailable",
  reason: "offline test runtime does not expose inventory",
});

function makeOfflineTestRuntime(spec: {
  readonly id: string;
  readonly brandName: string;
  readonly credentials?: Runtime["credentials"];
  readonly session: Runtime["session"];
}): Runtime {
  const build = (placement: Runtime["placement"]): Runtime => ({
    id: spec.id,
    brand: { name: spec.brandName, icon: null },
    execution: "in_process",
    placement,
    withPlacement: build,
    skills: unsupportedInventory,
    commands: unsupportedInventory,
    mcpServers: unsupportedInventory,
    tools: unsupportedInventory,
    ...(spec.credentials === undefined
      ? {}
      : { credentials: spec.credentials }),
    installation: async () => ({
      kind: "available",
      via: "executable",
      command: `offline-${spec.id}`,
    }),
    session: spec.session,
  });
  return build("isolated");
}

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
const oarAdapterPath = join(repoRoot, "apps/remote/src/daemon/oar-adapter.ts");
const tsxLoader = new URL(
  `file://${createRequire(import.meta.url).resolve("tsx")}`,
).href;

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
 * Writes an offline CommonJS OAR runtime module (`--with-runtimes`) built on OAR's official
 * `defineRuntime` + `createSessionKernel` + `sealSession` SPI supporting host approvals, file
 * creation on approval (0 files on denial), and clean mid-turn abort/cancel.
 */
async function writeOfflineOarRuntimeModule(dir: string): Promise<string> {
  const modulePath = join(dir, "offline-oar-runtime.cjs");
  const source = `"use strict";
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

module.exports = async function offlineOar({ oar, kernel: kernelNs }) {
  const { defineRuntime, UnsupportedOptionError } = oar;
  const { createSessionKernel, sealSession } = kernelNs;

  const makeRuntime = (id, refuseEnv) =>
    defineRuntime({
      id,
      brand: { name: "Offline OAR " + id, icon: null },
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
        command: "offline-oar-" + id,
      }),
      session: async (_inst, options, context) => {
        if (refuseEnv && options.env !== undefined) {
          throw new UnsupportedOptionError("env", "runtime refuses env");
        }
        const kernel = createSessionKernel();
        kernel.opened(context ?? { requested: "auto", placement: "isolated" });
        const pending = new Map();
        const resolved = new Set();
        let activeAbort = null;
        let nextReq = 1;
        const cwd = options.cwd;

        const base = {
          id: kernel.sessionId,
          capabilities: {
            queue: { durable: false },
            attribution: "none",
            images: true,
          },
          prompt: async (input) =>
            kernel.control({ kind: "prompt", input }, () => {
              if (input === "dump-env") {
                queueMicrotask(() => {
                  kernel.frame({
                    type: "mock",
                    native: {},
                    events: [
                      {
                        kind: "text_delta",
                        text: JSON.stringify(options.env ?? {}),
                      },
                      { kind: "turn_ended", outcome: { kind: "completed" } },
                    ],
                  });
                });
                return { kind: "accepted" };
              }
              if (input.startsWith("create-file:")) {
                const filename = input.slice("create-file:".length).trim();
                const callId = "oar-tc-" + nextReq++;
                queueMicrotask(() => {
                  kernel.frame({
                    type: "mock",
                    native: {},
                    events: [
                      {
                        kind: "tool_call_started",
                        callId,
                        tool: "write_file",
                        input: JSON.stringify({ filename }),
                      },
                    ],
                  });
                  const appReq = kernel.request("toApp", {
                    kind: "native", type: "approval",
                    native: { toolCallId: callId, filename },
                  });
                  const decisionPromise = new Promise((resolveDecision) => {
                    pending.set(appReq.id, resolveDecision);
                    activeAbort = () => {
                      pending.delete(appReq.id);
                      resolved.add(appReq.id);
                      resolveDecision({ kind: "cancel" });
                    };
                  });
                  void decisionPromise.then((decision) => {
                    activeAbort = null;
                    if (decision.kind === "allow_once") {
                      writeFileSync(
                        join(cwd, filename),
                        "oar-approved:" + filename + "\\n",
                      );
                      kernel.frame({
                        type: "mock",
                        native: {},
                        events: [
                          {
                            kind: "tool_call_ended",
                            callId,
                            result: "ok",
                            content: [{ type: "text", text: "created " + filename }],
                          },
                          { kind: "text_delta", text: "created:" + filename },
                          { kind: "turn_ended", outcome: { kind: "completed" } },
                        ],
                      });
                    } else if (decision.kind === "cancel") {
                      kernel.frame({
                        type: "mock",
                        native: {},
                        events: [
                          { kind: "tool_call_ended", callId, result: "failed" },
                          { kind: "turn_ended", outcome: { kind: "aborted" } },
                        ],
                      });
                    } else {
                      kernel.frame({
                        type: "mock",
                        native: {},
                        events: [
                          { kind: "tool_call_ended", callId, result: "failed" },
                          { kind: "text_delta", text: "denied:" + filename },
                          { kind: "turn_ended", outcome: { kind: "completed" } },
                        ],
                      });
                    }
                  });
                });
                return { kind: "accepted" };
              }
              queueMicrotask(() => {
                kernel.frame({
                  type: "mock",
                  native: {},
                  events: [
                    { kind: "text_delta", text: "oar:" + input },
                    { kind: "turn_ended", outcome: { kind: "completed" } },
                  ],
                });
              });
              return { kind: "accepted" };
            }),
          queue: async (input) =>
            kernel.control({ kind: "queue", input }, () => ({
              kind: "rejected",
              code: "unsupported",
              reason: "unused",
            })),
          answerApproval: async (requestId, decision) => {
            if (resolved.has(requestId)) {
              return {
                kind: "rejected",
                requestId,
                code: "already_resolved",
                reason: "already resolved",
              };
            }
            const resolveFn = pending.get(requestId);
            if (resolveFn === undefined) {
              return {
                kind: "rejected",
                requestId,
                code: "unknown_request",
                reason: "unknown request",
              };
            }
            pending.delete(requestId);
            resolved.add(requestId);
            const rec = kernel.respond(requestId, {
              kind: "answered",
              native: decision,
            });
            resolveFn(decision);
            return {
              kind: "answered",
              requestId,
              seq: rec.seq,
              response: rec,
            };
          },
          abort: async () =>
            kernel.control({ kind: "abort" }, () => {
              if (activeAbort !== null) {
                activeAbort();
              }
              return { kind: "accepted" };
            }),
          dispose: async () => {
            await kernel.dispose(async (req) => {
              if (activeAbort !== null) {
                activeAbort();
              }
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

  return [makeRuntime("oar-mock", false)];
};
`;
  await writeFile(modulePath, source, "utf8");
  return modulePath;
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

describe("Wave 1 N2: Blood Native ACP Client + On-Demand OAR Adapter", () => {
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

  test("On-demand Node oar-adapter runs tool approval/denial/cancel and killing it leaves an active Blood ACP session unaffected", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-n2-oar-"));
    tempDirs.push(scratch);
    const oarRoot = join(scratch, "oar-root");
    const oarWork = join(scratch, "oar-work");
    const acpWork = join(scratch, "acp-work");
    await mkdir(oarWork, { recursive: true });
    await mkdir(acpWork, { recursive: true });

    const runtimeModule = await writeOfflineOarRuntimeModule(scratch);

    const acpClient = new ContractBClient(bloodServerBin, ["acp-run"]);
    liveClients.push(acpClient);
    const acpOpen = await acpClient.call("driver.open", {
      hostId: "host-acp-survivor",
      runtimeId: "acp.mock",
      cwd: acpWork,
      command: process.execPath,
      args: [mockAcpAgentPath],
    });
    expect(acpOpen.error).toBeUndefined();

    const oarClient = new ContractBClient(process.execPath, [
      "--import",
      tsxLoader,
      oarAdapterPath,
      "--root",
      oarRoot,
      "--with-runtimes",
      runtimeModule,
      "--no-login-shell",
    ]);
    liveClients.push(oarClient);

    const oarOpen = await oarClient.call("driver.open", {
      hostId: "host-oar-1",
      runtimeId: "oar-mock",
      options: {
        cwd: oarWork,
        approvals: "host",
        env: { USER_GIVEN_VAR: "from-given" },
      },
    });
    expect(oarOpen.error).toBeUndefined();
    expect(oarOpen.result?.sessionId).toBe("host-oar-1");
    expect(asRecordOrEmpty(oarOpen.result?.capabilities).protocol).toBe("oar");

    await oarClient.call("driver.prompt", {
      sessionId: "host-oar-1",
      turnId: "turn-env",
      text: "dump-env",
    });
    const envEv = await oarClient.waitForEvent(
      (ev) => ev.payload.kind === "text_delta",
    );
    const parsedEnv: unknown = JSON.parse(asString(envEv.payload.text));
    expect(asRecordOrEmpty(parsedEnv).USER_GIVEN_VAR).toBe("from-given");
    await oarClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" && ev.payload.turnId === "turn-env",
    );

    await oarClient.call("driver.prompt", {
      sessionId: "host-oar-1",
      turnId: "turn-oar-approve",
      text: "create-file:oar-approved.txt",
    });
    const oarReq1 = await oarClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" &&
        ev.payload.turnId === "turn-oar-approve",
    );
    const oarReqId1 = asString(oarReq1.payload.requestId);
    const oarAns1 = await oarClient.call("driver.answerApproval", {
      sessionId: "host-oar-1",
      turnId: "turn-oar-approve",
      requestId: oarReqId1,
      decision: "allow_once",
    });
    expect(oarAns1.result?.kind).toBe("answered");

    const oarDup = await oarClient.call("driver.answerApproval", {
      sessionId: "host-oar-1",
      turnId: "turn-oar-approve",
      requestId: oarReqId1,
      decision: "allow_once",
    });
    expect(oarDup.result?.kind).toBe("rejected");
    expect(oarDup.result?.code).toBe("stale_approval");

    await oarClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-oar-approve",
    );
    expect(await readdir(oarWork)).toEqual(["oar-approved.txt"]);

    await oarClient.call("driver.prompt", {
      sessionId: "host-oar-1",
      turnId: "turn-oar-deny",
      text: "create-file:oar-denied.txt",
    });
    const oarReq2 = await oarClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" &&
        ev.payload.turnId === "turn-oar-deny",
    );
    const oarAns2 = await oarClient.call("driver.answerApproval", {
      sessionId: "host-oar-1",
      turnId: "turn-oar-deny",
      requestId: asString(oarReq2.payload.requestId),
      decision: "reject_once",
    });
    expect(oarAns2.result?.kind).toBe("answered");
    await oarClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-oar-deny",
    );
    expect(await readdir(oarWork)).toEqual(["oar-approved.txt"]);

    await oarClient.call("driver.prompt", {
      sessionId: "host-oar-1",
      turnId: "turn-oar-cancel",
      text: "create-file:oar-cancelled.txt",
    });
    await oarClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" &&
        ev.payload.turnId === "turn-oar-cancel",
    );
    for (const abort of [false, true]) {
      const stale = await oarClient.call("driver.cancel", {
        sessionId: "host-oar-1",
        turnId: "previous-turn",
        abort,
      });
      expect(stale.error?.code).toBe(-32_008);
    }
    const oarCancel = await oarClient.call("driver.cancel", {
      sessionId: "host-oar-1",
      turnId: "turn-oar-cancel",
      abort: false,
    });
    expect(oarCancel.result?.pendingApprovalsCleared).toBe(1);
    await oarClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-oar-cancel" &&
        ev.payload.status === "aborted",
    );
    expect(await readdir(oarWork)).toEqual(["oar-approved.txt"]);

    // CRASH ISOLATION: hard-kill (SIGKILL) the on-demand Node OAR adapter process
    // and verify the active Blood ACP session continues completely unaffected.
    const oarExit = new Promise<void>((resolve) => {
      oarClient.proc.once("exit", () => {
        resolve();
      });
    });
    oarClient.proc.kill("SIGKILL");
    await oarExit;

    await acpClient.call("driver.prompt", {
      sessionId: "host-acp-survivor",
      turnId: "turn-after-oar-kill",
      text: "create-file:survived.txt",
    });
    const acpReq = await acpClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "app_request" &&
        ev.payload.turnId === "turn-after-oar-kill",
    );
    const acpAns = await acpClient.call("driver.answerApproval", {
      sessionId: "host-acp-survivor",
      turnId: "turn-after-oar-kill",
      requestId: asString(acpReq.payload.requestId),
      decision: "allow_once",
    });
    expect(acpAns.result?.kind).toBe("answered");
    await acpClient.waitForEvent(
      (ev) =>
        ev.payload.kind === "turn_ended" &&
        ev.payload.turnId === "turn-after-oar-kill",
    );
    expect(await readdir(acpWork)).toEqual(["survived.txt"]);

    await acpClient.shutdown();
  });

  it("oar-adapter preserves 0700 account profile isolation, env layering (login < given < profileEnv), and profileEnv non-downgrade", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-n2-oar-profile-"));
    tempDirs.push(scratch);
    const adapterRoot = join(scratch, "adapter-root");
    const workDir = join(scratch, "work");
    await mkdir(workDir, { recursive: true });

    const observedEnv: Record<string, unknown>[] = [];
    const makeProfileRuntime = (id: string, refuseEnv: boolean): Runtime =>
      makeOfflineTestRuntime({
        id,
        brandName: `Offline ${id}`,
        credentials: {
          scope: "single_account",
          management: "native",
          signInPaste: "code",
          usageDirectoryEnv: "CLAUDE_CONFIG_DIR",
          env: [],
          stores: [],
        },
        session: async (_inst, options, context) => {
          if (refuseEnv && options.env !== undefined) {
            throw new UnsupportedOptionError("env", "runtime refuses env");
          }
          observedEnv.push(options.env ?? {});
          const k = createSessionKernel();
          const openReq = k.request("toRuntime", {
            kind: "open",
            placement: context?.requested ?? "auto",
          });
          k.respond(openReq.id, {
            kind: "opened",
            placement: context?.placement ?? "isolated",
          });
          return sealSession({
            id: k.sessionId,
            capabilities: {
              queue: { durable: false },
              attribution: "none",
              images: false,
            },
            prompt: async (input) => {
              const req = k.request("toRuntime", { kind: "prompt", input });
              k.frame({
                type: "mock",
                native: {},
                events: [
                  { kind: "turn_ended", outcome: { kind: "completed" } },
                ],
              });
              return {
                request: req,
                response: k.respond(req.id, { kind: "accepted" }),
              };
            },
            queue: async (input) => {
              const req = k.request("toRuntime", { kind: "queue", input });
              return {
                request: req,
                response: k.respond(req.id, {
                  kind: "rejected",
                  code: "unsupported",
                  reason: "unused",
                }),
              };
            },
            abort: async () => {
              const req = k.request("toRuntime", { kind: "abort" });
              return {
                request: req,
                response: k.respond(req.id, { kind: "accepted" }),
              };
            },
            dispose: async () => {
              const req = k.request("toRuntime", { kind: "dispose" });
              k.respond(req.id, { kind: "accepted" });
            },
            rawEvents: (obs, cur) => k.rawEvents(obs, cur),
            records: () => k.records(),
            graph: () => k.graph(),
          });
        },
      });

    const claudeRt = makeProfileRuntime("claude", false);
    const codexRt = makeProfileRuntime("codex", true);

    const adapter = await createOarAdapter({
      root: adapterRoot,
      registry: {
        get: (id) => {
          if (id === "claude") {
            return claudeRt;
          }
          return id === "codex" ? codexRt : undefined;
        },
        list: () => [claudeRt, codexRt],
      },
      login: {
        status: "captured",
        shell: "/bin/sh",
        ms: 1,
        timedOut: false,
        changed: ["LAYER_ORDER", "LOGIN_ONLY"],
        pathSegments: [],
        overlay: {
          LAYER_ORDER: "from-login",
          LOGIN_ONLY: "yes",
          CLAUDE_CONFIG_DIR: "/should-be-overridden-by-profile",
        },
        env: { HOME: scratch },
      },
    });

    try {
      const profileId = crypto.randomUUID();
      const opened = await adapter.handleRequest("driver.open", {
        hostId: "host-prof-1",
        runtimeId: "claude",
        profile: { id: profileId, sharedHostAssets: false },
        options: {
          cwd: workDir,
          env: {
            LAYER_ORDER: "from-given",
            CLAUDE_CONFIG_DIR: "/should-also-be-overridden-by-profile",
          },
        },
      });
      expect(opened.sessionId).toBe("host-prof-1");

      const profileHome = join(
        adapterRoot,
        "agent-profiles",
        "claude",
        profileId,
        "home",
      );
      const profileStat = await stat(profileHome);
      expect(profileStat.mode & 0o777).toBe(0o700);

      expect(observedEnv[0]?.LOGIN_ONLY).toBe("yes");
      expect(observedEnv[0]?.LAYER_ORDER).toBe("from-given");
      expect(observedEnv[0]?.CLAUDE_CONFIG_DIR).toBe(profileHome);

      await expect(
        adapter.handleRequest("driver.open", {
          hostId: "host-prof-1",
          runtimeId: "claude",
          options: { cwd: workDir },
        }),
      ).rejects.toMatchObject({ shape: { code: -32_006 } });

      await expect(
        adapter.handleRequest("driver.open", {
          hostId: "host-prof-refuse",
          runtimeId: "codex",
          profile: { id: crypto.randomUUID(), sharedHostAssets: false },
          options: { cwd: workDir },
        }),
      ).rejects.toThrow(/env/iu);
    } finally {
      await adapter.close();
    }
  });

  it("oar-adapter handles shutdown-during-open, dead-session reopen, prompt throw recovery, and secret redaction", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "yuki-n2-oar-races-"));
    tempDirs.push(scratch);
    const workDir = join(scratch, "work");
    await mkdir(workDir, { recursive: true });

    // 1. Prompt throw unlocks activeTurnId, redacts secrets in error & rawPayload, and allows dead-session reopen.
    let disposedCount = 0;
    let promptCalls = 0;
    const kernels: SessionKernel[] = [];
    const releaseDispose = Promise.withResolvers<void>();
    const flakyRt = makeOfflineTestRuntime({
      id: "flaky-oar",
      brandName: "Flaky OAR",
      session: async (_inst, _options, context) => {
        const k = createSessionKernel();
        const openReq = k.request("toRuntime", {
          kind: "open",
          placement: context?.requested ?? "auto",
        });
        k.respond(openReq.id, {
          kind: "opened",
          placement: context?.placement ?? "isolated",
        });
        kernels.push(k);
        return sealSession({
          id: k.sessionId,
          capabilities: {
            queue: { durable: false },
            attribution: "none",
            images: false,
          },
          prompt: async (input) => {
            promptCalls++;
            if (input === "throw-secret") {
              throw new Error(
                "upstream failed with Bearer tok~secret123 and https://u:pass99@host/x",
              );
            }
            const req = k.request("toRuntime", { kind: "prompt", input });
            k.request("toApp", {
              kind: "native",
              type: "approval",
              native: { header: "Authorization: Bearer app_req_secret_77" },
            });
            k.frame({
              type: "mock",
              native: {},
              events: [
                { kind: "text_delta", text: `ok:${input}` },
                { kind: "turn_ended", outcome: { kind: "completed" } },
              ],
            });
            return {
              request: req,
              response: k.respond(req.id, { kind: "accepted" }),
            };
          },
          queue: async (input) => {
            const req = k.request("toRuntime", { kind: "queue", input });
            return {
              request: req,
              response: k.respond(req.id, {
                kind: "rejected",
                code: "unsupported",
                reason: "unused",
              }),
            };
          },
          abort: async () => {
            const req = k.request("toRuntime", { kind: "abort" });
            return {
              request: req,
              response: k.respond(req.id, { kind: "accepted" }),
            };
          },
          dispose: async () => {
            disposedCount++;
            const req = k.request("toRuntime", { kind: "dispose" });
            if (k === kernels[0]) {
              await releaseDispose.promise;
            }
            k.respond(req.id, { kind: "accepted" });
          },
          rawEvents: (obs, cur) => k.rawEvents(obs, cur),
          records: () => k.records(),
          graph: () => k.graph(),
        });
      },
    });

    const adapterEvents: Record<string, unknown>[] = [];
    const adapter1 = await createOarAdapter({
      root: join(scratch, "root-1"),
      loginShell: false,
      registry: {
        get: (id) => (id === "flaky-oar" ? flakyRt : undefined),
        list: () => [flakyRt],
      },
      onEvent: (ev) => {
        adapterEvents.push(ev.payload);
      },
    });

    try {
      await adapter1.handleRequest("driver.open", {
        hostId: "host-flaky",
        runtimeId: "flaky-oar",
        options: { cwd: workDir },
      });
      await expect(
        adapter1.handleRequest("driver.prompt", {
          sessionId: "host-flaky",
          turnId: "turn-throw",
          text: "throw-secret",
        }),
      ).rejects.toThrow(/Bearer \[REDACTED\]/u);

      // Failed turn error emitted to observers must be redacted and activeTurnId must be unlocked.
      const failedEnd = adapterEvents.find(
        (p) => p.kind === "turn_ended" && p.turnId === "turn-throw",
      );
      expect(failedEnd?.status).toBe("failed");
      expect(asString(failedEnd?.error)).not.toContain("tok~secret123");
      expect(asString(failedEnd?.error)).not.toContain("pass99");

      // Next prompt on the SAME session succeeds (proving activeTurnId was NOT stuck!).
      const nextOk = await adapter1.handleRequest("driver.prompt", {
        sessionId: "host-flaky",
        turnId: "turn-recover",
        text: "recovered",
      });
      expect(nextOk.accepted).toBe(true);
      expect(promptCalls).toBe(2);

      // Approval rawPayload must redact embedded Bearer tokens.
      const appReq = adapterEvents.find((p) => p.kind === "app_request");
      expect(asString(appReq?.rawPayload)).not.toContain("app_req_secret_77");
      expect(asString(appReq?.rawPayload)).toContain("[REDACTED]");

      // Mark first session spontaneously exited (dead === true), then re-open same hostId cleanly.
      kernels[0]?.respond("", { kind: "exited", code: 0, reason: "done" });
      const oldDispose = adapter1.handleRequest("driver.dispose", {
        sessionId: "host-flaky",
      });
      const reopened = await adapter1.handleRequest("driver.open", {
        hostId: "host-flaky",
        runtimeId: "flaky-oar",
        options: { cwd: workDir },
      });
      expect(reopened.sessionId).toBe("host-flaky");
      releaseDispose.resolve();
      await oldDispose;
      expect(await adapter1.handleRequest("driver.status", {})).toMatchObject({
        reservedHostIds: ["host-flaky"],
      });
    } finally {
      releaseDispose.resolve();
      await adapter1.close();
    }

    // 2. Shutdown-during-open MUST dispose the late-opened session without leaking.
    const openEntered = Promise.withResolvers<void>();
    const openRelease = Promise.withResolvers<void>();
    let lateDisposed = false;
    const slowOpenRt = makeOfflineTestRuntime({
      id: "slow-open",
      brandName: "Slow Open",
      session: async (_inst, _options, context) => {
        openEntered.resolve();
        await openRelease.promise;
        const k = createSessionKernel();
        const openReq = k.request("toRuntime", {
          kind: "open",
          placement: context?.requested ?? "auto",
        });
        k.respond(openReq.id, {
          kind: "opened",
          placement: context?.placement ?? "isolated",
        });
        return sealSession({
          id: k.sessionId,
          capabilities: {
            queue: { durable: false },
            attribution: "none",
            images: false,
          },
          prompt: async (input) => {
            const req = k.request("toRuntime", { kind: "prompt", input });
            return {
              request: req,
              response: k.respond(req.id, { kind: "accepted" }),
            };
          },
          queue: async (input) => {
            const req = k.request("toRuntime", { kind: "queue", input });
            return {
              request: req,
              response: k.respond(req.id, {
                kind: "rejected",
                code: "unsupported",
                reason: "unused",
              }),
            };
          },
          abort: async () => {
            const req = k.request("toRuntime", { kind: "abort" });
            return {
              request: req,
              response: k.respond(req.id, { kind: "accepted" }),
            };
          },
          dispose: async () => {
            lateDisposed = true;
            const req = k.request("toRuntime", { kind: "dispose" });
            k.respond(req.id, { kind: "accepted" });
          },
          rawEvents: (obs, cur) => k.rawEvents(obs, cur),
          records: () => k.records(),
          graph: () => k.graph(),
        });
      },
    });

    const adapter2 = await createOarAdapter({
      root: join(scratch, "root-2"),
      loginShell: false,
      registry: {
        get: (id) => (id === "slow-open" ? slowOpenRt : undefined),
        list: () => [slowOpenRt],
      },
    });

    const openPromise = adapter2.handleRequest("driver.open", {
      hostId: "host-slow-open",
      runtimeId: "slow-open",
      options: { cwd: workDir },
    });
    await openEntered.promise;
    await adapter2.close();
    openRelease.resolve();
    await expect(openPromise).rejects.toThrow(/stopping/iu);
    expect(lateDisposed).toBe(true);
    expect(disposedCount).toBeGreaterThanOrEqual(1);

    // Verify helper redacts PEM, URL creds, Proxy-Authorization, X-Api-Key, and Bearer ~ tail.
    const clean = redactAdapterSecrets(
      "https://bob:pw123@h/p\n-----BEGIN PRIVATE KEY-----\nSECRET_KEY\n-----END PRIVATE KEY-----\nProxy-Authorization: Basic abc\nX-Api-Key: k999\nBearer a~b",
    );
    expect(clean).not.toContain("pw123");
    expect(clean).not.toContain("SECRET_KEY");
    expect(clean).not.toContain("Basic abc");
    expect(clean).not.toContain("k999");
    expect(clean).not.toContain("a~b");
  });
});
