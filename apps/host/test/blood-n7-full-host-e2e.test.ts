/*
 * Wave 6 Track 4 (`w6-n7-host-full-surface`):
 * Full-Surface Standalone Blood Host (`yuki-server host`) E2E Suite
 * ZERO Node Host, ZERO legacy OAR!
 *
 * Boots ONE compiled `yuki-server host` process and drives EVERY embedded
 * Blood domain engine over real RFC 6455 WebSocket Wire:
 *   1. Auth gate (`/up` open, HTTP & WS fail-closed 401) + ADR-0012 `hello` +
 *      verification of EVERY op in honest `hello.ops` (zero unimplemented ops).
 *   2. Chat (`chat.send`, interactive `chat.approve`, mid-turn `chat.cancel`, 0 orphans).
 *   3. Tasks (`tasks.create`, `tasks.gate` cycle check + resolution, `tasks.cleanupLock`
 *      non-reentrant PM 131) + Swarms (`swarms.post`, `swarms.stopAll` PM 132 board-tail fence).
 *   4. Schedules (`schedules.create`, `schedules.list`, `schedules.trigger` via in-process
 *      Blood ACP without OAR, idempotency dedup, `schedules.pause`/`schedules.delete` revocation).
 *   5. Memory (`memory.sync`, `memory.search` with project scope isolation & secret redaction,
 *      `memory.status`) in single-writer `<data-dir>/memory.sqlite`.
 *   6. Machine Library (`library.mcp.upsert`/`list`, `library.skills.upsert`/`list`) with
 *      strict Machine A vs Machine B SQLite isolation.
 *   7. Live interactive PTY terminal (`terminal.open`, `stty raw -echo`, `terminal.resize`,
 *      `terminal.write`, streaming `terminal:data` / `terminal:exit`, `terminal.close`, 0 zombies).
 *   8. Isolated on-demand JS Plugin Host (`plugins.status` lazy before activate, `plugins.activate`
 *      spawning `blood-plugin-host.ts --worker`, `SIGKILL` worker mid-flight during a live Blood
 *      ACP chat turn proving isolated plugin fault + uninterrupted chat completion + lazy respawn,
 *      `plugins.disable` tearing down subscriptions & rejecting stale generation).
 *   9. Settings & Workspaces (`settings.set`/`get` + `workspaces.status` live pre-delete
 *      `keepIgnoredFiles` recheck).
 *  10. Graceful `SIGTERM` reaping ALL ACP/PTY/JS-plugin children (0 orphans!), restart recovery
 *      reading back all persisted state, and Node `db.ts` cross-read (`integrity_check = ok`,
 *      `foreign_key_check = []`, `applyMigrations = []`).
 *
 * Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
const mockAcpAgentPath = `${repoRoot}/apps/host/test/fixtures/mock-acp-agent.mjs`;
const pluginHostScriptPath = `${repoRoot}/apps/host/src/plugins/blood-plugin-host.ts`;
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

const EXPECTED_HONEST_OPS: readonly string[] = [
  "auth.status",
  "devices.list",
  "devices.register",
  "devices.revoke",
  "agents.create",
  "agents.list",
  "projects.create",
  "projects.list",
  "conversations.create",
  "conversations.list",
  "conversations.history",
  "chat.send",
  "chat.approve",
  "chat.cancel",
  "sessions.list",
  "sessions.history",
  "tasks.create",
  "tasks.list",
  "tasks.run",
  "tasks.complete",
  "tasks.gate",
  "tasks.cleanupLock",
  "swarms.post",
  "swarms.stopAll",
  "schedules.create",
  "schedules.list",
  "schedules.pause",
  "schedules.delete",
  "schedules.trigger",
  "memory.sync",
  "memory.search",
  "memory.status",
  "library.mcp.upsert",
  "library.mcp.list",
  "library.skills.upsert",
  "library.skills.list",
  "terminal.open",
  "terminal.write",
  "terminal.resize",
  "terminal.close",
  "plugins.activate",
  "plugins.invoke",
  "plugins.disable",
  "plugins.status",
  "settings.get",
  "settings.set",
  "workspaces.status",
  "artifacts.publish",
  "artifacts.list",
  "artifacts.read",
  "attachments.put",
  "attachments.get",
  "channels.create",
  "channels.list",
  "channels.send",
  "collab.mention",
  "pairing.createInvite",
  "pairing.redeem",
  "pairing.revoke",
  "pairing.status",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new TypeError(`expected JSON object, got ${typeof parsed}`);
  }
  return parsed;
}

function stringField(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== "string") {
    throw new TypeError(`expected string field '${key}', got ${typeof v}`);
  }
  return v;
}

function numberField(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== "number") {
    throw new TypeError(`expected numeric field '${key}', got ${typeof v}`);
  }
  return v;
}

function recordField(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const v = obj[key];
  if (!isRecord(v)) {
    throw new TypeError(`expected object field '${key}', got ${typeof v}`);
  }
  return v;
}

function arrayField(obj: Record<string, unknown>, key: string): unknown[] {
  const v = obj[key];
  if (!Array.isArray(v)) {
    throw new TypeError(`expected array field '${key}', got ${typeof v}`);
  }
  return v;
}

function rawDataToUtf8(data: unknown): string {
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
  if (typeof data === "string") {
    return data;
  }
  throw new TypeError(`unexpected WebSocket payload: ${typeof data}`);
}

function bloodEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (env.YUKI_SQLITE_LIB === undefined && existsSync(localSqlite350)) {
    env.YUKI_SQLITE_LIB = localSqlite350;
  }
  return env;
}

async function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isDeadOrZombie(pid: number): boolean {
  if (!isPidAlive(pid)) {
    return true;
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen === -1) {
        return false;
      }
      return stat.slice(closeParen + 2, closeParen + 3) === "Z";
    } catch {
      return !isPidAlive(pid);
    }
  }
  try {
    const out = execFileSync("ps", ["-o", "state=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
    return out === "" || out.startsWith("Z");
  } catch {
    return !isPidAlive(pid);
  }
}

class FullHostWireClient {
  readonly ws: WebSocket;
  readonly frames: Record<string, unknown>[] = [];
  readonly okOps = new Set<string>();
  readonly #waiters: {
    pred: (f: Record<string, unknown>) => boolean;
    resolve: (f: Record<string, unknown>) => void;
  }[] = [];
  #nextReq = 1;
  readonly closePromise: Promise<{ code: number; reason: string }>;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.closePromise = new Promise((resolve) => {
      ws.once("close", (code, reasonBuf) => {
        resolve({ code, reason: reasonBuf.toString("utf8") });
      });
    });
    ws.on("message", (data) => {
      const frame = parseJsonRecord(rawDataToUtf8(data));
      this.frames.push(frame);
      for (let i = this.#waiters.length - 1; i >= 0; i--) {
        const w = this.#waiters[i];
        if (w !== undefined && w.pred(frame)) {
          this.#waiters.splice(i, 1);
          w.resolve(frame);
        }
      }
    });
  }

  static async connect(
    url: string,
    token?: string,
  ): Promise<FullHostWireClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        url,
        token === undefined
          ? undefined
          : { headers: { authorization: `Bearer ${token}` } },
      );
      ws.once("open", () => {
        resolve(new FullHostWireClient(ws));
      });
      ws.once("error", (err) => {
        reject(err);
      });
    });
  }

  send(obj: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(obj));
  }

  async waitForFrame(
    pred: (f: Record<string, unknown>) => boolean,
    timeoutMs = 10_000,
    startIndex = 0,
  ): Promise<Record<string, unknown>> {
    for (let i = startIndex; i < this.frames.length; i++) {
      const f = this.frames[i];
      if (f !== undefined && pred(f)) {
        return f;
      }
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        pred,
        resolve: (f: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(f);
        },
      };
      const timer = setTimeout(() => {
        const idx = this.#waiters.indexOf(waiter);
        if (idx !== -1) {
          this.#waiters.splice(idx, 1);
        }
        const tail = JSON.stringify(this.frames.slice(-6));
        reject(
          new Error(
            `timed out waiting for wire frame (received ${String(this.frames.length)}: ${tail})`,
          ),
        );
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  async hello(): Promise<Record<string, unknown>> {
    this.send({ op: "hello", protocolVersion: PROTOCOL_VERSION });
    return this.waitForFrame((f) => f.type === "hello" || f.type === "error");
  }

  async call(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const requestId = `req-${String(this.#nextReq++)}`;
    this.send({
      op: "call",
      target,
      action,
      ...(args === undefined ? {} : { args }),
      requestId,
    });
    const reply = await this.waitForFrame(
      (f) => f.type === "reply" && f.requestId === requestId,
    );
    if (reply.ok === true) {
      this.okOps.add(`${target}.${action}`);
    }
    return reply;
  }

  async callOk(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const reply = await this.call(target, action, args);
    expect(reply).toMatchObject({ ok: true });
    return reply;
  }

  subscribe(target: string): void {
    this.send({ op: "subscribe", target });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, "done");
    }
    await this.closePromise;
  }
}

describe.skipIf(process.platform === "win32")(
  "N7 Full-Surface Standalone Blood Host E2E (zero Node Host, zero OAR)",
  () => {
    const dirs: string[] = [];
    const children: ChildProcess[] = [];

    afterEach(async () => {
      for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await new Promise<void>((resolve) => {
            child.once("exit", () => {
              resolve();
            });
          });
        }
      }
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    function makeTempDir(prefix: string): string {
      const dir = mkdtempSync(`${tempBaseDir}/${prefix}`);
      dirs.push(dir);
      return dir;
    }

    async function bootFullBloodHost(opts: {
      dataDir: string;
      readyFile: string;
      authToken: string;
    }): Promise<{
      child: ChildProcess;
      port: number;
      exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
      output: () => string;
    }> {
      const args: string[] = [
        "host",
        "--data-dir",
        opts.dataDir,
        "--migrations-dir",
        migrationsDir,
        "--port",
        "0",
        "--ready-file",
        opts.readyFile,
        "--auth-token",
        opts.authToken,
        "--acp-cmd",
        process.execPath,
        "--acp-arg",
        mockAcpAgentPath,
        "--acp-arg",
        "--load-session",
        "--plugin-cmd",
        process.execPath,
        "--plugin-arg",
        "--experimental-strip-types",
        "--plugin-arg",
        pluginHostScriptPath,
        "--plugin-arg",
        "--worker",
      ];

      const child = spawn(bloodServerBin, args, {
        cwd: repoRoot,
        env: bloodEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      let combined = "";
      child.stdout.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf8");
      });
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once("exit", (code, signal) => {
          resolve({ code, signal });
        });
      });

      await vi.waitFor(
        () => {
          if (child.exitCode !== null) {
            throw new Error(
              `yuki-server host exited early (${String(child.exitCode)}): ${combined}`,
            );
          }
          expect(existsSync(opts.readyFile)).toBe(true);
        },
        { timeout: 10_000, interval: 25 },
      );

      const ready = parseJsonRecord(readFileSync(opts.readyFile, "utf8"));
      return {
        child,
        port: numberField(ready, "port"),
        exited,
        output: () => combined,
      };
    }

    const test = it.skipIf(!requireBloodBin && !existsSync(bloodServerBin));

    test("Full single-binary Blood Host converges Chat, Tasks/Swarms, Schedules, Memory, Library, PTY, Isolated JS Plugins (SIGKILL mid-chat!), Settings/Workspaces, SIGTERM reap & restart recovery", async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dataDir = makeTempDir("yuki-n7-full-data-");
      const workDir = makeTempDir("yuki-n7-full-work-");
      const gitRepoDir = makeTempDir("yuki-n7-full-git-");
      const secretToken = "yuki-full-surface-secret-token-2026";

      // Prepare a real temporary git repo with an ignored file for live `keepIgnoredFiles` recheck.
      execFileSync("git", ["init", "-q"], { cwd: gitRepoDir });
      execFileSync("git", ["config", "user.email", "test@yuki.local"], {
        cwd: gitRepoDir,
      });
      execFileSync("git", ["config", "user.name", "Yuki Test"], {
        cwd: gitRepoDir,
      });
      writeFileSync(`${gitRepoDir}/.gitignore`, "secret.local\n");
      writeFileSync(`${gitRepoDir}/README.md`, "clean\n");
      execFileSync("git", ["add", ".gitignore", "README.md"], {
        cwd: gitRepoDir,
      });
      execFileSync("git", ["commit", "-q", "-m", "init"], {
        cwd: gitRepoDir,
      });
      writeFileSync(`${gitRepoDir}/secret.local`, "do-not-lose\n");

      // ------------------------------------------------------------------
      // 1. Boot ONE compiled `yuki-server host` (ZERO Node Host, ZERO OAR!)
      // ------------------------------------------------------------------
      const host1 = await bootFullBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready-1.json`,
        authToken: secretToken,
      });
      const httpBase = `http://127.0.0.1:${String(host1.port)}`;
      const wsUrl = `ws://127.0.0.1:${String(host1.port)}/ws`;

      // Auth gate: `/up` open, `/api/v1/ops` & `/ws` fail-closed 401 without valid token.
      const upRes = await fetch(`${httpBase}/up`);
      expect(upRes.status).toBe(200);
      const opsNoAuth = await fetch(`${httpBase}/api/v1/ops`);
      expect(opsNoAuth.status).toBe(401);
      await expect(FullHostWireClient.connect(wsUrl)).rejects.toThrow(/401/u);

      // Connect over RFC 6455 WebSocket Wire -> verify EVERY op in honest `hello.ops`.
      const client = await FullHostWireClient.connect(wsUrl, secretToken);
      const hello = await client.hello();
      expect(hello).toMatchObject({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        heartbeat: true,
      });
      const advertisedOps = arrayField(hello, "ops").map((entry) => {
        if (!isRecord(entry)) {
          throw new TypeError("op descriptor must be object");
        }
        return stringField(entry, "name");
      });
      expect(advertisedOps.length).toBeGreaterThanOrEqual(
        EXPECTED_HONEST_OPS.length,
      );
      for (const opName of EXPECTED_HONEST_OPS) {
        expect(advertisedOps).toContain(opName);
      }
      // Unimplemented Node-only ops MUST NEVER be advertised.
      expect(advertisedOps).not.toContain("upgrade.apply");
      expect(advertisedOps).not.toContain("ssh.connect");

      // ------------------------------------------------------------------
      // 2. Auth, Devices, Agents, Projects, Conversations, Sessions, Chat + Tool Approval + Mid-Turn Cancel
      // ------------------------------------------------------------------
      await client.callOk("auth", "status", {});
      await client.callOk("devices", "register", {
        id: "dev-manual-1",
        name: "Manual Device",
        pubKey: "ed25519:manual-1",
      });
      const devList1 = await client.callOk("devices", "list", {});
      expect(
        arrayField(recordField(devList1, "result"), "devices").length,
      ).toBeGreaterThanOrEqual(1);
      await client.callOk("devices", "revoke", { id: "dev-manual-1" });
      await client.callOk("agents", "create", {
        id: "agent-e2e-1",
        name: "E2E Agent",
        runtime: "acp",
      });
      const agentList1 = await client.callOk("agents", "list", {});
      expect(
        arrayField(recordField(agentList1, "result"), "agents").length,
      ).toBeGreaterThanOrEqual(1);

      await client.callOk("projects", "create", {
        id: "proj-a",
        name: "Project Alpha",
      });
      await client.callOk("projects", "create", {
        id: "proj-b",
        name: "Project Beta",
      });
      const projList1 = await client.callOk("projects", "list", {});
      expect(
        arrayField(recordField(projList1, "result"), "projects"),
      ).toHaveLength(2);
      await client.callOk("conversations", "create", {
        id: "conv-a",
        projectId: "proj-a",
        name: "Alpha Chat",
      });
      await client.callOk("conversations", "create", {
        id: "conv-b",
        projectId: "proj-b",
        name: "Beta Chat",
      });
      const convList1 = await client.callOk("conversations", "list", {
        projectId: "proj-a",
      });
      expect(
        arrayField(recordField(convList1, "result"), "conversations"),
      ).toHaveLength(1);

      client.subscribe("conversations.conv-a");
      client.subscribe("conversations.conv-b");
      client.subscribe("schedules");
      client.subscribe("terminals");

      // Approved tool call on Project A
      const mark1 = client.frames.length;
      const send1 = await client.call("chat", "send", {
        conversationId: "conv-a",
        text: "usage-tool:full-approved.txt:110:40",
        cwd: workDir,
      });
      expect(send1.ok).toBe(true);
      const sessA = stringField(recordField(send1, "result"), "sessionId");
      const turn1Id = stringField(recordField(send1, "result"), "turnId");

      const permEv = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-a" &&
          f.name === "permission:request",
        8000,
        mark1,
      );
      const reqId = stringField(recordField(permEv, "data"), "requestId");
      await client.callOk("chat", "approve", {
        sessionId: sessA,
        turnId: turn1Id,
        requestId: reqId,
        decision: "allow_once",
      });
      const turn1Done = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-a" &&
          f.name === "chat:turn_ended",
        8000,
        mark1,
      );
      expect(recordField(turn1Done, "data")).toMatchObject({
        status: "completed",
        committed: true,
      });
      expect(existsSync(`${workDir}/full-approved.txt`)).toBe(true);
      await client.callOk("conversations", "history", {
        conversationId: "conv-a",
      });
      const sessList1 = await client.callOk("sessions", "list", {});
      expect(
        arrayField(recordField(sessList1, "result"), "sessions").length,
      ).toBeGreaterThanOrEqual(1);
      await client.callOk("sessions", "history", { sessionId: sessA });

      // Chat turns with distinctive searchable markers & secret for Memory sync/redaction test
      const secretValue = "sk-proj-abc1234567890SECRETTOKEN9876543210";
      const memMarkA = client.frames.length;
      await client.callOk("chat", "send", {
        conversationId: "conv-a",
        text: `delayed-turn:15:30:10:zephyr-alpha-9142 token=${secretValue}`,
        cwd: workDir,
      });
      await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-a" &&
          f.name === "chat:turn_ended",
        8000,
        memMarkA,
      );

      const memMarkB = client.frames.length;
      await client.callOk("chat", "send", {
        conversationId: "conv-b",
        text: "delayed-turn:15:30:10:zephyr-beta-7731 confidential-beta",
        cwd: workDir,
      });
      await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-b" &&
          f.name === "chat:turn_ended",
        8000,
        memMarkB,
      );

      // Mid-turn cancel -> 0 orphan ACP children
      const gcPidFile = `${workDir}/cancel-gc.pid`;
      const cancelMark = client.frames.length;
      const sendCancel = await client.call("chat", "send", {
        conversationId: "conv-b",
        text: `slow-subchild:${gcPidFile}`,
        cwd: workDir,
      });
      expect(sendCancel.ok).toBe(true);
      const sessB = stringField(recordField(sendCancel, "result"), "sessionId");
      const acpChildPid = numberField(
        recordField(sendCancel, "result"),
        "childPid",
      );
      await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-b" &&
          f.name === "permission:request",
        8000,
        cancelMark,
      );
      await vi.waitFor(
        () => {
          expect(existsSync(gcPidFile)).toBe(true);
        },
        { timeout: 5000, interval: 25 },
      );
      const gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
      const cancelRes = await client.call("chat", "cancel", {
        sessionId: sessB,
      });
      expect(cancelRes.ok).toBe(true);
      await vi.waitFor(
        () => {
          expect(isPidAlive(acpChildPid)).toBe(false);
          expect(isPidAlive(gcPid)).toBe(false);
        },
        { timeout: 5000, interval: 25 },
      );

      // ------------------------------------------------------------------
      // 3. Tasks (`tasks.gate`, `tasks.cleanupLock`) & Swarms (`swarms.post`, `swarms.stopAll`)
      // ------------------------------------------------------------------
      await client.callOk("tasks", "create", {
        id: "task-base",
        projectId: "proj-a",
        title: "Base Task",
      });
      await client.callOk("tasks", "create", {
        id: "task-dep",
        projectId: "proj-a",
        title: "Dependent Task",
      });
      const taskList1 = await client.callOk("tasks", "list", {});
      expect(
        arrayField(recordField(taskList1, "result"), "tasks"),
      ).toHaveLength(2);

      const gateWaiting = await client.call("tasks", "gate", {
        taskId: "task-dep",
        addDependsOnId: "task-base",
        requireDone: true,
      });
      expect(gateWaiting).toMatchObject({
        ok: true,
        result: { gate: "waiting", waitingOn: ["task-base"] },
      });
      expect(
        await client.call("tasks", "run", { taskId: "task-dep" }),
      ).toMatchObject({
        ok: false,
        problem: { code: "dependency_waiting" },
      });
      const depLock = await client.callOk("tasks", "cleanupLock", {
        taskId: "task-dep",
        mode: "acquire",
      });
      expect(
        await client.call("tasks", "run", { taskId: "task-dep" }),
      ).toMatchObject({
        ok: false,
        problem: { code: "cleanup_locked" },
      });
      await client.callOk("tasks", "cleanupLock", {
        taskId: "task-dep",
        mode: "release",
        token: numberField(recordField(depLock, "result"), "token"),
      });
      // Cycle must be rejected!
      const gateCycle = await client.call("tasks", "gate", {
        taskId: "task-base",
        addDependsOnId: "task-dep",
      });
      expect(gateCycle).toMatchObject({
        ok: false,
        problem: { code: "invalid_dependency" },
      });
      await client.callOk("tasks", "complete", {
        taskId: "task-base",
        status: "done",
      });
      const gateResolved = await client.call("tasks", "gate", {
        taskId: "task-dep",
      });
      expect(gateResolved).toMatchObject({
        ok: true,
        result: { gate: "resolved", waitingOn: [] },
      });
      // Run task-dep now that its dependency gate is resolved and wait for completion!
      client.subscribe("tasks");
      const taskRunMark = client.frames.length;
      await client.callOk("tasks", "run", {
        taskId: "task-dep",
        prompt: "delayed-turn:15:10:5:task-dep-ran-ok",
        cwd: workDir,
      });
      await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "tasks" &&
          f.name === "task:completed" &&
          isRecord(f.data) &&
          f.data.taskId === "task-dep",
        8000,
        taskRunMark,
      );

      // Non-reentrant cleanup lock (PM 131)
      const lockAcq = await client.call("tasks", "cleanupLock", {
        taskId: "task-base",
        mode: "acquire",
      });
      expect(lockAcq.ok).toBe(true);
      const lockToken = numberField(recordField(lockAcq, "result"), "token");
      expect(
        await client.call("tasks", "run", { taskId: "task-base" }),
      ).toMatchObject({
        ok: false,
        problem: { code: "cleanup_locked" },
      });
      const lockDup = await client.call("tasks", "cleanupLock", {
        taskId: "task-base",
        mode: "acquire",
      });
      expect(lockDup).toMatchObject({
        ok: false,
        problem: { code: "cleanup_locked" },
      });
      const lockWrongRel = await client.call("tasks", "cleanupLock", {
        taskId: "task-base",
        mode: "release",
        token: lockToken + 999,
      });
      expect(lockWrongRel).toMatchObject({
        ok: false,
        problem: { code: "invalid_lock_token" },
      });
      await client.callOk("tasks", "cleanupLock", {
        taskId: "task-base",
        mode: "release",
        token: lockToken,
      });

      // Swarm board-tail fence (PM 132)
      const swPost1 = await client.call("swarms", "post", {
        swarmId: "swarm-1",
        taskId: "task-dep",
        agent: "coordinator",
        to: ["worker-1"],
        text: "pre-stop instruction",
      });
      expect(swPost1).toMatchObject({
        ok: true,
        result: {
          seq: 1,
          paused: false,
          pending: { "worker-1": [1] },
        },
      });
      const swStop = await client.call("swarms", "stopAll", {
        swarmId: "swarm-1",
      });
      expect(swStop).toMatchObject({
        ok: true,
        result: { paused: true, boardTail: 1, stopEpoch: 1 },
      });
      // Post-stop human ("you") post unpauses and delivers ONLY seq 2 (seq 1 suppressed forever!)
      const swPost2 = await client.call("swarms", "post", {
        swarmId: "swarm-1",
        agent: "you",
        to: ["worker-1"],
        text: "resume with new scope",
      });
      expect(swPost2).toMatchObject({
        ok: true,
        result: {
          seq: 2,
          paused: false,
          pending: { "worker-1": [2] },
        },
      });

      // ------------------------------------------------------------------
      // 4. Schedules (in-process Blood ACP, zero OAR, idempotency, pause/delete revocation)
      // ------------------------------------------------------------------
      const schCreate = await client.call("schedules", "create", {
        id: "sched-nightly",
        name: "Nightly Blood Check",
        prompt: "delayed-turn:25:60:15:schedule-blood-acp-ok",
        cron: "0 * * * *",
        projectId: "proj-a",
      });
      expect(schCreate).toMatchObject({
        ok: true,
        result: { id: "sched-nightly", status: "active" },
      });

      const schMark = client.frames.length;
      const schTrig1 = await client.call("schedules", "trigger", {
        scheduleId: "sched-nightly",
        idempotencyKey: "slot-001",
        cwd: workDir,
      });
      expect(schTrig1).toMatchObject({
        ok: true,
        result: {
          scheduleId: "sched-nightly",
          scheduleRunId: "srun-key-13-sched-nightly-slot-001",
          deduplicated: false,
        },
      });
      const schDoneEv = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "schedules" &&
          f.name === "schedule:run_completed",
        8000,
        schMark,
      );
      expect(recordField(schDoneEv, "data")).toMatchObject({
        scheduleId: "sched-nightly",
        scheduleRunId: "srun-key-13-sched-nightly-slot-001",
        status: "completed",
      });
      expect(stringField(recordField(schDoneEv, "data"), "text")).toContain(
        "schedule-blood-acp-ok",
      );

      // Idempotent replay with same `idempotencyKey` MUST NOT spawn a second ACP run!
      const schTrigDup = await client.call("schedules", "trigger", {
        scheduleId: "sched-nightly",
        idempotencyKey: "slot-001",
        cwd: workDir,
      });
      expect(schTrigDup).toMatchObject({
        ok: true,
        result: {
          deduplicated: true,
          scheduleRunId: "srun-key-13-sched-nightly-slot-001",
          status: "completed",
        },
      });

      // Pause revocation + Delete revocation
      await client.callOk("schedules", "pause", {
        scheduleId: "sched-nightly",
      });
      expect(
        await client.call("schedules", "trigger", {
          scheduleId: "sched-nightly",
          idempotencyKey: "slot-002",
        }),
      ).toMatchObject({
        ok: false,
        problem: { code: "schedule_paused" },
      });
      // Create a second active schedule that stays persisted across restart, delete the first.
      await client.callOk("schedules", "create", {
        id: "sched-persisted",
        name: "Persisted Schedule",
        prompt: "ping",
        cron: "*/15 * * * *",
        projectId: "proj-a",
      });
      await client.callOk("schedules", "delete", {
        scheduleId: "sched-nightly",
      });
      expect(
        await client.call("schedules", "trigger", {
          scheduleId: "sched-nightly",
        }),
      ).toMatchObject({
        ok: false,
        problem: { code: "not_found" },
      });

      // ------------------------------------------------------------------
      // 5. Memory (`memory.sync`, `memory.search` scope isolation + redaction, `memory.status`)
      // ------------------------------------------------------------------
      const memSync = await client.call("memory", "sync");
      expect(memSync.ok).toBe(true);
      expect(
        numberField(recordField(memSync, "result"), "syncedEvents"),
      ).toBeGreaterThanOrEqual(4);

      expect(
        await client.call("memory", "search", {
          query: "zephyr-alpha-9142",
          authorizedScopes: ["project:proj-a", 1],
        }),
      ).toMatchObject({
        ok: false,
        problem: { code: "invalid_args" },
        error: "authorizedScopes[1] must be a string",
      });
      const memSearchA = await client.call("memory", "search", {
        query: "zephyr-alpha-9142",
        authorizedScopes: ["project:proj-a"],
      });
      expect(memSearchA.ok).toBe(true);
      const searchARes = recordField(memSearchA, "result");
      expect(arrayField(searchARes, "clues").length).toBeGreaterThanOrEqual(1);
      const searchAText = stringField(searchARes, "text");
      expect(searchAText).toContain("zephyr-alpha-9142");
      // Raw secret MUST be redacted before storage!
      expect(searchAText).not.toContain(secretValue);

      // Strict project scope isolation: Project A cannot see Project B's memory!
      const memSearchCross = await client.call("memory", "search", {
        query: "zephyr-beta-7731",
        authorizedScopes: ["project:proj-a"],
      });
      expect(memSearchCross.ok).toBe(true);
      expect(
        arrayField(recordField(memSearchCross, "result"), "clues"),
      ).toHaveLength(0);

      const memStatus = await client.call("memory", "status");
      expect(memStatus.ok).toBe(true);
      expect(
        numberField(recordField(memStatus, "result"), "redactedEvents"),
      ).toBeGreaterThanOrEqual(1);

      // ------------------------------------------------------------------
      // 6. Machine Library (Machine A vs Machine B strict SQLite isolation)
      // ------------------------------------------------------------------
      expect(
        await client.call("library.mcp", "upsert", {
          machineId: "machine-a",
          serverId: "bad",
          name: "bad",
          command: "npx",
          disabledTools: "write",
        }),
      ).toMatchObject({ ok: false, problem: { code: "invalid_args" } });
      await client.callOk("library.mcp", "upsert", {
        machineId: "machine-a",
        serverId: "mcp-a1",
        name: "postgres-alpha",
        command: "npx",
        args: ["-y", "mcp-pg"],
      });
      await client.callOk("library.mcp", "upsert", {
        machineId: "machine-b",
        serverId: "mcp-b1",
        name: "redis-beta",
        command: "npx",
        args: ["-y", "mcp-redis"],
      });
      await client.callOk("library.skills", "upsert", {
        machineId: "machine-a",
        skillId: "skill-alpha",
        folderName: "skill-alpha",
        description: "Alpha machine skill",
      });
      await client.callOk("library.skills", "upsert", {
        machineId: "machine-b",
        skillId: "skill-beta",
        folderName: "skill-beta",
        description: "Beta machine skill",
      });

      const mcpA = await client.call("library.mcp", "list", {
        machineId: "machine-a",
      });
      expect(mcpA).toMatchObject({
        ok: true,
        result: {
          machineId: "machine-a",
          tablesSeparated: true,
          servers: [{ serverId: "mcp-a1", name: "postgres-alpha" }],
        },
      });
      const mcpB = await client.call("library.mcp", "list", {
        machineId: "machine-b",
      });
      expect(mcpB).toMatchObject({
        ok: true,
        result: {
          machineId: "machine-b",
          tablesSeparated: true,
          servers: [{ serverId: "mcp-b1", name: "redis-beta" }],
        },
      });
      const skillsA = await client.call("library.skills", "list", {
        machineId: "machine-a",
      });
      expect(skillsA).toMatchObject({
        ok: true,
        result: {
          machineId: "machine-a",
          count: 1,
          tablesSeparated: true,
          skills: [{ skillId: "skill-alpha" }],
        },
      });
      const skillsB = await client.call("library.skills", "list", {
        machineId: "machine-b",
      });
      expect(skillsB).toMatchObject({
        ok: true,
        result: {
          machineId: "machine-b",
          count: 1,
          tablesSeparated: true,
          skills: [{ skillId: "skill-beta" }],
        },
      });

      // ------------------------------------------------------------------
      // 7. Live Interactive PTY Terminal (`stty raw -echo`, resize, Wire data/exit, 0 zombies)
      // ------------------------------------------------------------------
      const ptyMark = client.frames.length;
      const ptyOpen = await client.call("terminal", "open", {
        terminalId: "pty-main",
        command: "/bin/sh",
        cwd: workDir,
        cols: 80,
        rows: 24,
      });
      expect(ptyOpen.ok).toBe(true);
      const ptyPid = numberField(recordField(ptyOpen, "result"), "pid");
      expect(isPidAlive(ptyPid)).toBe(true);

      await client.callOk("terminal", "write", {
        terminalId: "pty-main",
        data: "stty raw -echo\n",
      });
      await client.callOk("terminal", "resize", {
        terminalId: "pty-main",
        cols: 112,
        rows: 34,
      });
      await client.callOk("terminal", "write", {
        terminalId: "pty-main",
        data: "printf 'SZ=%s;PTY_OK_77\\n' \"$(stty size)\"\n",
      });

      let ptyAccum = "";
      await vi.waitFor(
        () => {
          ptyAccum = client.frames
            .slice(ptyMark)
            .filter(
              (f) =>
                f.type === "event" &&
                f.target === "terminals" &&
                f.name === "terminal:data",
            )
            .map((f) => stringField(recordField(f, "data"), "data"))
            .join("");
          expect(ptyAccum).toContain("SZ=34 112;PTY_OK_77");
        },
        { timeout: 8000, interval: 25 },
      );

      const ptyClose = await client.call("terminal", "close", {
        terminalId: "pty-main",
      });
      expect(ptyClose).toMatchObject({
        ok: true,
        result: { terminalId: "pty-main", reaped: true },
      });
      await vi.waitFor(
        () => {
          expect(isPidAlive(ptyPid)).toBe(false);
        },
        { timeout: 5000, interval: 25 },
      );

      // ------------------------------------------------------------------
      // 8. Isolated JS Plugin Host: lazy spawn -> SIGKILL MID-CHAT -> chat finishes cleanly -> respawn!
      // ------------------------------------------------------------------
      const plugStatusBefore = await client.call("plugins", "status");
      expect(plugStatusBefore).toMatchObject({
        ok: true,
        result: { running: false, workerPid: null, crashCount: 0 },
      });

      const plugAct = await client.call("plugins", "activate", {
        pluginId: "plug.echo",
        name: "Echo Plugin",
        version: "1.0.0",
        behavior: "echo",
        subId: "sub-echo-1",
        subKind: "wire:op",
        subTarget: "echo.ping",
      });
      expect(plugAct.ok).toBe(true);
      const plugActRes = recordField(plugAct, "result");
      const workerPid1 = numberField(plugActRes, "workerPid");
      const gen1 = numberField(plugActRes, "generation");
      expect(workerPid1).toBeGreaterThan(0);
      expect(isPidAlive(workerPid1)).toBe(true);

      const plugInv1 = await client.call("plugins", "invoke", {
        pluginId: "plug.echo",
        action: "ping",
        payload: "before-kill",
      });
      expect(plugInv1).toMatchObject({
        ok: true,
        result: {
          status: "ok",
          output: "ok:plug.echo:ping:before-kill",
          workerPid: workerPid1,
        },
      });

      // Start a LIVE Blood ACP chat turn (400ms delay), then SIGKILL the JS plugin worker mid-turn!
      const midChatMark = client.frames.length;
      const midChatSend = await client.call("chat", "send", {
        conversationId: "conv-a",
        text: "delayed-turn:350:55:25:chat-survived-plugin-sigkill",
        cwd: workDir,
      });
      expect(midChatSend.ok).toBe(true);

      // Kill ONLY the isolated JS plugin worker while Blood ACP chat turn is actively running!
      process.kill(workerPid1, "SIGKILL");
      // Wait for kernel to deliver SIGKILL (child enters zombie 'Z' state or disappears).
      await vi.waitFor(
        () => {
          expect(isDeadOrZombie(workerPid1)).toBe(true);
        },
        { timeout: 3000, interval: 15 },
      );

      // Plugin invoke faults cleanly inside the fault boundary and reaps the killed worker;
      // Blood Host stays 100% alive!
      const plugFault = await client.call("plugins", "invoke", {
        pluginId: "plug.echo",
        action: "ping",
        payload: "after-kill",
      });
      expect(plugFault).toMatchObject({
        ok: false,
        problem: { code: "plugin_fault" },
      });
      await vi.waitFor(
        () => {
          expect(isPidAlive(workerPid1)).toBe(false);
        },
        { timeout: 3000, interval: 15 },
      );

      // Prove the in-flight Blood ACP chat turn COMPLETED CLEANLY without interruption!
      const midChatDone = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-a" &&
          f.name === "chat:turn_ended",
        8000,
        midChatMark,
      );
      expect(recordField(midChatDone, "data")).toMatchObject({
        sessionId: sessA,
        status: "completed",
        committed: true,
      });
      expect(stringField(recordField(midChatDone, "data"), "text")).toContain(
        "chat-survived-plugin-sigkill",
      );

      // Next plugin invoke lazily respawns a BRAND-NEW worker PID and succeeds!
      const plugRespawn = await client.call("plugins", "invoke", {
        pluginId: "plug.echo",
        action: "ping",
        payload: "recovered",
      });
      expect(plugRespawn.ok).toBe(true);
      const respawnRes = recordField(plugRespawn, "result");
      const workerPid2 = numberField(respawnRes, "workerPid");
      expect(workerPid2).toBeGreaterThan(0);
      expect(workerPid2).not.toBe(workerPid1);
      expect(stringField(respawnRes, "output")).toBe(
        "ok:plug.echo:ping:recovered",
      );
      expect(numberField(respawnRes, "crashCount")).toBeGreaterThanOrEqual(1);

      // Disable tears down subscriptions & rejects stale generation token
      const plugDisable = await client.call("plugins", "disable", {
        pluginId: "plug.echo",
      });
      expect(plugDisable).toMatchObject({
        ok: true,
        result: { disabled: true, removedSubscriptions: 1 },
      });
      expect(
        await client.call("plugins", "invoke", {
          pluginId: "plug.echo",
          generation: gen1,
          action: "ping",
          payload: "stale",
        }),
      ).toMatchObject({
        ok: false,
        problem: { code: "stale_generation" },
      });

      // ------------------------------------------------------------------
      // 9. Settings & Workspaces (live pre-delete `keepIgnoredFiles` recheck)
      // ------------------------------------------------------------------
      await client.callOk("settings", "set", {
        key: "keepIgnoredFiles",
        value: true,
      });
      await client.callOk("settings", "get", {
        key: "keepIgnoredFiles",
      });
      await client.callOk("schedules", "list", {});
      const wsKept = await client.call("workspaces", "status", {
        path: gitRepoDir,
      });
      expect(wsKept).toMatchObject({
        ok: true,
        result: {
          exists: true,
          clean: true,
          settingKeepIgnored: true,
          effectiveKeepIgnored: true,
          verdict: "ignored_files",
          canRemove: false,
        },
      });
      expect(
        numberField(recordField(wsKept, "result"), "ignoredAtRiskCount"),
      ).toBeGreaterThanOrEqual(1);

      // Toggle live setting to false -> immediate pre-delete recheck allows removal!
      await client.callOk("settings", "set", {
        key: "keepIgnoredFiles",
        value: false,
      });
      const wsAllow = await client.call("workspaces", "status", {
        path: gitRepoDir,
      });
      expect(wsAllow).toMatchObject({
        ok: true,
        result: {
          settingKeepIgnored: false,
          effectiveKeepIgnored: false,
          verdict: "remove",
          canRemove: true,
        },
      });

      // ------------------------------------------------------------------
      // 9b. Wave 8 Client Wire Ops: Artifacts (PM 153), Attachments, Channels/Collab, & Pairing Tokens
      // ------------------------------------------------------------------
      // A. Artifacts: PM 153 reserved name / traversal / Unicode case collision without burning version
      expect(
        await client.call("artifacts", "publish", {
          artifactId: "art-bad-con",
          title: "Reserved",
          kind: "html",
          filename: "con.html",
          content: "<h1>nope</h1>",
        }),
      ).toMatchObject({ ok: false, problem: { code: "bad_path" } });
      expect(
        await client.call("artifacts", "publish", {
          artifactId: "art-bad-trav",
          title: "Traversal",
          kind: "html",
          filename: "../escape.html",
          content: "<h1>nope</h1>",
        }),
      ).toMatchObject({ ok: false, problem: { code: "bad_path" } });

      const artV1 = await client.callOk("artifacts", "publish", {
        artifactId: "art-dash",
        title: "Release Dashboard",
        kind: "html",
        filename: "index.html",
        content: "<h1>v1-original</h1>",
        projectId: "proj-a",
        companions: [
          {
            path: "Café.js",
            content: "export const ver = 1;",
            contentType: "text/javascript",
          },
        ],
      });
      expect(recordField(artV1, "result")).toMatchObject({
        artifactId: "art-dash",
        version: 1,
        currentVersion: 1,
      });

      // Rejected v2 attempts (reserved name, traversal, Unicode case collision, bad removePaths array per PM 187)
      // MUST NOT burn version 2!
      expect(
        await client.call("artifacts", "publish", {
          artifactId: "art-dash",
          filename: "con.html",
          content: "<h1>bad</h1>",
        }),
      ).toMatchObject({ ok: false, problem: { code: "bad_path" } });
      expect(
        await client.call("artifacts", "publish", {
          artifactId: "art-dash",
          filename: "CAFÉ.js",
          content: "<h1>collide</h1>",
        }),
      ).toMatchObject({
        ok: false,
        problem: { code: "invalid_artifact_layout" },
      });
      // NFD decomposed canonical equivalent (`Cafe\u0301.js`) MUST also be rejected without burning v2!
      expect(
        await client.call("artifacts", "publish", {
          artifactId: "art-dash",
          content: "<h1>nfd-collide</h1>",
          companions: [
            {
              path: "Cafe\u0301.js",
              content: "export const nfd = 1;",
              contentType: "text/javascript",
            },
          ],
        }),
      ).toMatchObject({
        ok: false,
        problem: { code: "bad_path" },
      });
      expect(
        await client.call("artifacts", "publish", {
          artifactId: "art-dash",
          content: "<h1>bad-remove</h1>",
          removePaths: ["ok.js", 42],
        }),
      ).toMatchObject({ ok: false, problem: { code: "invalid_args" } });

      // Next valid publish gets version 2 (no version burned!) and carries forward Café.js cleanly.
      const artV2 = await client.callOk("artifacts", "publish", {
        artifactId: "art-dash",
        expectedVersion: 1,
        content: "<h1>v2-updated</h1>",
        summary: "v2 refresh",
      });
      expect(recordField(artV2, "result")).toMatchObject({
        version: 2,
        currentVersion: 2,
      });

      // Publish v3 adding a second companion; Café.js stays carried forward.
      const artV3 = await client.callOk("artifacts", "publish", {
        artifactId: "art-dash",
        expectedVersion: 2,
        content: "<h1>v3-final</h1>",
        companions: [
          {
            path: "styles/main.css",
            content: "body { color: #111; }",
            contentType: "text/css",
          },
        ],
      });
      expect(recordField(artV3, "result")).toMatchObject({
        version: 3,
        currentVersion: 3,
      });

      // Immutable history: v1 stays readable verbatim after publishing v2 & v3!
      const readArtV1 = await client.callOk("artifacts", "read", {
        artifactId: "art-dash",
        version: 1,
      });
      expect(recordField(readArtV1, "result")).toMatchObject({
        version: 1,
        content: "<h1>v1-original</h1>",
      });
      expect(
        arrayField(recordField(readArtV1, "result"), "files"),
      ).toHaveLength(1);
      const readArtV3Comp = await client.callOk("artifacts", "read", {
        artifactId: "art-dash",
        version: 3,
        path: "Café.js",
      });
      expect(recordField(readArtV3Comp, "result")).toMatchObject({
        version: 3,
        path: "Café.js",
        content: "export const ver = 1;",
      });
      const artList = await client.callOk("artifacts", "list", {
        projectId: "proj-a",
      });
      expect(recordField(artList, "result")).toMatchObject({ count: 1 });

      // B. Attachments: valid text & PNG, size cap, media magic check, invalid UTF-8, traversal, symlink escape
      expect(
        await client.call("attachments", "put", {
          conversationId: "conv-a",
          name: "../escape.txt",
          contentType: "text/plain",
          text: "nope",
        }),
      ).toMatchObject({ ok: false, problem: { code: "bad_path" } });
      expect(
        await client.call("attachments", "put", {
          conversationId: "conv-a",
          name: "fake.png",
          contentType: "image/png",
          dataBase64: Buffer.from("not-a-png").toString("base64"),
        }),
      ).toMatchObject({ ok: false, problem: { code: "invalid_media" } });
      expect(
        await client.call("attachments", "put", {
          conversationId: "conv-a",
          name: "bad-utf8.txt",
          contentType: "text/plain",
          dataBase64: "//8=",
        }),
      ).toMatchObject({ ok: false, problem: { code: "invalid_media" } });
      expect(
        await client.call("attachments", "put", {
          conversationId: "conv-a",
          name: "too-big.bin",
          contentType: "application/octet-stream",
          dataBase64: Buffer.alloc(600_000, 0x41).toString("base64"),
        }),
      ).toMatchObject({ ok: false, problem: { code: "attachment_too_large" } });

      const tinyPng = Buffer.from(
        "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de",
        "hex",
      );
      await client.callOk("attachments", "put", {
        id: "att-png-1",
        conversationId: "conv-a",
        name: "pixel.png",
        contentType: "image/png",
        dataBase64: tinyPng.toString("base64"),
      });
      const gotPng = await client.callOk("attachments", "get", {
        id: "att-png-1",
      });
      expect(recordField(gotPng, "result")).toMatchObject({
        id: "att-png-1",
        name: "pixel.png",
        contentType: "image/png",
        dataBase64: tinyPng.toString("base64"),
      });
      await client.callOk("attachments", "put", {
        id: "att-sym-check",
        conversationId: "conv-a",
        name: "swap.txt",
        contentType: "text/plain",
        text: "original-safe",
      });
      const outsideSecret = `${workDir}/outside-secret.txt`;
      writeFileSync(outsideSecret, "DO_NOT_LEAK");
      const attDiskPath = `${dataDir}/attachments/conv-a/att-sym-check-swap.txt`;
      unlinkSync(attDiskPath);
      symlinkSync(outsideSecret, attDiskPath);
      expect(
        await client.call("attachments", "get", { id: "att-sym-check" }),
      ).toMatchObject({ ok: false, problem: { code: "symlink_blocked" } });

      // C. Channels & Collaboration: PM 187 validation, T10 clientMutationId dedup, single channel:message broadcast
      expect(
        await client.call("channels", "create", {
          id: "ch-bad",
          platform: "slack",
          name: "Bad",
          conversationId: "conv-a",
          allowedSenders: ["alice", 123],
        }),
      ).toMatchObject({ ok: false, problem: { code: "invalid_args" } });

      const chCreated = await client.callOk("channels", "create", {
        id: "ch-ops",
        platform: "slack",
        name: "Ops Channel",
        conversationId: "conv-a",
        allowedSenders: ["alice"],
        token: "xoxb-never-leak-me",
      });
      expect(JSON.stringify(chCreated)).not.toContain("xoxb-never-leak-me");
      const chList = await client.callOk("channels", "list", {});
      expect(recordField(chList, "result")).toMatchObject({ count: 1 });
      expect(JSON.stringify(chList)).not.toContain("xoxb-never-leak-me");

      client.subscribe("channels.ch-ops");
      const chMark = client.frames.length;
      const chSend1 = await client.callOk("channels", "send", {
        channelId: "ch-ops",
        clientMutationId: "mut-ch-1",
        sender: "alice",
        text: "ship release wave 8",
      });
      expect(recordField(chSend1, "result")).toMatchObject({
        channelId: "ch-ops",
        deduplicated: false,
      });
      const chEv1 = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "channels.ch-ops" &&
          f.name === "channel:message",
        5000,
        chMark,
      );
      expect(recordField(chEv1, "data")).toMatchObject({
        channelId: "ch-ops",
        clientMutationId: "mut-ch-1",
        text: "ship release wave 8",
      });

      // Exact retry with same clientMutationId -> deduplicated: true and ZERO duplicate channel:message broadcast!
      const chRetryMark = client.frames.length;
      const chSend2 = await client.callOk("channels", "send", {
        channelId: "ch-ops",
        clientMutationId: "mut-ch-1",
        sender: "alice",
        text: "ship release wave 8",
      });
      expect(recordField(chSend2, "result")).toMatchObject({
        deduplicated: true,
      });
      expect(
        client.frames
          .slice(chRetryMark)
          .some((f) => f.type === "event" && f.name === "channel:message"),
      ).toBe(false);
      // Same clientMutationId with mutated payload -> mutation_conflict!
      expect(
        await client.call("channels", "send", {
          channelId: "ch-ops",
          clientMutationId: "mut-ch-1",
          sender: "alice",
          text: "mutated payload",
        }),
      ).toMatchObject({ ok: false, problem: { code: "mutation_conflict" } });

      // Collab mention: PM 187 validation, idempotent dedup, live channel:message broadcast
      expect(
        await client.call("collab", "mention", {
          conversationId: "conv-a",
          clientMutationId: "mut-cm-bad",
          mentions: ["agent-e2e-1", 7],
          text: "bad mentions",
        }),
      ).toMatchObject({ ok: false, problem: { code: "invalid_args" } });

      const cmMark = client.frames.length;
      const cm1 = await client.callOk("collab", "mention", {
        conversationId: "conv-a",
        channelId: "ch-ops",
        clientMutationId: "mut-cm-1",
        mentions: ["agent-e2e-1"],
        text: "@agent-e2e-1 verify wave 8",
      });
      expect(recordField(cm1, "result")).toMatchObject({ deduplicated: false });
      const cmEv = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "channels.ch-ops" &&
          f.name === "channel:message" &&
          isRecord(f.data) &&
          f.data.clientMutationId === "mut-cm-1",
        5000,
        cmMark,
      );
      expect(recordField(cmEv, "data")).toMatchObject({
        kind: "mention",
        mentions: ["agent-e2e-1"],
      });
      const cm2 = await client.callOk("collab", "mention", {
        conversationId: "conv-a",
        channelId: "ch-ops",
        clientMutationId: "mut-cm-1",
        mentions: ["agent-e2e-1"],
        text: "@agent-e2e-1 verify wave 8",
      });
      expect(recordField(cm2, "result")).toMatchObject({ deduplicated: true });

      // D. Devbox & Pairing Tokens: random invites, expiry, public POST /api/v1/pairing/redeem,
      //    constant-time scoped device token auth, live revoke, and rate limit!
      expect(
        await client.call("pairing", "createInvite", {
          label: "Bad Scopes",
          scopes: ["read", 99],
        }),
      ).toMatchObject({ ok: false, problem: { code: "invalid_args" } });

      // 1) Short-lived invite that expires -> redeem fails closed (403 invite_expired)
      const expInv = await client.callOk("pairing", "createInvite", {
        label: "Expiring Invite",
        ttlMs: 80,
        maxUses: 1,
        scopes: ["read"],
      });
      const expInvToken = stringField(
        recordField(expInv, "result"),
        "inviteToken",
      );
      await delayMs(130);
      const expRedeemRes = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: expInvToken,
          deviceName: "Late Phone",
          pubKey: "ed25519:late",
        }),
      });
      expect(expRedeemRes.status).toBe(403);
      expect(parseJsonRecord(await expRedeemRes.text())).toMatchObject({
        code: "invite_expired",
      });

      // 2) Revoked invite -> redeem fails closed (403 invite_revoked)
      const revInv = await client.callOk("pairing", "createInvite", {
        label: "Revoked Invite",
        ttlMs: 60_000,
        maxUses: 1,
        scopes: ["read"],
      });
      const revInvId = stringField(recordField(revInv, "result"), "inviteId");
      const revInvToken = stringField(
        recordField(revInv, "result"),
        "inviteToken",
      );
      await client.callOk("pairing", "revoke", { inviteId: revInvId });
      const revRedeemRes = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: revInvToken,
          deviceName: "Revoked Phone",
          pubKey: "ed25519:revoked",
        }),
      });
      expect(revRedeemRes.status).toBe(403);
      expect(parseJsonRecord(await revRedeemRes.text())).toMatchObject({
        code: "invite_revoked",
      });

      // 3) Valid invite redeemed PUBLICLY over POST /api/v1/pairing/redeem WITHOUT --auth-token!
      const goodInv = await client.callOk("pairing", "createInvite", {
        label: "Read-Only Tablet",
        ttlMs: 60_000,
        maxUses: 1,
        scopes: ["read", "artifacts.read"],
      });
      const goodInvToken = stringField(
        recordField(goodInv, "result"),
        "inviteToken",
      );
      const publicRedeem = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: goodInvToken,
          deviceId: "dev-paired-tablet",
          deviceName: "iPad Pro",
          pubKey: "ed25519:ipad-1",
        }),
      });
      expect(publicRedeem.status).toBe(200);
      const publicRedeemBody = parseJsonRecord(await publicRedeem.text());
      const pairedDeviceToken = stringField(publicRedeemBody, "deviceToken");
      expect(pairedDeviceToken.startsWith("ydt_")).toBe(true);

      // Replaying the single-use invite MUST fail closed (403 invite_exhausted)!
      const replayRedeem = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inviteToken: goodInvToken,
          deviceId: "dev-paired-clone",
          deviceName: "Clone",
          pubKey: "ed25519:clone",
        }),
      });
      expect(replayRedeem.status).toBe(403);
      expect(parseJsonRecord(await replayRedeem.text())).toMatchObject({
        code: "invite_exhausted",
      });

      // Also exercise WS `pairing.redeem` directly on a second invite for persistent restart check!
      const wsInv = await client.callOk("pairing", "createInvite", {
        label: "Persistent Devbox",
        ttlMs: 60_000,
        maxUses: 1,
        scopes: ["client"],
      });
      const wsInvToken = stringField(
        recordField(wsInv, "result"),
        "inviteToken",
      );
      const wsRedeem = await client.callOk("pairing", "redeem", {
        inviteToken: wsInvToken,
        deviceId: "dev-paired-persist",
        deviceName: "Mac Studio",
        pubKey: "ed25519:studio-1",
      });
      const persistDeviceToken = stringField(
        recordField(wsRedeem, "result"),
        "deviceToken",
      );

      // Connect to `/ws` using the scoped paired `deviceToken` (NOT --auth-token!)
      const pairedClient = await FullHostWireClient.connect(
        wsUrl,
        pairedDeviceToken,
      );
      const pairedHello = await pairedClient.hello();
      expect(pairedHello.type).toBe("hello");
      // Allowed by `["read", "artifacts.read"]`:
      await pairedClient.callOk("artifacts", "read", {
        artifactId: "art-dash",
        version: 1,
      });
      // Disallowed by read-only scope -> insufficient_scope!
      expect(
        await pairedClient.call("artifacts", "publish", {
          artifactId: "art-unauth",
          title: "No",
          kind: "html",
          filename: "index.html",
          content: "no",
        }),
      ).toMatchObject({ ok: false, problem: { code: "insufficient_scope" } });

      // Subscribe on pairedClient, then revoke via `pairing.revoke`:
      // open WS MUST be actively evicted (1001 device_revoked) and receive ZERO post-revoke events!
      pairedClient.subscribe("*");
      await delayMs(25);
      await client.callOk("pairing", "revoke", {
        deviceId: "dev-paired-tablet",
      });
      const revokedClose = await pairedClient.closePromise;
      expect(revokedClose).toEqual({ code: 1001, reason: "device_revoked" });
      await client.callOk("settings", "set", {
        key: "post_revoke_secret",
        value: "must-not-leak",
      });
      await delayMs(40);
      expect(
        pairedClient.frames.some((f) =>
          JSON.stringify(f).includes("post_revoke_secret"),
        ),
      ).toBe(false);
      await expect(
        FullHostWireClient.connect(wsUrl, pairedDeviceToken),
      ).rejects.toThrow(/401/u);

      // Verify scoped WS `subscribe` isolation (#562 P1-2): `["chat"]` token CANNOT receive `settings:updated`!
      const chatScopeInv = await client.callOk("pairing", "createInvite", {
        label: "Chat Only",
        ttlSeconds: 60,
        maxUses: 1,
        scopes: ["chat"],
      });
      const chatScopeRedeem = await client.callOk("pairing", "redeem", {
        inviteToken: stringField(
          recordField(chatScopeInv, "result"),
          "inviteToken",
        ),
        deviceId: "dev-chat-only",
        deviceName: "Chat Scoped",
        pubKey: "ed25519:chat-only",
      });
      const chatOnlyClient = await FullHostWireClient.connect(
        wsUrl,
        stringField(recordField(chatScopeRedeem, "result"), "deviceToken"),
      );
      const chatOnlyHello = await chatOnlyClient.hello();
      expect(chatOnlyHello.type).toBe("hello");
      // Direct out-of-scope subscribe emits error frame; wildcard `*` filters out-of-scope events!
      const subErrMark = chatOnlyClient.frames.length;
      chatOnlyClient.subscribe("settings");
      const subErr = await chatOnlyClient.waitForFrame(
        (f) => f.type === "error",
        3000,
        subErrMark,
      );
      expect(stringField(subErr, "message")).toContain("insufficient_scope");
      chatOnlyClient.subscribe("*");
      await delayMs(25);
      await client.callOk("settings", "set", {
        key: "chat_scope_secret_probe",
        value: "top-secret-42",
      });
      await delayMs(60);
      expect(
        chatOnlyClient.frames.some((f) =>
          JSON.stringify(f).includes("chat_scope_secret_probe"),
        ),
      ).toBe(false);
      // Revoking via `devices.revoke` also actively closes open WS immediately!
      await client.callOk("devices", "revoke", { id: "dev-chat-only" });
      expect(await chatOnlyClient.closePromise).toEqual({
        code: 1001,
        reason: "device_revoked",
      });

      // Verify in-flight async `plugins.invoke` reply is dropped & socket closed when device is revoked mid-flight (#562 P1-1)!
      await client.callOk("plugins", "activate", {
        pluginId: "plug.revoke-slow",
        name: "Slow Revoke Probe",
        version: "1.0.0",
        behavior: "slow",
        delayMs: 350,
      });
      const asyncRevInv = await client.callOk("pairing", "createInvite", {
        label: "Async Revoke",
        ttlMs: 60_000,
        maxUses: 1,
        scopes: ["*"],
      });
      const asyncRevRedeem = await client.callOk("pairing", "redeem", {
        inviteToken: stringField(
          recordField(asyncRevInv, "result"),
          "inviteToken",
        ),
        deviceId: "dev-async-rev",
        deviceName: "Async Revoked",
        pubKey: "ed25519:async-rev",
      });
      const asyncRevClient = await FullHostWireClient.connect(
        wsUrl,
        stringField(recordField(asyncRevRedeem, "result"), "deviceToken"),
      );
      const asyncRevHello = await asyncRevClient.hello();
      expect(asyncRevHello.type).toBe("hello");
      asyncRevClient.send({
        op: "call",
        target: "plugins",
        action: "invoke",
        requestId: "rev-async-req-1",
        args: {
          pluginId: "plug.revoke-slow",
          action: "ping",
          payload: "MUST_NOT_DELIVER",
          timeoutMs: 5000,
        },
      });
      await delayMs(60);
      await client.callOk("pairing", "revoke", { deviceId: "dev-async-rev" });
      expect(await asyncRevClient.closePromise).toEqual({
        code: 1001,
        reason: "device_revoked",
      });
      await delayMs(400);
      expect(
        asyncRevClient.frames.some((f) =>
          JSON.stringify(f).includes("MUST_NOT_DELIVER"),
        ),
      ).toBe(false);
      await client.callOk("plugins", "disable", {
        pluginId: "plug.revoke-slow",
      });

      const pairStatus = await client.callOk("pairing", "status", {});
      expect(
        numberField(recordField(pairStatus, "result"), "activeDeviceCount"),
      ).toBeGreaterThanOrEqual(1);

      // Brute-force invalid invite tokens on public POST /api/v1/pairing/redeem -> 429 rate_limited!
      let got429 = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        const bf = await fetch(`${httpBase}/api/v1/pairing/redeem`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            inviteToken: `ypi_bad_${String(attempt)}`,
            deviceName: "Attacker",
            pubKey: "ed25519:bad",
          }),
        });
        if (bf.status === 429) {
          expect(parseJsonRecord(await bf.text())).toMatchObject({
            code: "rate_limited",
          });
          got429 = true;
          break;
        }
      }
      expect(got429).toBe(true);

      // Verify EVERY SINGLE ONE of the 60 baseline `EXPECTED_HONEST_OPS` was live-tested with ok: true!
      const missingOps = EXPECTED_HONEST_OPS.filter(
        (op) => !client.okOps.has(op),
      );
      expect(missingOps).toEqual([]);

      // Open a live PTY right before SIGTERM to verify SIGTERM reaps BOTH PTY AND JS plugin worker (0 orphans!)
      const ptyBeforeStop = await client.call("terminal", "open", {
        terminalId: "pty-sigterm",
        command: "/bin/sh",
        cwd: workDir,
        cols: 80,
        rows: 24,
      });
      const ptySigtermPid = numberField(
        recordField(ptyBeforeStop, "result"),
        "pid",
      );
      expect(isPidAlive(ptySigtermPid)).toBe(true);
      expect(isPidAlive(workerPid2)).toBe(true);

      // ------------------------------------------------------------------
      // 10. Graceful SIGTERM reap (0 orphans!) -> Restart Recovery -> Node db.ts Cross-Read
      // ------------------------------------------------------------------
      await client.close();
      host1.child.kill("SIGTERM");
      expect(await host1.exited).toEqual({ code: 0, signal: null });

      await vi.waitFor(
        () => {
          expect(isPidAlive(ptySigtermPid)).toBe(false);
          expect(isPidAlive(workerPid2)).toBe(false);
        },
        { timeout: 5000, interval: 25 },
      );

      // Restart `yuki-server host` on the EXACT SAME `dataDir` and verify ALL persisted state!
      const host2 = await bootFullBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready-2.json`,
        authToken: secretToken,
      });
      const client2 = await FullHostWireClient.connect(
        `ws://127.0.0.1:${String(host2.port)}/ws`,
        secretToken,
      );
      const hello2 = await client2.hello();
      expect(hello2.type).toBe("hello");

      const persistedSetting = await client2.call("settings", "get", {
        key: "keepIgnoredFiles",
      });
      expect(persistedSetting).toMatchObject({
        ok: true,
        result: { exists: true, value: "false" },
      });
      const persistedSchedules = await client2.call("schedules", "list");
      const schedulesResult = recordField(persistedSchedules, "result");
      expect(arrayField(schedulesResult, "schedules")).toHaveLength(1);
      const persistedMcp = await client2.call("library.mcp", "list", {
        machineId: "machine-a",
      });
      expect(persistedMcp).toMatchObject({
        ok: true,
        result: { servers: [{ serverId: "mcp-a1" }] },
      });
      const persistedMemory = await client2.call("memory", "search", {
        query: "zephyr-alpha-9142",
        authorizedScopes: ["project:proj-a"],
      });
      const persistedMemRes = recordField(persistedMemory, "result");
      expect(
        arrayField(persistedMemRes, "clues").length,
      ).toBeGreaterThanOrEqual(1);

      // Wave 8 restart persistence: artifacts (v1 & v3), attachments, channels, & paired device token!
      const persistedArtV1 = await client2.callOk("artifacts", "read", {
        artifactId: "art-dash",
        version: 1,
      });
      expect(recordField(persistedArtV1, "result")).toMatchObject({
        version: 1,
        content: "<h1>v1-original</h1>",
      });
      const persistedArtV3 = await client2.callOk("artifacts", "read", {
        artifactId: "art-dash",
        version: 3,
      });
      expect(recordField(persistedArtV3, "result")).toMatchObject({
        version: 3,
        content: "<h1>v3-final</h1>",
      });
      const persistedAtt = await client2.callOk("attachments", "get", {
        id: "att-png-1",
      });
      expect(recordField(persistedAtt, "result")).toMatchObject({
        id: "att-png-1",
        name: "pixel.png",
      });
      const persistedChannels = await client2.callOk("channels", "list", {});
      expect(recordField(persistedChannels, "result")).toMatchObject({
        count: 1,
      });
      // Replaying pre-restart clientMutationId STILL deduplicates cleanly after restart!
      const dedupAfterRestart = await client2.callOk("channels", "send", {
        channelId: "ch-ops",
        clientMutationId: "mut-ch-1",
        sender: "alice",
        text: "ship release wave 8",
      });
      expect(recordField(dedupAfterRestart, "result")).toMatchObject({
        deduplicated: true,
      });
      // Paired device token survives host restart & authenticates over `/ws`!
      const persistedPairedClient = await FullHostWireClient.connect(
        `ws://127.0.0.1:${String(host2.port)}/ws`,
        persistDeviceToken,
      );
      const persistedPairedHello = await persistedPairedClient.hello();
      expect(persistedPairedHello.type).toBe("hello");
      await persistedPairedClient.callOk("pairing", "status", {});
      await persistedPairedClient.close();

      await client2.close();
      host2.child.kill("SIGTERM");
      expect(await host2.exited).toEqual({ code: 0, signal: null });

      // Node `db.ts` cross-read verification on `yuki.sqlite` (84 migrations, integrity_check=ok, fk_check=[])
      const db = openDatabase(`${dataDir}/yuki.sqlite`);
      try {
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(applyMigrations(db, loadMigrations(migrationsDir))).toEqual([]);
      } finally {
        db.close();
      }
    }, 45_000);

    test("standalone schedules scope retries, commit atomically and fire due slots unattended", async () => {
      const dataDir = makeTempDir("yuki-schedule-");
      const authToken = "offline-schedules";
      const host = await bootFullBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready.json`,
        authToken,
      });
      const client = await FullHostWireClient.connect(
        `ws://127.0.0.1:${String(host.port)}/ws`,
        authToken,
      );
      await client.hello();
      client.subscribe("schedules");
      const db = openDatabase(`${dataDir}/yuki.sqlite`);
      const create = async (id: string, prompt: string) => {
        await client.callOk("projects", "create", { id, name: id });
        await client.callOk("schedules", "create", {
          id,
          projectId: id,
          name: id,
          prompt,
          cron: "0 0 1 1 *",
          maxRuns: 1,
        });
      };
      const completion = async (id: string, mark: number) =>
        recordField(
          await client.waitForFrame(
            (f) =>
              f.target === "schedules" &&
              f.name === "schedule:run_completed" &&
              isRecord(f.data) &&
              f.data.scheduleId === id,
            5000,
            mark,
          ),
          "data",
        );
      try {
        await create("x-y", "delayed-turn:10:15:5:first");
        await create("x", "delayed-turn:10:15:5:second");
        const mark = client.frames.length;
        await client.callOk("schedules", "trigger", {
          id: "x-y",
          idempotencyKey: "z",
        });
        const first = await completion("x-y", mark);
        expect(
          await client.call("schedules", "trigger", {
            id: "x",
            runId: first.scheduleRunId,
          }),
        ).toMatchObject({ ok: false, problem: { code: "run_conflict" } });
        await client.callOk("schedules", "trigger", {
          id: "x",
          idempotencyKey: "y-z",
        });
        const second = await completion("x", mark);
        expect(second.text).toContain("second");

        db.exec(
          `CREATE TRIGGER fail_finish BEFORE UPDATE OF status ON schedule_run BEGIN SELECT RAISE(ABORT, 'rollback'); END;`,
        );
        const retryMark = client.frames.length;
        const retry = recordField(
          await client.callOk("schedules", "trigger", {
            id: "x",
            prompt: "delayed-turn:250:50:10:retry",
          }),
          "result",
        );
        expect(retry.sessionId).not.toBe(second.sessionId);
        client.subscribe(`sessions.${stringField(retry, "sessionId")}`);
        await client.waitForFrame(
          (f) =>
            f.name === "chat:turn_ended" &&
            isRecord(f.data) &&
            f.data.committed === false,
          5000,
          retryMark,
        );
        expect(
          client.frames
            .slice(retryMark)
            .some((f) => f.name === "schedule:run_completed"),
        ).toBe(false);
        expect(
          db
            .prepare("SELECT status FROM schedule_run WHERE id=?")
            .get(stringField(retry, "scheduleRunId")),
        ).toMatchObject({ status: "running" });
        db.exec("DROP TRIGGER fail_finish");
        expect(await completion("x", retryMark)).toMatchObject({
          scheduleRunId: retry.scheduleRunId,
        });
        expect(
          db.prepare("SELECT status FROM schedule WHERE id='x'").get(),
        ).toMatchObject({ status: "active" });

        const tickMark = client.frames.length;
        db.exec("UPDATE schedule SET next_run_at=1 WHERE id='x'");
        expect(await completion("x", tickMark)).toMatchObject({
          status: "completed",
        });
        expect(
          db.prepare("SELECT status FROM schedule WHERE id='x'").get(),
        ).toMatchObject({ status: "completed" });
        expect(
          db
            .prepare(
              "SELECT trigger, scheduled_for FROM schedule_run WHERE trigger='schedule'",
            )
            .all(),
        ).toEqual([{ trigger: "schedule", scheduled_for: 1 }]);

        await create("approval", "create-file:never.txt");
        const headless = client.frames.length;
        await client.callOk("schedules", "trigger", { id: "approval" });
        expect(await completion("approval", headless)).toMatchObject({
          status: "failed",
        });
        expect(existsSync(`${dataDir}/never.txt`)).toBe(false);

        db.exec("UPDATE schedule SET machine_id='ssh-offline' WHERE id='x-y'");
        for (const action of ["trigger", "pause", "delete"]) {
          expect(
            await client.call("schedules", action, { id: "x-y" }),
          ).toMatchObject({ ok: false, problem: { code: "remote_offline" } });
        }
        expect(
          await client.callOk("schedules", "pause", { id: "approval" }),
        ).toMatchObject({
          result: { schedule: { id: "approval", status: "paused" } },
        });
        await client.callOk("schedules", "delete", { id: "approval" });
      } finally {
        db.close();
        await client.close();
        host.child.kill("SIGTERM");
        await host.exited;
      }
    }, 20_000);

    test("Adversarial hardening (#503): timeoutMs overflow, folderName traversal, async non-blocking slow plugin, PTY caps & u64 truncation, schedule cancel/SIGTERM recovery, repeat manual triggers", async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dataDir = makeTempDir("yuki-n7-hardening-data-");
      const workDir = makeTempDir("yuki-n7-hardening-work-");
      const token = "yuki-hardening-token-503";

      const host1 = await bootFullBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready-1.json`,
        authToken: token,
      });
      const httpBase = `http://127.0.0.1:${String(host1.port)}`;
      const wsUrl = `ws://127.0.0.1:${String(host1.port)}/ws`;
      const client = await FullHostWireClient.connect(wsUrl, token);
      const hello = await client.hello();
      expect(hello.type).toBe("hello");
      client.subscribe("schedules");

      // 1. [P0] plugins.invoke timeoutMs u64 overflow MUST reject cleanly without crashing host!
      await client.callOk("plugins", "activate", {
        pluginId: "plug.slow",
        name: "Slow Plugin",
        version: "1.0.0",
        behavior: "slow",
        delayMs: 900,
      });
      const overflowReply = await client.call("plugins", "invoke", {
        pluginId: "plug.slow",
        action: "ping",
        payload: "x",
        timeoutMs: 9_007_199_254_740_991,
      });
      expect(overflowReply).toMatchObject({
        ok: false,
        problem: { code: "invalid_args" },
      });
      const zeroTimeoutReply = await client.call("plugins", "invoke", {
        pluginId: "plug.slow",
        action: "ping",
        payload: "x",
        timeoutMs: 0,
      });
      expect(zeroTimeoutReply).toMatchObject({
        ok: false,
        problem: { code: "invalid_args" },
      });
      const upStillAlive = await fetch(`${httpBase}/up`);
      expect(upStillAlive.status).toBe(200);

      // 2. [P1] Async non-blocking plugins.invoke: 900ms slow plugin MUST NOT stall GET /up!
      const slowInvokePromise = client.call("plugins", "invoke", {
        pluginId: "plug.slow",
        action: "wait",
        payload: "async-ok",
        timeoutMs: 5000,
      });
      const t0 = performance.now();
      const upDuringSlow = await fetch(`${httpBase}/up`);
      const upLatencyMs = performance.now() - t0;
      expect(upDuringSlow.status).toBe(200);
      expect(upLatencyMs).toBeLessThan(250);
      const slowDone = await slowInvokePromise;
      expect(slowDone).toMatchObject({
        ok: true,
        result: { status: "ok" },
      });

      // 2b. [P1 Security] FD-reuse cross-connection leak: Client A sends slow plugins.invoke
      // and disconnects; Client B connects immediately (reusing lowest FD) and MUST NEVER
      // receive Client A's deferred reply!
      const leakClientA = await FullHostWireClient.connect(wsUrl, token);
      await leakClientA.hello();
      leakClientA.send({
        op: "call",
        target: "plugins",
        action: "invoke",
        requestId: "client-a-secret-req",
        args: {
          pluginId: "plug.slow",
          action: "secret",
          payload: "SECRET_FROM_CLIENT_A",
          timeoutMs: 5000,
        },
      });
      await delayMs(30);
      await leakClientA.close();
      await delayMs(30);

      const leakClientB = await FullHostWireClient.connect(wsUrl, token);
      const leakHelloB = await leakClientB.hello();
      expect(leakHelloB.type).toBe("hello");
      // Wait well past plug.slow's 900ms completion window and ensure zero frames leak to Client B.
      await delayMs(1100);
      const bStatus = await leakClientB.callOk("plugins", "status", {});
      expect(bStatus.ok).toBe(true);
      const leakedFrames = leakClientB.frames.filter((f) => {
        const serialized = JSON.stringify(f);
        return (
          f.requestId === "client-a-secret-req" ||
          serialized.includes("SECRET_FROM_CLIENT_A")
        );
      });
      expect(leakedFrames).toEqual([]);
      await leakClientB.close();

      // 2c. [P1 Correctness] Pipelining plugins.activate + plugins.disable concurrently with an
      // in-flight async plugins.invoke MUST preserve the invoke's reply and NOT kill the worker!
      await client.callOk("plugins", "activate", {
        pluginId: "plug.echo-race",
        behavior: "echo",
      });
      const statusBeforeRace = await client.callOk("plugins", "status", {});
      const statusBeforeRaceRes = recordField(statusBeforeRace, "result");
      const workerPidBeforeRace = numberField(statusBeforeRaceRes, "workerPid");
      const crashCountBeforeRace = numberField(
        statusBeforeRaceRes,
        "crashCount",
      );

      const raceInvokePromise = client.call("plugins", "invoke", {
        pluginId: "plug.echo-race",
        action: "ping",
        payload: "pipelined-ok",
        timeoutMs: 2000,
      });
      const raceActivatePromise = client.call("plugins", "activate", {
        pluginId: "plug.sib-race",
        behavior: "echo",
      });
      const raceDisablePromise = client.call("plugins", "disable", {
        pluginId: "plug.sib-race",
      });
      const [raceInvokeReply, raceActivateReply, raceDisableReply] =
        await Promise.all([
          raceInvokePromise,
          raceActivatePromise,
          raceDisablePromise,
        ]);
      expect(raceInvokeReply).toMatchObject({
        ok: true,
        result: {
          status: "ok",
          output: "ok:plug.echo-race:ping:pipelined-ok",
        },
      });
      expect(raceActivateReply).toMatchObject({ ok: true });
      expect(raceDisableReply).toMatchObject({ ok: true });

      const statusAfterRace = await client.callOk("plugins", "status", {});
      const statusAfterRaceRes = recordField(statusAfterRace, "result");
      expect(statusAfterRaceRes.workerPid).toBe(workerPidBeforeRace);
      expect(statusAfterRaceRes.crashCount).toBe(crashCountBeforeRace);

      // 3. [P1] library.skills.upsert path traversal in folderName MUST be rejected!
      const travReply = await client.call("library.skills", "upsert", {
        machineId: "m1",
        skillId: "safe-id",
        folderName: "../../../etc/cron.d/pwn",
      });
      expect(travReply).toMatchObject({
        ok: false,
        problem: { code: "invalid_args" },
      });
      const listAfterTrav = await client.callOk("library.skills", "list", {
        machineId: "m1",
      });
      expect(recordField(listAfterTrav, "result")).toMatchObject({ count: 0 });

      // 4. [P1] PTY u64->u32 truncation bypass, write_buf cap, max open PTYs cap, memory u64 cap!
      const badOpen = await client.call("terminal", "open", {
        terminalId: "pty-trunc",
        cols: 4_294_967_376,
        rows: 4_294_967_320,
      });
      expect(badOpen).toMatchObject({
        ok: false,
        problem: { code: "invalid_args" },
      });
      const badMem = await client.call("memory", "search", {
        query: "abc",
        authorizedScopes: ["project:p1"],
        maxClues: 4_294_967_301,
      });
      expect(badMem).toMatchObject({
        ok: false,
        problem: { code: "invalid_args" },
      });

      await client.callOk("terminal", "open", {
        terminalId: "pty-cap-0",
        command: "/bin/sh",
        cwd: workDir,
        cols: 80,
        rows: 24,
      });
      const badResize = await client.call("terminal", "resize", {
        terminalId: "pty-cap-0",
        cols: 4_294_967_396,
        rows: 4_294_967_326,
      });
      expect(badResize).toMatchObject({
        ok: false,
        problem: { code: "invalid_args" },
      });
      const hugeWrite = await client.call("terminal", "write", {
        terminalId: "pty-cap-0",
        data: "A".repeat(300_000),
      });
      expect(hugeWrite).toMatchObject({
        ok: false,
        problem: { code: "write_buffer_full" },
      });
      // Open up to HOST_MAX_OPEN_PTYS (16 total) -> 17th MUST fail cleanly with pty_limit_reached!
      for (let i = 1; i < 16; i++) {
        await client.callOk("terminal", "open", {
          terminalId: `pty-cap-${String(i)}`,
          command: "/bin/sh",
          cwd: workDir,
          cols: 80,
          rows: 24,
        });
      }
      const overCap = await client.call("terminal", "open", {
        terminalId: "pty-cap-16",
        command: "/bin/sh",
        cwd: workDir,
        cols: 80,
        rows: 24,
      });
      expect(overCap).toMatchObject({
        ok: false,
        problem: { code: "pty_limit_reached" },
      });
      for (let i = 0; i < 16; i++) {
        await client.callOk("terminal", "close", {
          terminalId: `pty-cap-${String(i)}`,
        });
      }

      // 5. [P1 + P2] Schedule recovery after chat.cancel, repeat manual triggers, & SIGTERM mid-run!
      await client.callOk("projects", "create", {
        id: "proj-rec",
        name: "Recovery Project",
      });
      await client.callOk("schedules", "create", {
        id: "sched-rec",
        name: "Recovery Schedule",
        prompt: "delayed-turn:20:10:5:sched-manual-ok",
        cron: "0 * * * *",
        projectId: "proj-rec",
      });

      // Repeat ad-hoc manual triggers WITHOUT idempotencyKey MUST BOTH execute (not deduplicate!)
      const m1Mark = client.frames.length;
      const man1 = await client.callOk("schedules", "trigger", {
        scheduleId: "sched-rec",
        cwd: workDir,
      });
      const man1Res = recordField(man1, "result");
      expect(man1Res.deduplicated).toBe(false);
      const man1RunId = stringField(man1Res, "scheduleRunId");
      const man1TurnId = stringField(man1Res, "turnId");
      await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "schedules" &&
          f.name === "schedule:run_completed" &&
          isRecord(f.data) &&
          f.data.turnId === man1TurnId,
        8000,
        m1Mark,
      );

      const m2Mark = client.frames.length;
      const man2 = await client.callOk("schedules", "trigger", {
        scheduleId: "sched-rec",
        cwd: workDir,
      });
      const man2Res = recordField(man2, "result");
      expect(man2Res.deduplicated).toBe(false);
      expect(stringField(man2Res, "scheduleRunId")).not.toBe(man1RunId);
      const man2TurnId = stringField(man2Res, "turnId");
      await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "schedules" &&
          f.name === "schedule:run_completed" &&
          isRecord(f.data) &&
          f.data.turnId === man2TurnId,
        8000,
        m2Mark,
      );

      // Repro A: trigger slow schedule -> chat.cancel -> next trigger succeeds (NOT schedule_busy!)
      const slowTrig = await client.callOk("schedules", "trigger", {
        scheduleId: "sched-rec",
        idempotencyKey: "cancel-slot",
        prompt: "delayed-turn:5000:10:5:will-cancel",
        cwd: workDir,
      });
      const schedSid = stringField(
        recordField(slowTrig, "result"),
        "sessionId",
      );
      await client.callOk("chat", "cancel", { sessionId: schedSid });

      const afterCancelMark = client.frames.length;
      const afterCancel = await client.callOk("schedules", "trigger", {
        scheduleId: "sched-rec",
        idempotencyKey: "after-cancel-slot",
        prompt: "delayed-turn:20:10:5:recovered-after-cancel",
        cwd: workDir,
      });
      const afterCancelRes = recordField(afterCancel, "result");
      expect(afterCancelRes.deduplicated).toBe(false);
      const afterCancelTurnId = stringField(afterCancelRes, "turnId");
      await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "schedules" &&
          f.name === "schedule:run_completed" &&
          isRecord(f.data) &&
          f.data.turnId === afterCancelTurnId,
        8000,
        afterCancelMark,
      );

      // Repro B: trigger slow schedule -> SIGTERM host mid-run -> restart -> next trigger succeeds!
      await client.callOk("schedules", "trigger", {
        scheduleId: "sched-rec",
        idempotencyKey: "sigterm-slot",
        prompt: "delayed-turn:5000:10:5:will-sigterm",
        cwd: workDir,
      });
      await client.close();
      host1.child.kill("SIGTERM");
      expect(await host1.exited).toEqual({ code: 0, signal: null });

      const host2 = await bootFullBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready-2.json`,
        authToken: token,
      });
      const client2 = await FullHostWireClient.connect(
        `ws://127.0.0.1:${String(host2.port)}/ws`,
        token,
      );
      const hello2 = await client2.hello();
      expect(hello2.type).toBe("hello");
      client2.subscribe("schedules");

      const afterRestartMark = client2.frames.length;
      const afterRestart = await client2.callOk("schedules", "trigger", {
        scheduleId: "sched-rec",
        idempotencyKey: "after-restart-slot",
        prompt: "delayed-turn:20:10:5:recovered-after-sigterm",
        cwd: workDir,
      });
      const afterRestartRes = recordField(afterRestart, "result");
      expect(afterRestartRes.deduplicated).toBe(false);
      const afterRestartTurnId = stringField(afterRestartRes, "turnId");
      await client2.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "schedules" &&
          f.name === "schedule:run_completed" &&
          isRecord(f.data) &&
          f.data.turnId === afterRestartTurnId,
        8000,
        afterRestartMark,
      );

      await client2.close();
      host2.child.kill("SIGTERM");
      expect(await host2.exited).toEqual({ code: 0, signal: null });
    }, 45_000);
  },
);
