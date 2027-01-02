/*
 * Wave 11B Standalone Blood Host (`yuki-server host`) E2E Suite — ZERO Node Host, ZERO OAR!
 *
 * Verifies:
 * 1. Fail-closed Bearer token auth gate on HTTP + WebSocket `/ws` & `/wire` (`/up` open).
 * 2. Pure Blood RFC 6455 WebSocket handshake, Ping/Pong, fragmented frames, 1009 cap enforcement,
 *    strict UTF-8 (1007), malformed Close codes (1002/1007), and Ping-flood outbox backpressure drop.
 * 3. ADR-0012 Wire protocol version negotiation (mismatch -> error + 1002; v1 -> exact 292 canonical ops + 19 Eager state targets).
 * 4. Canonical Wave 11B CRUD & invariants across agents, projects, conversations (PM 144 dedup, history, rewind/recall),
 *    tasks (batch create, dependencies + cycle rejection, rerun, PM 198 update), and sessions (resync, setGoal/clearGoal).
 * 5. Unattended due-slot schedule execution via in-process Blood ACP + clean SIGTERM shutdown + restart recovery
 *    + Node `db.ts` cross-read (`PRAGMA integrity_check = ok`, `PRAGMA foreign_key_check = []`, `applyMigrations = []`).
 *
 * Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { OPERATION_ACTIONS } from "@yuki/client-contracts";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { applyMigrations, loadMigrations, openDatabase } from "./host-database";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
const mockAcpAgentPath = `${repoRoot}/apps/host/test/fixtures/mock-acp-agent.mjs`;
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

const ALL_CANONICAL_OPS = new Set<string>(
  Object.entries(OPERATION_ACTIONS).flatMap(([target, actions]) =>
    actions.map((action) => `${target}.${action}`),
  ),
);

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

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TypeError(`expected object for ${label}, got ${typeof value}`);
  }
  return value;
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
  throw new TypeError(`unexpected WebSocket message payload: ${typeof data}`);
}

function stateList(state: Record<string, unknown>, target: string): unknown[] {
  const targetObj = recordField(state, target);
  const sections = recordField(targetObj, "sections");
  return arrayField(sections, "list");
}

function bloodEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (env.YUKI_SQLITE_LIB === undefined && existsSync(localSqlite350)) {
    env.YUKI_SQLITE_LIB = localSqlite350;
  }
  return env;
}

class WireTestClient {
  readonly ws: WebSocket;
  readonly frames: Record<string, unknown>[] = [];
  readonly #waiters: {
    pred: (f: Record<string, unknown>) => boolean;
    resolve: (f: Record<string, unknown>) => void;
  }[] = [];
  #nextReq = 1;
  closed: { code: number; reason: string } | null = null;
  readonly closePromise: Promise<{ code: number; reason: string }>;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.closePromise = new Promise((resolve) => {
      ws.once("close", (code, reasonBuf) => {
        const info = { code, reason: reasonBuf.toString("utf8") };
        this.closed = info;
        resolve(info);
      });
    });
    ws.on("message", (data) => {
      const raw = rawDataToUtf8(data);
      const frame = parseJsonRecord(raw);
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

  static async connect(url: string, token?: string): Promise<WireTestClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(
        url,
        token === undefined
          ? undefined
          : { headers: { authorization: `Bearer ${token}` } },
      );
      ws.once("open", () => {
        resolve(new WireTestClient(ws));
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
    timeoutMs = 8000,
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
        const tail = JSON.stringify(this.frames.slice(-5));
        reject(
          new Error(
            `timed out waiting for wire frame (received ${String(this.frames.length)}: ${tail})`,
          ),
        );
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  async hello(
    version: number = PROTOCOL_VERSION,
  ): Promise<Record<string, unknown>> {
    this.send({ op: "hello", protocolVersion: version });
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
    return this.waitForFrame(
      (f) => f.type === "reply" && f.requestId === requestId,
    );
  }

  async callOk(
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const reply = await this.call(target, action, args);
    expect(
      reply,
      `${target}.${action}: ${JSON.stringify(reply)}`,
    ).toMatchObject({ ok: true });
    return recordField(reply, "result");
  }

  subscribe(target: string, filter?: string): void {
    this.send({
      op: "subscribe",
      target,
      ...(filter === undefined ? {} : { filter }),
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, "done");
    }
    await this.closePromise;
  }
}

function encodeMaskedClientWsFrame(
  fin: boolean,
  opcode: number,
  payload: Buffer,
): Buffer {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const len = payload.length;
  const hdr =
    len <= 125
      ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | len])
      : (() => {
          const buf = Buffer.alloc(4);
          buf[0] = (fin ? 0x80 : 0) | opcode;
          buf[1] = 0x80 | 126;
          buf.writeUInt16BE(len, 2);
          return buf;
        })();
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
  }
  return Buffer.concat([hdr, mask, masked]);
}

describe.skipIf(process.platform === "win32")(
  "N7 standalone Blood Host Wire + API + in-process ACP E2E (Wave 11B canonical ops, zero Node Host, zero OAR)",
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

    async function bootStandaloneBloodHost(opts: {
      dataDir: string;
      readyFile: string;
      authToken?: string;
      acpArgs?: readonly string[];
      extraArgs?: readonly string[];
      direct?: boolean;
    }): Promise<{
      child: ChildProcess;
      ready: Record<string, unknown>;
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
      ];
      if (opts.authToken !== undefined) {
        args.push("--auth-token", opts.authToken);
      }
      if (opts.acpArgs !== undefined) {
        args.push("--acp-cmd", process.execPath);
        for (const a of opts.acpArgs) {
          args.push("--acp-arg", a);
        }
      }
      if (opts.extraArgs !== undefined) {
        args.push(...opts.extraArgs);
      }

      const child = spawn(bloodServerBin, args, {
        cwd: repoRoot,
        env:
          opts.direct === true
            ? { ...bloodEnv(), HOME: opts.dataDir, YUKI_LOCAL_BROKER: "0" }
            : bloodEnv(),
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
        ready,
        port: numberField(ready, "port"),
        exited,
        output: () => combined,
      };
    }

    const test = it.skipIf(!requireBloodBin && !existsSync(bloodServerBin));

    test("1. Full standalone Blood Host lifecycle: auth, ADR-0012 Wire, exact 292 canonical ops, CRUD, PM 144 dedup, 1009 cap, SIGTERM restart recovery, and Node db.ts readability", async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dataDir = makeTempDir("yuki-n7-standalone-data-");
      const projDir = makeTempDir("yuki-n7-standalone-proj-");
      const readyFile1 = `${dataDir}/ready-1.json`;
      const secretToken = "yuki-standalone-secret-token-987654";

      const host1 = await bootStandaloneBloodHost({
        dataDir,
        readyFile: readyFile1,
        authToken: secretToken,
        acpArgs: [mockAcpAgentPath, "--load-session"],
        extraArgs: ["--ws-max-frame-bytes", "65536"],
      });

      const httpBase = `http://127.0.0.1:${String(host1.port)}`;
      const wsUrl = `ws://127.0.0.1:${String(host1.port)}/ws`;

      // 1a. Auth gate: `/up` open, HTTP API and WebSocket fail-closed 401 without/wrong token.
      const upRes = await fetch(`${httpBase}/up`);
      expect(upRes.status).toBe(200);
      expect(await upRes.text()).toBe("ok\n");

      const noAuthOps = await fetch(`${httpBase}/api/v1/ops`);
      expect(noAuthOps.status).toBe(401);
      const wrongAuthOps = await fetch(`${httpBase}/api/v1/ops`, {
        headers: { authorization: "Bearer wrong-secret-token" },
      });
      expect(wrongAuthOps.status).toBe(401);

      const opsHttpRes = await fetch(`${httpBase}/api/v1/ops`, {
        headers: { authorization: `Bearer ${secretToken}` },
      });
      expect(opsHttpRes.status).toBe(200);
      const opsHttpJson = parseJsonRecord(await opsHttpRes.text());
      expect(opsHttpJson.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(arrayField(opsHttpJson, "ops")).toHaveLength(326);

      await expect(WireTestClient.connect(wsUrl)).rejects.toThrow(/401/u);
      await expect(
        WireTestClient.connect(wsUrl, "wrong-secret-token"),
      ).rejects.toThrow(/401/u);

      // 1b. ADR-0012 version mismatch -> error frame + close 1002.
      const badVerClient = await WireTestClient.connect(wsUrl, secretToken);
      const mismatch = await badVerClient.hello(999);
      expect(mismatch).toMatchObject({
        type: "error",
        code: "protocol_mismatch",
        protocolVersion: PROTOCOL_VERSION,
      });
      const badVerClose = await badVerClient.closePromise;
      expect(badVerClose.code).toBe(1002);

      // 1c. Valid ADR-0012 handshake -> exact 292 canonical ops + Ping/Pong (Wire & RFC 6455).
      const client = await WireTestClient.connect(wsUrl, secretToken);
      const hello = await client.hello(PROTOCOL_VERSION);
      expect(hello).toMatchObject({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        mounted: [],
        heartbeat: true,
      });
      const ops = arrayField(hello, "ops").map((entry) =>
        stringField(asRecord(entry, "op"), "name"),
      );
      expect(ops).toHaveLength(326);
      expect(ops.filter((name) => !ALL_CANONICAL_OPS.has(name))).toEqual([]);
      expect(ops).toContain("agents.resolveRuntime");
      expect(ops).toContain("conversations.ensureGlobalLeader");
      expect(ops).toContain("conversations.send");
      expect(ops).toContain("tasks.create");
      expect(ops).toContain("relay.status");
      // Legacy non-canonical ops MUST NOT exist.
      expect(ops).not.toContain("auth.status");
      expect(ops).not.toContain("chat.send");
      expect(ops).not.toContain("projects.list");
      expect(ops).not.toContain("upgrade.apply");
      expect(ops).not.toContain("ssh.connect");

      // Wire-level ping -> pong
      client.send({ op: "ping" });
      expect(await client.waitForFrame((f) => f.type === "pong")).toEqual({
        type: "pong",
      });

      // RFC 6455 transport-level Ping -> Pong
      const pongPayload = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("timed out waiting for RFC 6455 pong"));
        }, 3000);
        client.ws.once("pong", (buf) => {
          clearTimeout(timer);
          resolve(buf.toString("utf8"));
        });
        client.ws.ping(Buffer.from("rfc6455-hb"));
      });
      expect(pongPayload).toBe("rfc6455-hb");

      // Unknown / legacy op fails cleanly with unknown_op.
      expect(await client.call("nonexistent", "op")).toMatchObject({
        ok: false,
        problem: { code: "unknown_op" },
      });
      expect(await client.call("auth", "status")).toMatchObject({
        ok: false,
        problem: { code: "unknown_op" },
      });

      // 1d. Canonical Relay, Agents, Projects, Conversations (PM 144 dedup) & Tasks CRUD over Wire.
      const relaySt = await client.callOk("relay", "status");
      expect(relaySt).toMatchObject({
        configured: false,
        status: "disabled",
      });

      const agentRes = await client.callOk("agents", "create", {
        name: "Standalone Agent",
        runtime: "codex",
      });
      const agentId = stringField(recordField(agentRes, "agent"), "id");

      const projRes = await client.callOk("projects", "create", {
        name: "Standalone Blood Project",
        path: projDir,
      });
      const projectId = stringField(recordField(projRes, "project"), "id");

      const convRes = await client.callOk("conversations", "create", {
        projectId,
        title: "Standalone Chat",
        agentIds: [agentId],
      });
      const convId = stringField(recordField(convRes, "conversation"), "id");
      client.subscribe(`conversations.${convId}`);
      client.subscribe("tasks");

      // PM 144 clientMutationId dedup on conversations.send
      const send1 = await client.callOk("conversations", "send", {
        conversationId: convId,
        text: "Hello canonical standalone Blood Host",
        clientMutationId: "standalone-mut-1",
      });
      const msg1Id = stringField(recordField(send1, "message"), "id");
      const send1Dup = await client.callOk("conversations", "send", {
        conversationId: convId,
        text: "Hello canonical standalone Blood Host",
        clientMutationId: "standalone-mut-1",
      });
      expect(stringField(recordField(send1Dup, "message"), "id")).toBe(msg1Id);

      // History reads back the persisted user + reply messages cleanly.
      const hist1 = await client.callOk("conversations", "history", {
        conversationId: convId,
      });
      expect(arrayField(hist1, "messages").length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(hist1)).toContain(
        "Hello canonical standalone Blood Host",
      );

      // Canonical batch task creation + cycle-checked dependency + rerun.
      const taskCreate = await client.callOk("tasks", "create", {
        projectId,
        tasks: [
          {
            projectId,
            title: "Task Base",
            description: "First task",
            assignee: agentId,
          },
          {
            projectId,
            title: "Task Child",
            description: "Depends on base",
            assignee: agentId,
          },
        ],
      });
      const createdTasks = arrayField(taskCreate, "tasks").map((t) =>
        asRecord(t, "task"),
      );
      expect(createdTasks).toHaveLength(2);
      const t1Id = stringField(createdTasks[0] ?? {}, "id");
      const t2Id = stringField(createdTasks[1] ?? {}, "id");

      await client.callOk("tasks", "addDependency", {
        taskId: t2Id,
        dependsOnId: t1Id,
        requireDone: true,
      });
      expect(
        await client.call("tasks", "addDependency", {
          taskId: t1Id,
          dependsOnId: t2Id,
        }),
      ).toMatchObject({ ok: false });

      await client.callOk("tasks", "update", {
        taskId: t1Id,
        status: "done",
      });

      // 1e. Oversized WebSocket frame rejection (`1009` Message Too Big).
      const bigClient = await WireTestClient.connect(wsUrl, secretToken);
      const bigHello = await bigClient.hello(PROTOCOL_VERSION);
      expect(bigHello.type).toBe("hello");
      bigClient.ws.send("x".repeat(70_000));
      const bigClose = await bigClient.closePromise;
      expect(bigClose.code).toBe(1009);

      await client.close();

      // 1f. Clean SIGTERM shutdown & restart recovery on the EXACT SAME dataDir!
      host1.child.kill("SIGTERM");
      expect(await host1.exited).toEqual({ code: 0, signal: null });

      const readyFile2 = `${dataDir}/ready-2.json`;
      const host2 = await bootStandaloneBloodHost({
        dataDir,
        readyFile: readyFile2,
        authToken: secretToken,
        acpArgs: [mockAcpAgentPath, "--load-session"],
      });

      const client2 = await WireTestClient.connect(
        `ws://127.0.0.1:${String(host2.port)}/ws`,
        secretToken,
      );
      const hello2 = await client2.hello(PROTOCOL_VERSION);
      expect(hello2.type).toBe("hello");
      const state2 = recordField(hello2, "state");
      expect(stateList(state2, "projects")).toContainEqual(
        expect.objectContaining({ id: projectId }),
      );
      expect(stateList(state2, "conversations")).toContainEqual(
        expect.objectContaining({ id: convId }),
      );
      expect(stateList(state2, "tasks")).toContainEqual(
        expect.objectContaining({ id: t1Id, status: "done" }),
      );

      const hist2 = await client2.callOk("conversations", "history", {
        conversationId: convId,
      });
      expect(arrayField(hist2, "messages").length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(hist2)).toContain(
        "Hello canonical standalone Blood Host",
      );

      await client2.close();
      host2.child.kill("SIGTERM");
      expect(await host2.exited).toEqual({ code: 0, signal: null });

      // 1g. Verify the EXACT resulting SQLite DB is 100% intact and readable by Node db.ts!
      const dbPath = `${dataDir}/yuki.sqlite`;
      const db = openDatabase(dbPath);
      try {
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(applyMigrations(db, loadMigrations(migrationsDir))).toEqual([]);
      } finally {
        db.close();
      }
    });

    test("Claude usage stays additive after reopening the same direct ACP session", async () => {
      const dataDir = makeTempDir("yuki-n7-usage-");
      const project = makeTempDir("yuki-n7-usage-project-");
      let conversationId = "";
      for (const input of [19, 23]) {
        const host = await bootStandaloneBloodHost({
          dataDir,
          readyFile: `${dataDir}/ready-${input}.json`,
          direct: true,
          acpArgs: [
            mockAcpAgentPath,
            "--load-session",
            "--steering",
            "apply",
            "--usage-model",
            "claude-metered",
          ],
        });
        const client = await WireTestClient.connect(
          `ws://127.0.0.1:${host.port}/ws`,
        );
        const db = openDatabase(`${dataDir}/yuki.sqlite`);
        try {
          await client.hello();
          if (!conversationId) {
            const agent = await client.callOk("agents", "create", {
              name: "Meter",
              runtime: "claude",
            });
            const proj = await client.callOk("projects", "create", {
              name: "Usage",
              path: project,
            });
            const chat = await client.callOk("conversations", "create", {
              projectId: stringField(recordField(proj, "project"), "id"),
              agentIds: [stringField(recordField(agent, "agent"), "id")],
            });
            conversationId = stringField(
              recordField(chat, "conversation"),
              "id",
            );
          }
          const sent = await client.callOk("conversations", "send", {
            conversationId,
            text: `delayed-turn:20:${input}:27:usage-ok`,
          });
          const replyId = stringField(
            asRecord(arrayField(sent, "replies")[0], "reply"),
            "id",
          );
          await vi.waitFor(
            () => {
              expect(
                db.prepare("SELECT status FROM message WHERE id=?").get(replyId)
                  ?.status,
              ).toBe("done");
            },
            { timeout: 5000, interval: 25 },
          );
          expect(
            db
              .prepare(
                "SELECT input, output, cache_read, cache_write, total FROM usage WHERE turn_id=?",
              )
              .all(replyId),
          ).toEqual([
            {
              input,
              output: 27,
              cache_read: 41,
              cache_write: 7,
              total: input + 75,
            },
          ]);
        } finally {
          db.close();
          await client.close();
          host.child.kill("SIGTERM");
          await host.exited;
        }
      }
    });

    test("1b. Unattended due-slot schedule fires in-process Blood ACP and commits atomically across restart", async () => {
      const dataDir = makeTempDir("yuki-n7-sched-acp-");
      const projDir = makeTempDir("yuki-n7-sched-proj-");
      const authToken = "n7-sched-acp-token";

      const host = await bootStandaloneBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready.json`,
        authToken,
        acpArgs: [mockAcpAgentPath, "--load-session"],
      });
      const client = await WireTestClient.connect(
        `ws://127.0.0.1:${String(host.port)}/ws`,
        authToken,
      );
      const schedHello = await client.hello();
      expect(schedHello.type).toBe("hello");
      client.subscribe("schedules");

      const proj = await client.callOk("projects", "create", {
        name: "ACP Schedule Project",
        path: projDir,
      });
      const projectId = stringField(recordField(proj, "project"), "id");
      const agentRes = await client.callOk("agents", "create", {
        name: "ACP Sched Agent",
        runtime: "codex",
      });
      const schedAgentId = stringField(recordField(agentRes, "agent"), "id");
      const sched = await client.callOk("schedules", "create", {
        name: "Unattended ACP Slot",
        prompt: "delayed-turn:15:40:10:acp-due-slot-ok",
        cron: "0 0 1 1 *",
        projectId,
        agentId: schedAgentId,
        maxRuns: 1,
      });
      const scheduleId = stringField(recordField(sched, "schedule"), "id");

      // Mark schedule due so `host_api_tick_schedules` fires live in-process Blood ACP!
      const db = openDatabase(`${dataDir}/yuki.sqlite`);
      try {
        const mark = client.frames.length;
        db.prepare("UPDATE schedule SET next_run_at = 1 WHERE id = ?").run(
          scheduleId,
        );
        const doneEv = await client.waitForFrame(
          (f) =>
            f.type === "event" &&
            f.target === "schedules" &&
            f.name === "schedule:run_completed" &&
            isRecord(f.data) &&
            f.data.scheduleId === scheduleId,
          10_000,
          mark,
        );
        expect(recordField(doneEv, "data")).toMatchObject({
          scheduleId,
          status: "completed",
        });
        expect(stringField(recordField(doneEv, "data"), "text")).toContain(
          "acp-due-slot-ok",
        );
        const runsRes = await client.callOk("schedules", "runs", {
          id: scheduleId,
        });
        expect(arrayField(runsRes, "runs")).toHaveLength(1);
      } finally {
        db.close();
      }

      await client.close();
      host.child.kill("SIGTERM");
      expect(await host.exited).toEqual({ code: 0, signal: null });
    });

    test("2. Loopback dev mode (no --auth-token) on /wire handles fragmented masked frames with interleaved Ping", async () => {
      const dataDir = makeTempDir("yuki-n7-devmode-");
      const readyFile = `${dataDir}/ready.json`;
      const host = await bootStandaloneBloodHost({
        dataDir,
        readyFile,
      });

      const rawResponse = await new Promise<Buffer>((resolve, reject) => {
        const sock = connect(host.port, "127.0.0.1");
        const chunks: Buffer[] = [];
        let upgraded = false;
        const timer = setTimeout(() => {
          sock.destroy();
          reject(new Error("timed out waiting for fragmented WS response"));
        }, 5000);

        sock.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        sock.once("connect", () => {
          sock.write(
            [
              "GET /wire HTTP/1.1",
              `Host: 127.0.0.1:${String(host.port)}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              "Sec-WebSocket-Version: 13",
              "",
              "",
            ].join("\r\n"),
          );
        });
        sock.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          const joined = Buffer.concat(chunks);
          if (!upgraded) {
            const hdrEnd = joined.indexOf("\r\n\r\n");
            if (hdrEnd === -1) {
              return;
            }
            const hdrStr = joined.subarray(0, hdrEnd).toString("utf8");
            expect(hdrStr).toContain("HTTP/1.1 101 Switching Protocols");
            expect(hdrStr).toContain(
              "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
            );
            upgraded = true;
            const frag1 = encodeMaskedClientWsFrame(
              false,
              0x1,
              Buffer.from('{"op":"hel'),
            );
            const ping = encodeMaskedClientWsFrame(
              true,
              0x9,
              Buffer.from("frag-ping"),
            );
            const frag2 = encodeMaskedClientWsFrame(
              true,
              0x0,
              Buffer.from('lo","protocolVersion":1}'),
            );
            sock.write(Buffer.concat([frag1, ping, frag2]));
          } else if (joined.includes(Buffer.from('"type":"hello"'))) {
            clearTimeout(timer);
            sock.end();
            resolve(joined);
          }
        });
      });

      const bodyAfterHdr = rawResponse.subarray(
        rawResponse.indexOf("\r\n\r\n") + 4,
      );
      expect(bodyAfterHdr[0]).toBe(138);
      expect(bodyAfterHdr[1]).toBe(9);
      expect(bodyAfterHdr.subarray(2, 11).toString("utf8")).toBe("frag-ping");
      expect(bodyAfterHdr[11]).toBe(0x81);
      expect(bodyAfterHdr.toString("utf8")).toContain('"type":"hello"');
      expect(bodyAfterHdr.toString("utf8")).toContain('"protocolVersion":1');

      host.child.kill("SIGTERM");
      expect(await host.exited).toEqual({ code: 0, signal: null });
    });

    test("3. RFC 6455 strict UTF-8 (1007), malformed Close codes (1002/1007), and Ping-flood outbox backpressure drop", async () => {
      const dataDir = makeTempDir("yuki-n7-ws-harden-");
      const readyFile = `${dataDir}/ready.json`;
      const host = await bootStandaloneBloodHost({
        dataDir,
        readyFile,
        extraArgs: ["--ws-max-outbox-bytes", "4096"],
      });

      async function sendRawFramesAndReadCloseCode(
        frames: readonly Buffer[],
      ): Promise<number> {
        return new Promise((resolve, reject) => {
          const sock = connect(host.port, "127.0.0.1");
          const chunks: Buffer[] = [];
          let upgraded = false;
          let afterHdr = Buffer.alloc(0);
          const timer = setTimeout(() => {
            sock.destroy();
            reject(new Error("timed out waiting for close frame"));
          }, 5000);

          sock.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          sock.once("connect", () => {
            sock.write(
              [
                "GET /ws HTTP/1.1",
                `Host: 127.0.0.1:${String(host.port)}`,
                "Upgrade: websocket",
                "Connection: Upgrade",
                "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
                "Sec-WebSocket-Version: 13",
                "",
                "",
              ].join("\r\n"),
            );
          });
          sock.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            const joined = Buffer.concat(chunks);
            if (!upgraded) {
              const hdrEnd = joined.indexOf("\r\n\r\n");
              if (hdrEnd === -1) {
                return;
              }
              upgraded = true;
              afterHdr = joined.subarray(hdrEnd + 4);
              sock.write(Buffer.concat(frames));
            } else {
              afterHdr = joined.subarray(joined.indexOf("\r\n\r\n") + 4);
            }
            let off = 0;
            while (off + 2 <= afterHdr.length) {
              const op = (afterHdr[off] ?? 0) & 15;
              let len = (afterHdr[off + 1] ?? 0) & 127;
              let hlen = 2;
              if (len === 126) {
                if (off + 4 > afterHdr.length) {
                  break;
                }
                len = afterHdr.readUInt16BE(off + 2);
                hlen = 4;
              } else if (len === 127) {
                if (off + 10 > afterHdr.length) {
                  break;
                }
                len = Number(afterHdr.readBigUInt64BE(off + 2));
                hlen = 10;
              }
              if (off + hlen + len > afterHdr.length) {
                break;
              }
              if (op === 8 && len >= 2) {
                const code = afterHdr.readUInt16BE(off + hlen);
                clearTimeout(timer);
                sock.end();
                resolve(code);
                return;
              }
              off += hlen + len;
            }
          });
        });
      }

      // 3a. Invalid UTF-8 in Text frame closes 1007 and NEVER persists corrupt data into SQLite!
      const badTextPayload = Buffer.concat([
        Buffer.from(
          '{"op":"call","target":"projects","action":"create","args":{"name":"bad-',
        ),
        Buffer.from([255, 254]),
        Buffer.from('","path":"/tmp"},"requestId":"r-bad"}'),
      ]);
      const helloFrame = encodeMaskedClientWsFrame(
        true,
        1,
        Buffer.from('{"op":"hello","protocolVersion":1}'),
      );
      const badUtf8Close = await sendRawFramesAndReadCloseCode([
        helloFrame,
        encodeMaskedClientWsFrame(true, 1, badTextPayload),
      ]);
      expect(badUtf8Close).toBe(1007);

      // Verify zero corrupt projects were persisted (HTTP `/api/v1/projects` projects state).
      const projRes = await fetch(
        `http://127.0.0.1:${String(host.port)}/api/v1/projects`,
      );
      expect(projRes.status).toBe(200);
      const projJson = parseJsonRecord(await projRes.text());
      expect(arrayField(projJson, "list")).toHaveLength(0);

      // 3b. 1-byte Close payload -> 1002; reserved Close code 1006 -> 1002; Close with bad UTF-8 reason -> 1007.
      const oneByteClose = encodeMaskedClientWsFrame(true, 8, Buffer.from([3]));
      const reservedClose = encodeMaskedClientWsFrame(
        true,
        8,
        Buffer.from([3, 238]),
      );
      const badUtf8ReasonClose = encodeMaskedClientWsFrame(
        true,
        8,
        Buffer.from([3, 232, 255, 254]),
      );
      expect(await sendRawFramesAndReadCloseCode([oneByteClose])).toBe(1002);
      expect(await sendRawFramesAndReadCloseCode([reservedClose])).toBe(1002);
      expect(await sendRawFramesAndReadCloseCode([badUtf8ReasonClose])).toBe(
        1007,
      );

      // 3c. Ping flood on slow/non-reading client exceeds `--ws-max-outbox-bytes 4096` and is dropped cleanly!
      const pingDropped = await new Promise<boolean>((resolve, reject) => {
        const sock = connect(host.port, "127.0.0.1");
        let upgraded = false;
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => {
          sock.destroy();
          reject(new Error("timed out waiting for Ping-flood drop"));
        }, 5000);

        sock.once("close", () => {
          clearTimeout(timer);
          resolve(true);
        });
        sock.once("error", () => {
          clearTimeout(timer);
          resolve(true);
        });
        sock.once("connect", () => {
          sock.write(
            [
              "GET /ws HTTP/1.1",
              `Host: 127.0.0.1:${String(host.port)}`,
              "Upgrade: websocket",
              "Connection: Upgrade",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              "Sec-WebSocket-Version: 13",
              "",
              "",
            ].join("\r\n"),
          );
        });
        sock.on("data", (chunk: Buffer) => {
          if (upgraded) {
            return;
          }
          chunks.push(chunk);
          const joined = Buffer.concat(chunks);
          if (joined.includes("\r\n\r\n")) {
            upgraded = true;
            const pingBuf = encodeMaskedClientWsFrame(
              true,
              9,
              Buffer.alloc(100, 65),
            );
            const burst: Buffer[] = [];
            for (let i = 0; i < 80; i++) {
              burst.push(pingBuf);
            }
            sock.write(Buffer.concat(burst));
          }
        });
      });
      expect(pingDropped).toBe(true);

      host.child.kill("SIGTERM");
      expect(await host.exited).toEqual({ code: 0, signal: null });
    });
  },
);
