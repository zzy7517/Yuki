/*
 * Wave 5 Track 6 (w5-n7-host-wire-api):
 * Standalone Blood Host (`yuki-server host`) E2E Suite — ZERO Node Host, ZERO `@botiverse/oar`!
 *
 * Verifies:
 * 1. Fail-closed Bearer token auth gate on HTTP + WebSocket `/ws` & `/wire` (`/up` open).
 * 2. Pure Blood RFC 6455 WebSocket handshake, Ping/Pong, fragmented frames, 1009 cap enforcement.
 * 3. ADR-0012 Wire protocol version negotiation (mismatch -> error + 1002; v1 -> honest `hello.ops` + eager `state`).
 * 4. Full CRUD (devices/projects/conversations/sessions/tasks) over 84-migration `yuki.sqlite`.
 * 5. Live in-process Blood `SessionEngine` + Blood `AcpClient`:
 *    - Turn 1: interactive tool approval -> file created once in temp dir + usage + atomic SQLite commit.
 *    - Turn 2: interactive tool denial -> file NOT created + atomic SQLite commit.
 *    - Turn 3: mid-turn cancel -> 0 orphan ACP child/grandchild processes, 0 dangling approvals.
 *    - Task create + run + complete via Blood ACP -> `task_run` + `task` + `usage_turn` committed.
 * 6. Clean `SIGTERM` shutdown + restart recovery reading back exact persisted history + usage,
 *    and verifying Node `db.ts` + `SessionStore` reads the exact 84-migration DB with
 *    `PRAGMA integrity_check = ok` and `PRAGMA foreign_key_check = []`.
 *
 * Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { Store } from "@yuki/host-core/store";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { SessionStore } from "../src/sessions/store";
import { PriceCatalog } from "../src/usage/pricing";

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

function stateSectionItems(
  state: Record<string, unknown>,
  target: string,
): unknown[] {
  const targetObj = recordField(state, target);
  const sections = recordField(targetObj, "sections");
  return arrayField(sections, "items");
}

function arrayField(obj: Record<string, unknown>, key: string): unknown[] {
  const v = obj[key];
  if (!Array.isArray(v)) {
    throw new TypeError(`expected array field '${key}', got ${typeof v}`);
  }
  return v;
}

function bloodEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (env.YUKI_SQLITE_LIB === undefined && existsSync(localSqlite350)) {
    env.YUKI_SQLITE_LIB = localSqlite350;
  }
  return env;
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
  "N7 standalone Blood Host Wire + API + in-process SessionEngine/ACP E2E (zero Node Host, zero OAR)",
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
        ready,
        port: numberField(ready, "port"),
        exited,
        output: () => combined,
      };
    }

    const test = it.skipIf(!requireBloodBin && !existsSync(bloodServerBin));

    async function openChat(
      dataDir: string,
      boot = 1,
    ): Promise<{
      client: WireTestClient;
      stop: () => Promise<void>;
    }> {
      const authToken = "n7-private-loopback-fixture-token";
      const host = await bootStandaloneBloodHost({
        dataDir,
        readyFile: `${dataDir}/ready-${String(boot)}.json`,
        authToken,
        acpArgs: [
          mockAcpAgentPath,
          "--unique-session",
          "--load-session",
          "--context-file",
          `${dataDir}/context.json`,
        ],
      });
      const client = await WireTestClient.connect(
        `ws://127.0.0.1:${String(host.port)}/ws`,
        authToken,
      );
      expect(await client.hello()).toMatchObject({ type: "hello" });
      client.subscribe("conversations.a");
      client.subscribe("tasks");
      if (boot === 1) {
        expect(
          await client.call("projects", "create", {
            id: "p",
            name: "project",
          }),
        ).toMatchObject({ ok: true });
        for (const id of ["a", "b"]) {
          expect(
            await client.call("conversations", "create", {
              id,
              projectId: "p",
              name: id,
            }),
          ).toMatchObject({ ok: true });
        }
      }
      return {
        client,
        stop: async () => {
          await client.close();
          host.child.kill("SIGTERM");
          expect(await host.exited).toEqual({ code: 0, signal: null });
        },
      };
    }

    async function turnEnded(
      client: WireTestClient,
      turnId: string,
    ): Promise<Record<string, unknown>> {
      const event = await client.waitForFrame(
        (f) =>
          f.name === "chat:turn_ended" &&
          isRecord(f.data) &&
          f.data.turnId === turnId,
      );
      return recordField(event, "data");
    }

    test("session ownership conflicts leave chats, tasks and agents untouched", async () => {
      const dir = makeTempDir("n7-owner-");
      const { client, stop } = await openChat(dir);
      const send = { conversationId: "a", text: "first", cwd: dir };
      const first = recordField(
        await client.call("chat", "send", send),
        "result",
      );
      const sessionId = stringField(first, "sessionId");
      await turnEnded(client, stringField(first, "turnId"));
      expect(
        await client.call("tasks", "create", {
          id: "t",
          projectId: "p",
          title: "task",
        }),
      ).toMatchObject({ ok: true });
      const db = openDatabase(`${dir}/yuki.sqlite`);
      try {
        const snapshot = (): unknown[] =>
          [
            "agent",
            "session",
            "session_entry",
            "message",
            "usage",
            "task",
            "task_run",
          ].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
        const before = snapshot();
        const conflict = { ok: false, problem: { code: "session_conflict" } };
        expect(
          await client.call("chat", "send", {
            ...send,
            conversationId: "b",
            sessionId,
          }),
        ).toMatchObject(conflict);
        expect(
          await client.call("chat", "send", { ...send, sessionId: "other" }),
        ).toMatchObject(conflict);
        expect(
          await client.call("chat", "send", { ...send, agentId: "other" }),
        ).toMatchObject(conflict);
        expect(
          await client.call("tasks", "run", { taskId: "t", sessionId }),
        ).toMatchObject(conflict);
        expect(snapshot()).toEqual(before);
      } finally {
        db.close();
      }
      await stop();
    });

    test("a rolled-back tool turn retries only SQLite before accepting more input", async () => {
      const dir = makeTempDir("n7-commit-");
      const { client, stop } = await openChat(dir);
      const db = openDatabase(`${dir}/yuki.sqlite`);
      try {
        const send = {
          conversationId: "a",
          cwd: dir,
          text: "delayed-turn:10:100:20:next",
        };
        const first = recordField(
          await client.call("chat", "send", send),
          "result",
        );
        const sessionId = stringField(first, "sessionId");
        await turnEnded(client, stringField(first, "turnId"));
        db.exec(
          "CREATE TRIGGER fail_commit BEFORE INSERT ON usage BEGIN SELECT RAISE(ABORT,'rollback fixture'); END",
        );
        const tool = {
          ...send,
          text: "usage-tool:once.txt:200:40",
          turnId: "write-once",
        };
        expect(await client.call("chat", "send", tool)).toMatchObject({
          ok: true,
        });
        const permission = recordField(
          await client.waitForFrame((f) => f.name === "permission:request"),
          "data",
        );
        expect(
          await client.call("chat", "approve", {
            sessionId,
            turnId: tool.turnId,
            requestId: permission.requestId,
            decision: "allow_once",
          }),
        ).toMatchObject({ ok: true });
        const failed = await turnEnded(client, tool.turnId);
        expect(failed).toMatchObject({
          committed: false,
          chargedInput: 100,
          chargedOutput: 20,
        });
        expect(readFileSync(`${dir}/once.txt`, "utf8")).toBe(
          "approved:once.txt\n",
        );
        expect(await client.call("chat", "send", send)).toMatchObject({
          ok: false,
          problem: { code: "commit_pending" },
        });
        expect(
          await client.call("chat", "cancel", { sessionId }),
        ).toMatchObject({ ok: false, problem: { code: "commit_pending" } });
        const state = db.prepare(
          "SELECT remote_seq,usage_seq,last_seq,charged_usage FROM session",
        );
        expect(state.get()).toMatchObject({
          remote_seq: 1,
          usage_seq: 1,
          last_seq: 2,
        });
        db.exec("DROP TRIGGER fail_commit");
        const next = recordField(
          await client.call("chat", "send", send),
          "result",
        );
        expect(
          await turnEnded(client, stringField(next, "turnId")),
        ).toMatchObject({ committed: true, remoteSeq: 3 });
        expect(await client.call("chat", "send", tool)).toMatchObject({
          ok: false,
          problem: { code: "turn_already_committed" },
        });
        expect(
          client.frames.filter((f) => f.name === "tool:started"),
        ).toHaveLength(1);
        expect(state.get()).toEqual({
          remote_seq: 3,
          usage_seq: 3,
          last_seq: 6,
          charged_usage: JSON.stringify({ root: { input: 400, output: 80 } }),
        });
        expect(
          db
            .prepare(
              "SELECT COUNT(*) AS n,SUM(input) AS i,SUM(output) AS o FROM usage",
            )
            .get(),
        ).toEqual({ n: 3, i: 400, o: 80 });
        expect(
          db.prepare("SELECT text FROM message WHERE seq=4").get(),
        ).toEqual({ text: failed.text });
      } finally {
        db.close();
      }
      await stop();
    });

    test("restart loads the original ACP context and refuses a runtime without load", async () => {
      const dir = makeTempDir("n7-resume-");
      const first = await openChat(dir);
      const send = { conversationId: "a", cwd: dir, text: "violet" };
      const original = recordField(
        await first.client.call("chat", "send", send),
        "result",
      );
      await turnEnded(first.client, stringField(original, "turnId"));
      await first.stop();
      const { client, stop } = await openChat(dir, 2);
      expect(
        await client.call("chat", "send", {
          ...send,
          text: "must fail",
          acpCmd: process.execPath,
          acpArgs: [mockAcpAgentPath, "--unique-session"],
        }),
      ).toMatchObject({ ok: false, problem: { code: "resume_failed" } });
      const resumed = recordField(
        await client.call("chat", "send", { ...send, text: "recall" }),
        "result",
      );
      expect(resumed).toMatchObject({
        sessionId: original.sessionId,
        nativeId: original.nativeId,
      });
      expect(
        await turnEnded(client, stringField(resumed, "turnId")),
      ).toMatchObject({
        text: "echo:recall loaded:violet",
        committed: true,
        remoteSeq: 2,
      });
      await stop();
    });

    test("1. Full standalone Blood Host lifecycle: auth, ADR-0012 Wire, honest hello.ops, chat approve/deny/cancel, task run, 1009 cap, SIGTERM restart recovery, and Node db.ts readability", async () => {
      expect(existsSync(bloodServerBin)).toBe(true);
      const dataDir = makeTempDir("yuki-n7-standalone-data-");
      const workDir = makeTempDir("yuki-n7-standalone-work-");
      const readyFile1 = `${dataDir}/ready-1.json`;
      const secretToken = "yuki-standalone-secret-token-987654";

      // Boot ONLY compiled Blood `yuki-server host` (ZERO Node Host, ZERO OAR!).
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

      // WebSocket rejected with 401 on missing and wrong token.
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
      const badClose = await badVerClient.closePromise;
      expect(badClose.code).toBe(1002);

      // 1c. Valid ADR-0012 handshake -> honest `hello.ops` + Ping/Pong (both Wire & RFC 6455).
      const client = await WireTestClient.connect(wsUrl, secretToken);
      const hello = await client.hello(PROTOCOL_VERSION);
      expect(hello).toMatchObject({
        type: "hello",
        protocolVersion: PROTOCOL_VERSION,
        mounted: [],
        heartbeat: true,
      });
      const ops = arrayField(hello, "ops").map((entry) => {
        if (!isRecord(entry)) {
          throw new TypeError("op descriptor must be object");
        }
        return stringField(entry, "name");
      });
      expect(ops).toContain("auth.status");
      expect(ops).toContain("devices.register");
      expect(ops).toContain("projects.create");
      expect(ops).toContain("projects.list");
      expect(ops).toContain("conversations.create");
      expect(ops).toContain("conversations.list");
      expect(ops).toContain("conversations.history");
      expect(ops).toContain("chat.send");
      expect(ops).toContain("chat.approve");
      expect(ops).toContain("chat.cancel");
      expect(ops).toContain("tasks.create");
      expect(ops).toContain("tasks.run");
      expect(ops).toContain("tasks.complete");
      // Honest hello.ops MUST NOT advertise unimplemented Node-only ops.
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

      // Unknown op fails cleanly with unknown_op.
      const unknownReply = await client.call("nonexistent", "op");
      expect(unknownReply).toMatchObject({
        ok: false,
        problem: { code: "unknown_op" },
      });

      // 1d. Devices, Projects & Conversations CRUD over Wire.
      const authRes = await client.call("auth", "status");
      expect(authRes).toMatchObject({
        ok: true,
        result: {
          authenticated: true,
          authRequired: true,
          engine: "blood",
          protocolVersion: PROTOCOL_VERSION,
        },
      });

      const devReg = await client.call("devices", "register", {
        id: "dev-1",
        name: "Test Device",
        pubKey: "ed25519-pub-1",
      });
      expect(devReg.ok).toBe(true);
      const devList = await client.call("devices", "list");
      expect(
        arrayField(recordField(devList, "result"), "devices"),
      ).toHaveLength(1);

      const projReply = await client.call("projects", "create", {
        id: "proj-standalone",
        name: "Standalone Blood Project",
      });
      expect(projReply).toMatchObject({
        ok: true,
        result: { id: "proj-standalone", name: "Standalone Blood Project" },
      });

      const convReply = await client.call("conversations", "create", {
        id: "conv-standalone",
        projectId: "proj-standalone",
        name: "Standalone Chat",
      });
      expect(convReply).toMatchObject({
        ok: true,
        result: {
          id: "conv-standalone",
          projectId: "proj-standalone",
          name: "Standalone Chat",
        },
      });

      client.subscribe("conversations.conv-standalone");
      client.subscribe("tasks");

      // 1e. Turn 1: Approved tool call creates file once in temp dir + commits usage atomically!
      const turn1Mark = client.frames.length;
      const send1 = await client.call("chat", "send", {
        conversationId: "conv-standalone",
        text: "usage-tool:approved.txt:420:80",
        cwd: workDir,
      });
      expect(send1.ok).toBe(true);
      const send1Result = recordField(send1, "result");
      const sessionId = stringField(send1Result, "sessionId");
      const turn1Id = stringField(send1Result, "turnId");

      const perm1Ev = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-standalone" &&
          f.name === "permission:request",
        8000,
        turn1Mark,
      );
      const perm1Data = recordField(perm1Ev, "data");
      const req1Id = stringField(perm1Data, "requestId");
      expect(stringField(perm1Data, "turnId")).toBe(turn1Id);

      // Stale/wrong-turn approval MUST be rejected before touching ACP!
      const staleApprove = await client.call("chat", "approve", {
        sessionId,
        turnId: "wrong-turn-id",
        requestId: req1Id,
        decision: "allow_once",
      });
      expect(staleApprove).toMatchObject({
        ok: false,
        problem: { code: "stale_approval" },
      });

      // Invalid decision MUST return error WITHOUT consuming the pending approval!
      const bogusApprove = await client.call("chat", "approve", {
        sessionId,
        turnId: turn1Id,
        requestId: req1Id,
        decision: "bogus_invalid_decision",
      });
      expect(bogusApprove).toMatchObject({
        ok: false,
        problem: { code: "unsupported" },
      });

      // Immediate retry with valid decision MUST succeed and complete Turn 1!
      const approve1 = await client.call("chat", "approve", {
        sessionId,
        turnId: turn1Id,
        requestId: req1Id,
        decision: "allow_once",
      });
      expect(approve1).toMatchObject({
        ok: true,
        result: { ok: true, sessionId, turnId: turn1Id, requestId: req1Id },
      });

      const turn1Done = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-standalone" &&
          f.name === "chat:turn_ended",
        8000,
        turn1Mark,
      );
      const turn1DoneData = recordField(turn1Done, "data");
      expect(turn1DoneData).toMatchObject({
        sessionId,
        turnId: turn1Id,
        status: "completed",
        committed: true,
        input: 420,
        output: 80,
      });
      expect(stringField(turn1DoneData, "text")).toContain(
        "created:approved.txt",
      );
      expect(existsSync(`${workDir}/approved.txt`)).toBe(true);
      expect(readFileSync(`${workDir}/approved.txt`, "utf8")).toBe(
        "approved:approved.txt\n",
      );

      // 1f. Turn 2: Denied tool call MUST NOT write file!
      const turn2Mark = client.frames.length;
      const send2 = await client.call("chat", "send", {
        conversationId: "conv-standalone",
        text: "usage-tool:denied.txt:150:30",
        cwd: workDir,
      });
      expect(send2.ok).toBe(true);
      const turn2Id = stringField(recordField(send2, "result"), "turnId");

      const perm2Ev = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-standalone" &&
          f.name === "permission:request",
        8000,
        turn2Mark,
      );
      const req2Id = stringField(recordField(perm2Ev, "data"), "requestId");

      const deny2 = await client.call("chat", "approve", {
        sessionId,
        turnId: turn2Id,
        requestId: req2Id,
        decision: "reject_once",
      });
      expect(deny2.ok).toBe(true);

      const turn2Done = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-standalone" &&
          f.name === "chat:turn_ended",
        8000,
        turn2Mark,
      );
      const turn2DoneData = recordField(turn2Done, "data");
      expect(turn2DoneData).toMatchObject({
        sessionId,
        turnId: turn2Id,
        status: "completed",
        committed: true,
      });
      expect(stringField(turn2DoneData, "text")).toContain("denied:denied.txt");
      expect(existsSync(`${workDir}/denied.txt`)).toBe(false);

      // 1g. Turn 3: Mid-turn cancel -> 0 orphan child/grandchild processes, 0 dangling approvals!
      const grandchildPidFile = `${workDir}/grandchild.pid`;
      const turn3Mark = client.frames.length;
      const send3 = await client.call("chat", "send", {
        conversationId: "conv-standalone",
        text: `slow-subchild:${grandchildPidFile}`,
        cwd: workDir,
      });
      expect(send3.ok).toBe(true);
      const send3Result = recordField(send3, "result");
      const turn3Id = stringField(send3Result, "turnId");
      const acpChildPid = numberField(send3Result, "childPid");

      const perm3Ev = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-standalone" &&
          f.name === "permission:request",
        8000,
        turn3Mark,
      );
      const req3Id = stringField(recordField(perm3Ev, "data"), "requestId");

      await vi.waitFor(
        () => {
          expect(existsSync(grandchildPidFile)).toBe(true);
        },
        { timeout: 5000, interval: 25 },
      );
      const grandchildPid = Number(
        readFileSync(grandchildPidFile, "utf8").trim(),
      );
      expect(grandchildPid).toBeGreaterThan(0);
      expect(isPidAlive(acpChildPid)).toBe(true);
      expect(isPidAlive(grandchildPid)).toBe(true);

      const cancelReply = await client.call("chat", "cancel", { sessionId });
      expect(cancelReply.ok).toBe(true);
      expect(recordField(cancelReply, "result")).toMatchObject({
        sessionId,
        status: "cancelled",
        orphanRisk: false,
      });
      expect(
        numberField(recordField(cancelReply, "result"), "reapedPidsCount"),
      ).toBeGreaterThanOrEqual(1);
      expect(
        numberField(
          recordField(cancelReply, "result"),
          "pendingApprovalsCleared",
        ),
      ).toBeGreaterThanOrEqual(1);

      // Wait briefly for kernel process group reap and assert 0 orphan processes!
      await vi.waitFor(
        () => {
          expect(isPidAlive(acpChildPid)).toBe(false);
          expect(isPidAlive(grandchildPid)).toBe(false);
        },
        { timeout: 5000, interval: 25 },
      );

      // Late approval after cancel MUST be rejected (0 dangling approvals).
      const lateApprove = await client.call("chat", "approve", {
        sessionId,
        turnId: turn3Id,
        requestId: req3Id,
        decision: "allow_once",
      });
      expect(lateApprove).toMatchObject({
        ok: false,
        problem: { code: "stale_approval" },
      });

      // 1h. Task create + run + concurrent-busy guard + complete via in-process Blood ACP!
      const taskMark = client.frames.length;
      const taskCreate = await client.call("tasks", "create", {
        id: "task-standalone-1",
        projectId: "proj-standalone",
        title: "Verify Blood Task Runner",
        description: "delayed-turn:150:210:45:task-finished-ok",
      });
      expect(taskCreate).toMatchObject({
        ok: true,
        result: { id: "task-standalone-1", status: "todo" },
      });

      const taskRun = await client.call("tasks", "run", {
        taskId: "task-standalone-1",
        cwd: workDir,
      });
      expect(taskRun.ok).toBe(true);
      const taskRunResult = recordField(taskRun, "result");
      const taskRunId = stringField(taskRunResult, "taskRunId");
      const taskSessionId = stringField(taskRunResult, "sessionId");

      // Concurrent `tasks.run` while busy MUST fail with `session_busy` WITHOUT inserting a second `task_run`
      // or overwriting the active `task_run_id`!
      const busyTaskRun = await client.call("tasks", "run", {
        taskId: "task-standalone-1",
        cwd: workDir,
      });
      expect(busyTaskRun).toMatchObject({
        ok: false,
        problem: { code: "session_busy" },
      });

      const taskId = "task-standalone-1";
      expect(
        await client.call("tasks", "run", {
          taskId,
          sessionId: "other",
          cwd: workDir,
        }),
      ).toMatchObject({
        ok: false,
        problem: { code: "task_busy" },
      });
      expect(
        await client.call("tasks", "cleanupLock", { taskId, mode: "acquire" }),
      ).toMatchObject({
        ok: false,
        problem: { code: "task_busy" },
      });

      const taskDoneEv = await client.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "tasks" &&
          f.name === "task:completed",
        8000,
        taskMark,
      );
      const taskDoneData = recordField(taskDoneEv, "data");
      expect(taskDoneData).toMatchObject({
        taskId: "task-standalone-1",
        taskRunId,
        sessionId: taskSessionId,
        status: "completed",
        committed: true,
        input: 210,
        output: 45,
      });
      expect(stringField(taskDoneData, "text")).toContain("task-finished-ok");

      const tasksList = await client.call("tasks", "list");
      expect(tasksList.ok).toBe(true);
      const tasksArr = arrayField(recordField(tasksList, "result"), "tasks");
      expect(tasksArr).toHaveLength(1);
      const taskEntry = asRecord(tasksArr[0], "task 0");
      expect(taskEntry).toMatchObject({
        id: "task-standalone-1",
        status: "done",
      });
      // Exactly 1 `task_run` row (completed, non-null finishedAt) — zero leaked `running` rows!
      const taskRuns = arrayField(taskEntry, "runs");
      expect(taskRuns).toHaveLength(1);
      expect(taskRuns[0]).toMatchObject({
        id: taskRunId,
        status: "completed",
      });
      expect(asRecord(taskRuns[0], "run 0").finishedAt).not.toBeNull();

      // 1i. Oversized WebSocket frame rejection (`1009` Message Too Big).
      const bigClient = await WireTestClient.connect(wsUrl, secretToken);
      const bigHello = await bigClient.hello(PROTOCOL_VERSION);
      expect(bigHello.type).toBe("hello");
      bigClient.ws.send("x".repeat(70_000));
      const bigClose = await bigClient.closePromise;
      expect(bigClose.code).toBe(1009);

      await client.close();

      // 1j. Clean SIGTERM shutdown & restart recovery on the EXACT SAME dataDir!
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
      expect(stateSectionItems(state2, "projects")).toHaveLength(1);
      expect(stateSectionItems(state2, "conversations")).toHaveLength(1);
      expect(stateSectionItems(state2, "tasks")[0]).toMatchObject({
        id: "task-standalone-1",
        status: "done",
      });

      // Read back persisted conversation history + session transcript + usage!
      const histReply = await client2.call("conversations", "history", {
        conversationId: "conv-standalone",
      });
      expect(histReply.ok).toBe(true);
      const histResult = recordField(histReply, "result");
      const persistedMsgs = arrayField(histResult, "messages");
      expect(persistedMsgs).toHaveLength(4); // 2 user + 2 assistant (Turn 1 approved + Turn 2 denied)
      const msg1 = asRecord(persistedMsgs[1], "message 1");
      const msg3 = asRecord(persistedMsgs[3], "message 3");
      expect(msg1).toMatchObject({ author: "agent" });
      expect(stringField(msg1, "text")).toContain("created:approved.txt");
      expect(stringField(msg3, "text")).toContain("denied:denied.txt");
      expect(recordField(histResult, "usage")).toMatchObject({
        rows: 2,
        input: 420,
        output: 80,
        total: 500,
      });

      const sessHist = await client2.call("sessions", "history", {
        sessionId: taskSessionId,
      });
      expect(sessHist.ok).toBe(true);
      expect(
        recordField(recordField(sessHist, "result"), "usage"),
      ).toMatchObject({
        rows: 1,
        input: 210,
        output: 45,
        total: 255,
      });

      // Resume chatting on the persisted conversation after restart -> monotonic history + usage!
      client2.subscribe("conversations.conv-standalone");
      const resumeMark = client2.frames.length;
      const sendResume = await client2.call("chat", "send", {
        conversationId: "conv-standalone",
        text: "delayed-turn:15:100:20:after-restart-ok",
        cwd: workDir,
      });
      expect(sendResume.ok).toBe(true);
      const resumeDone = await client2.waitForFrame(
        (f) =>
          f.type === "event" &&
          f.target === "conversations.conv-standalone" &&
          f.name === "chat:turn_ended",
        8000,
        resumeMark,
      );
      expect(recordField(resumeDone, "data")).toMatchObject({
        sessionId,
        status: "completed",
        committed: true,
        input: 100,
        output: 20,
        chargedInput: 520,
        chargedOutput: 100,
        remoteSeq: 3,
      });

      await client2.close();
      host2.child.kill("SIGTERM");
      expect(await host2.exited).toEqual({ code: 0, signal: null });

      // 1k. Verify the EXACT resulting 84-migration SQLite DB is 100% intact and readable by Node db.ts + SessionStore!
      const dbPath = `${dataDir}/yuki.sqlite`;
      const db = openDatabase(dbPath);
      try {
        expect(db.prepare("PRAGMA integrity_check").get()).toEqual({
          integrity_check: "ok",
        });
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(applyMigrations(db, loadMigrations(migrationsDir))).toEqual([]);

        const store = new SessionStore(
          new Store(db),
          () => Date.now(),
          new PriceCatalog(),
          undefined,
        );
        const chatRec = store.get(sessionId);
        expect(chatRec).toBeDefined();
        expect(chatRec).toMatchObject({
          id: sessionId,
          lastSeq: 6,
          remoteSeq: 3,
          usageSeq: 3,
          chargedUsage: { root: { input: 520, output: 100 } },
        });
        if (chatRec !== undefined) {
          const transcript = store.transcript(chatRec);
          expect(transcript.messages).toHaveLength(6);
        }

        const taskRec = store.get(taskSessionId);
        expect(taskRec).toBeDefined();
        expect(taskRec).toMatchObject({
          id: taskSessionId,
          purpose: "task",
          taskId: "task-standalone-1",
          lastSeq: 2,
          remoteSeq: 1,
          usageSeq: 1,
          chargedUsage: { root: { input: 210, output: 45 } },
        });

        const usageTurns = db
          .prepare(
            "SELECT session_id, task_run_id FROM usage_turn ORDER BY session_id, turn_id",
          )
          .all();
        expect(usageTurns.length).toBeGreaterThanOrEqual(3);
        expect(
          usageTurns.some(
            (r) =>
              isRecord(r) &&
              r.session_id === taskSessionId &&
              r.task_run_id === taskRunId,
          ),
        ).toBe(true);
      } finally {
        db.close();
      }
    });

    test("2. Loopback dev mode (no --auth-token) on /wire handles fragmented masked frames with interleaved Ping", async () => {
      const dataDir = makeTempDir("yuki-n7-devmode-");
      const readyFile = `${dataDir}/ready.json`;
      const host = await bootStandaloneBloodHost({
        dataDir,
        readyFile,
      });

      // Raw TCP RFC 6455 upgrade to `/wire` (without auth header) + fragmented hello + interleaved Ping!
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
            // Send fragmented Text frame + interleaved Ping control frame!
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
      // First server frame: Pong (0x8A = 138, length 9, "frag-ping").
      expect(bodyAfterHdr[0]).toBe(138);
      expect(bodyAfterHdr[1]).toBe(9);
      expect(bodyAfterHdr.subarray(2, 11).toString("utf8")).toBe("frag-ping");
      // Second server frame: Text (`0x81`) containing ADR-0012 `hello`.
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
            // Scan server frames for opcode 8 (Close = 136).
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
          '{"op":"call","target":"projects","action":"create","args":{"id":"p-bad","name":"bad-',
        ),
        Buffer.from([255, 254]),
        Buffer.from('"},"requestId":"r-bad"}'),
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

      // Verify zero corrupt projects were persisted.
      const projRes = await fetch(
        `http://127.0.0.1:${String(host.port)}/api/v1/projects`,
      );
      expect(projRes.status).toBe(200);
      const projJson = parseJsonRecord(await projRes.text());
      expect(arrayField(projJson, "projects")).toHaveLength(0);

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
            // Blast 80 masked 100-byte Ping frames in a single write (8000+ bytes of Pong > 4096 outbox cap)!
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
