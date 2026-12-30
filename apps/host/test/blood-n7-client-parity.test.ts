/*
 * Wave 10 (`w10-host-client-ops`):
 * Standalone Blood Host (`yuki-server host`) Client Lifecycle CRUD, Inspection Ops,
 * Wire Broadcasts, Fail-Closed Validation, & Eager ADR-0012 `hello.state` E2E Parity Suite.
 *
 * ZERO Node Host, ZERO `~/.yuki` access (fresh temp `dataDir` + loopback TCP only).
 * Exercises EVERY SINGLE ONE of the 23 new Wave 10 ops over real RFC 6455 WebSocket Wire
 * against a live compiled `yuki-server host` process, verifies live Wire broadcasts to a
 * second subscribed observer client, verifies fail-closed validation (duplicate names,
 * bad types, PM 187 invalid arrays, cycle injection, default-agent delete guard, busy
 * task/session delete guards, nonexistent IDs, usage pagination bounds), verifies real
 * ACP child reaping on `tasks.cancel` & `sessions.cancel` (0 orphans!), verifies full
 * SQLite persistence across process restart + Node `db.ts` cross-read (`integrity_check = ok`,
 * `foreign_key_check = []`, `applyMigrations = []`), and verifies eager `hello.state`
 * projections for all 8 targets (`agents`, `projects`, `conversations`, `tasks`,
 * `machines`, `runtimes`, `usage`, `settings`).
 */
import { AGENT_RUNTIMES, STATE_TARGET_SECTIONS } from "@yuki/client-contracts";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";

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

const WAVE10_NEW_OPS: readonly string[] = [
  "agents.update",
  "agents.delete",
  "agents.setDefault",
  "projects.update",
  "projects.delete",
  "conversations.update",
  "conversations.delete",
  "conversations.archive",
  "conversations.unarchive",
  "tasks.update",
  "tasks.delete",
  "tasks.cancel",
  "tasks.dependencies.add",
  "tasks.dependencies.remove",
  "sessions.delete",
  "sessions.cancel",
  "usage.summary",
  "usage.requests",
  "machines.list",
  "machines.status",
  "runtimes.list",
  "settings.list",
  "settings.delete",
];

const EXPECTED_TOTAL_HONEST_OPS = 83;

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

class ParityWireClient {
  readonly ws: WebSocket;
  readonly frames: Record<string, unknown>[] = [];
  readonly okOps = new Set<string>();
  readonly #waiters: {
    pred: (f: Record<string, unknown>) => boolean;
    resolve: (f: Record<string, unknown>) => void;
  }[] = [];
  #nextReq = 1;

  private constructor(ws: WebSocket) {
    this.ws = ws;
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

  static async connect(url: string, token: string): Promise<ParityWireClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, {
        headers: { authorization: `Bearer ${token}` },
      });
      ws.once("open", () => {
        resolve(new ParityWireClient(ws));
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
        reject(new Error(`timed out after ${timeoutMs}ms waiting for frame`));
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  async hello(): Promise<Record<string, unknown>> {
    this.send({ op: "hello", protocolVersion: PROTOCOL_VERSION });
    return this.waitForFrame((f) => f.type === "hello");
  }

  subscribe(target: string): void {
    this.send({ op: "subscribe", target });
  }

  async call(
    target: string,
    action: string,
    args: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    const requestId = `req-${this.#nextReq++}`;
    this.send({ op: "call", requestId, target, action, args });
    const reply = await this.waitForFrame(
      (f) => f.type === "reply" && f.requestId === requestId,
      timeoutMs,
    );
    if (reply.ok === true) {
      this.okOps.add(`${target}.${action}`);
    }
    return reply;
  }

  async callOk(
    target: string,
    action: string,
    args: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    const reply = await this.call(target, action, args, timeoutMs);
    expect(
      reply.ok,
      `${target}.${action} failed: ${JSON.stringify(reply)}`,
    ).toBe(true);
    return recordField(reply, "result");
  }

  async callErr(
    target: string,
    action: string,
    args: Record<string, unknown>,
    expectedCode: string,
  ): Promise<Record<string, unknown>> {
    const reply = await this.call(target, action, args);
    expect(reply.ok, `${target}.${action} unexpectedly succeeded`).toBe(false);
    expect(recordField(reply, "problem").code).toBe(expectedCode);
    return reply;
  }

  async waitForEvent(
    target: string,
    name: string,
    startIndex: number,
    timeoutMs = 5000,
  ): Promise<Record<string, unknown>> {
    return this.waitForFrame(
      (f) => f.type === "event" && f.target === target && f.name === name,
      timeoutMs,
      startIndex,
    );
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => {
        resolve();
      });
      this.ws.close();
    });
  }
}

interface RunningHost {
  proc: ChildProcess;
  port: number;
  baseUrl: string;
  wsUrl: string;
  stop: () => Promise<number | null>;
}

async function waitForReadyFile(
  readyFile: string,
  proc: ChildProcess,
  stderrChunks: string[],
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `yuki-server host exited early (${proc.exitCode}): ${stderrChunks.join("")}`,
      );
    }
    if (existsSync(readyFile)) {
      const raw = readFileSync(readyFile, "utf8").trim();
      if (raw.length > 0) {
        return parseJsonRecord(raw);
      }
    }
    await delayMs(25);
  }
  throw new Error(
    `timed out waiting for ready file ${readyFile}: ${stderrChunks.join("")}`,
  );
}

async function spawnStandaloneHost(opts: {
  dataDir: string;
  readyFile: string;
  token: string;
  extraEnv?: NodeJS.ProcessEnv;
}): Promise<RunningHost> {
  const stderrChunks: string[] = [];
  const proc = spawn(
    bloodServerBin,
    [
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
      opts.token,
      "--acp-cmd",
      process.execPath,
      "--acp-arg",
      mockAcpAgentPath,
      "--acp-arg",
      "--load-session",
    ],
    {
      env: { ...bloodEnv(), ...opts.extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  proc.stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  const ready = await waitForReadyFile(opts.readyFile, proc, stderrChunks);
  const port = numberField(ready, "port");

  const stop = async (): Promise<number | null> => {
    if (proc.exitCode !== null) {
      return proc.exitCode;
    }
    const exited = new Promise<number | null>((resolve) => {
      proc.once("exit", (code) => {
        resolve(code);
      });
    });
    proc.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
    }, 8000);
    const code = await exited;
    clearTimeout(timer);
    return code;
  };

  return {
    proc,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    stop,
  };
}

const hasBinary = existsSync(bloodServerBin);
const suite = hasBinary || requireBloodBin ? describe : describe.skip;

suite("Wave 10 Standalone Blood Host Client Ops Parity E2E", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) {
        await fn();
      }
    }
  });

  async function fixture(seed?: (db: ReturnType<typeof openDatabase>) => void) {
    const tmpDir = mkdtempSync(`${tempBaseDir}/yuki-host-`);
    cleanups.push(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });
    const dataDir = `${tmpDir}/data`;
    if (seed) {
      mkdirSync(dataDir, { mode: 0o700 });
      const db = openDatabase(`${dataDir}/yuki.sqlite`);
      try {
        applyMigrations(db, loadMigrations(migrationsDir));
        seed(db);
      } finally {
        db.close();
      }
    }
    const token = "fixture-token";
    const host = await spawnStandaloneHost({
      dataDir,
      readyFile: `${tmpDir}/ready.json`,
      token,
    });
    cleanups.push(async () => {
      await host.stop();
    });
    const connect = async () => {
      const client = await ParityWireClient.connect(host.wsUrl, token);
      cleanups.push(async () => client.close());
      return client;
    };
    return { connect, tmpDir, dataDir };
  }

  it("uses the client list sections and revises changed snapshots after a rename", async () => {
    const { connect } = await fixture();
    const client = await connect();
    const initial = recordField(await client.hello(), "state");
    for (const target of Object.keys(initial)) {
      const snapshot = recordField(initial, target);
      const sections = recordField(snapshot, "sections");
      expect(
        Object.keys(recordField(snapshot, "revisions")).toSorted(),
      ).toEqual(Object.keys(sections).toSorted());
    }
    for (const target of [
      "agents",
      "projects",
      "tasks",
      "conversations",
      "machines",
    ] as const) {
      const sections = recordField(recordField(initial, target), "sections");
      expect(STATE_TARGET_SECTIONS[target]).toContain("list");
      expect(sections.list).toBeInstanceOf(Array);
    }
    expect(
      recordField(recordField(initial, "machines"), "sections").list,
    ).toContainEqual(
      expect.objectContaining({ kind: "primary", os: process.platform }),
    );
    await client.callOk("agents", "create", {
      id: "alpha",
      name: "Alpha",
      runtime: "codex",
    });
    const readAgents = async () => {
      const reader = await connect();
      try {
        const state = recordField(await reader.hello(), "state");
        return recordField(state, "agents");
      } finally {
        await reader.close();
      }
    };
    const before = await readAgents();
    await client.callOk("agents", "update", { agentId: "alpha", name: "Beta" });
    const after = await readAgents();
    expect(recordField(after, "sections").list).toContainEqual(
      expect.objectContaining({ name: "Beta" }),
    );
    expect(recordField(after, "revisions").list).not.toBe(
      recordField(before, "revisions").list,
    );
    const unchanged = await readAgents();
    expect(unchanged.revisions).toEqual(after.revisions);
  });

  it("keeps host and device metadata out of client settings", async () => {
    const { connect } = await fixture();
    const client = await connect();
    const initial = recordField(await client.hello(), "state");
    const settings = recordField(recordField(initial, "settings"), "sections");
    expect(recordField(settings, "values")).not.toHaveProperty([
      "host.writer_epoch",
    ]);
    for (const key of [
      "host.writer_epoch",
      "host.clean_handoff_epoch",
      "paired_device.meta.fixture",
      "pairing.invite.fixture",
    ]) {
      for (const action of ["get", "set", "delete"]) {
        await client.callErr(
          "settings",
          action,
          { key, value: "fixture" },
          "invalid_args",
        );
      }
    }
  });

  it("drains a large initial state before resuming the remaining subscriptions", async () => {
    const { connect } = await fixture((db) => {
      db.exec(
        "INSERT INTO setting(key,value,updated_at) VALUES('fixture.large',hex(zeroblob(1100000)),1)",
      );
    });
    const client = await connect();
    client.send({ op: "hello", protocolVersion: PROTOCOL_VERSION });
    client.subscribe("settings");
    client.subscribe("agents");
    const hello = await client.waitForFrame((f) => f.type === "hello", 4000);
    expect(JSON.stringify(hello).length).toBeGreaterThan(4 * 1024 * 1024);
    for (const target of ["settings", "agents"]) {
      const first = await client.waitForFrame(
        (f) => f.type === "state" && f.target === target,
      );
      expect(first).toMatchObject({ version: 1, snapshot: { sections: {} } });
    }
  }, 20_000);

  it("reconnects to a board larger than the outbox without loading task details", async () => {
    const { connect } = await fixture((db) => {
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 1100)
        INSERT INTO task(id,title,description,status,workspace_mode,created_at,updated_at)
        SELECT 't'||i,'Task '||i,hex(zeroblob(2048)),'todo','local',1,1 FROM n`);
      db.exec(
        "INSERT INTO machine(id,kind,name,status,os,created_at) VALUES ('primary','primary','Local','online','stale',1)",
      );
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const client = await connect();
      try {
        const state = recordField(await client.hello(), "state");
        const rows = arrayField(
          recordField(recordField(state, "tasks"), "sections"),
          "list",
        );
        expect(rows).toHaveLength(1100);
        expect(rows.at(-1)).toMatchObject({
          id: "t1100",
          title: "Task 1100",
          runStatus: null,
        });
        expect(rows[0]).not.toHaveProperty("description");
        expect(rows[0]).not.toHaveProperty("runs");
        const primary: unknown = expect.objectContaining({
          kind: "primary",
          os: process.platform,
        });
        expect(
          recordField(recordField(state, "machines"), "sections").list,
        ).toContainEqual(primary);
        const machines = await client.callOk("machines", "list", {});
        expect(machines.machines).toContainEqual(primary);
      } finally {
        await client.close();
      }
    }
  }, 20_000);

  it("cancels live ACP turns through tasks.update and verifies descendants before stopping any work", async () => {
    const { connect, dataDir, tmpDir } = await fixture();
    const client = await connect();
    await client.hello();
    await client.callOk("agents", "create", {
      id: "worker",
      name: "Worker",
      runtime: "codex",
    });
    await client.callOk("projects", "create", { id: "p", name: "Project" });
    for (const id of ["leaf", "parent", "done", "grandchild"]) {
      await client.callOk("tasks", "create", {
        id,
        title: id,
        projectId: "p",
        assigneeAgent: "worker",
      });
    }
    const start = async (taskId: string): Promise<number> => {
      const run = await client.callOk("tasks", "run", {
        taskId,
        prompt: "delayed-turn:15000",
        cwd: tmpDir,
      });
      const pid = numberField(run, "childPid");
      expect(isPidAlive(pid)).toBe(true);
      return pid;
    };
    const leafPid = await start("leaf");
    const leaf = await client.callOk("tasks", "update", {
      taskId: "leaf",
      status: "cancelled",
      expectedCancelledIds: [],
    });
    expect(isPidAlive(leafPid)).toBe(false);
    expect(leaf.task).toMatchObject({
      status: "cancelled",
      runs: [{ status: "interrupted" }],
    });

    // Standalone tasks.create does not expose parentId. Seed a persisted tree.
    const db = openDatabase(`${dataDir}/yuki.sqlite`);
    cleanups.push(() => {
      db.close();
    });
    db.exec(`
      UPDATE task SET status = 'done', parent_id = 'parent' WHERE id = 'done';
      UPDATE task SET parent_id = 'done' WHERE id = 'grandchild';
    `);
    const childPid = await start("grandchild");
    const change = { taskId: "parent", status: "cancelled", pinned: true };
    await client.callErr(
      "tasks",
      "update",
      { ...change, expectedCancelledIds: ["grandchild", 3] },
      "invalid_args",
    );
    await client.callErr(
      "tasks",
      "update",
      { ...change, expectedCancelledIds: [] },
      "task_subtasks_changed",
    );
    await client.callErr(
      "tasks",
      "update",
      { ...change, expectedCancelledIds: [" grandchild "] },
      "task_subtasks_changed",
    );
    const confirmed = { ...change, expectedCancelledIds: ["grandchild"] };
    db.exec(`CREATE TRIGGER fail_cancel BEFORE UPDATE ON task_run
        BEGIN SELECT RAISE(ABORT, 'simulated_cancel_failure'); END`);
    await client.callErr("tasks", "update", confirmed, "db_error");
    db.exec("DROP TRIGGER fail_cancel");
    expect(isPidAlive(childPid)).toBe(true);
    expect(
      db.prepare("SELECT status, pinned FROM task WHERE id = 'parent'").get(),
    ).toEqual({
      status: "todo",
      pinned: 0,
    });
    const parent = await client.callOk("tasks", "update", confirmed);
    expect(parent.task).toMatchObject({ status: "cancelled", pinned: true });
    expect(isPidAlive(childPid)).toBe(false);
    const list = await client.callOk("tasks", "list", {});
    expect(list.tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "done", status: "done" }),
        expect.objectContaining({ id: "grandchild", status: "cancelled" }),
        expect.objectContaining({ id: "leaf", status: "cancelled" }),
      ]),
    );
  }, 30_000);

  it("preserves provider charges, explicit zero and unknown prices in usage queries", async () => {
    const { connect } = await fixture((db) => {
      db.exec(`INSERT INTO usage
        (at, provider, model, status, provider_cost, cost, price_known)
        VALUES
          (8, 'meter', 'reported', 'ok', 1.250001, 0, 0),
          (7, 'meter', 'free', 'ok', 0, 8, 1),
          (6, 'meter', 'stored', 'ok', NULL, 0.125, 1),
          (5, 'meter', 'unknown', 'ok', NULL, 4, 0),
          (4, 'meter', 'invalid', 'ok', -1, 0.25, 1),
          (3, 'meter', 'tiny', 'ok', 0.0000004, 0, 0),
          (2, 'meter', 'tiny', 'ok', 0.0000004, 0, 0),
          (1, 'other', 'unrelated', 'ok', 7, 0, 0)`);
    });
    const client = await connect();
    await client.hello();
    const filter = { provider: "meter" };
    const summary = await client.callOk("usage", "summary", filter);
    // Sum before rounding so that two sub-micro charges contribute one micro.
    expect.soft(summary).toMatchObject({
      requestCount: 7,
      costMicros: 1_625_002,
      unpricedCount: 1,
    });
    const page = await client.callOk("usage", "requests", {
      ...filter,
      limit: 5,
    });
    expect(page).toMatchObject({
      total: 7,
      requests: [
        { model: "reported", costMicros: 1_250_001, priceKnown: true },
        { model: "free", costMicros: 0, priceKnown: true },
        { model: "stored", costMicros: 125_000, priceKnown: true },
        { model: "unknown", costMicros: 0, priceKnown: false },
        { model: "invalid", costMicros: 250_000, priceKnown: true },
      ],
    });
  });

  it("archives local schedules atomically, preserves running work and refuses unverified remote plans", async () => {
    const { connect, dataDir, tmpDir } = await fixture();
    const client = await connect();
    await client.hello();
    client.subscribe("schedules");
    const db = openDatabase(`${dataDir}/yuki.sqlite`);
    cleanups.push(() => {
      db.close();
    });
    const project = { projectId: "p" };
    const archive = { ...project, archived: true };
    const schedule = {
      ...project,
      id: "nightly",
      name: "Nightly",
      prompt: "delayed-turn:15000:15:10:ok",
      cron: "0 0 1 1 *",
    };
    const trigger = { scheduleId: schedule.id, cwd: tmpDir };
    await client.callOk("projects", "create", { id: "p", name: "Project" });
    await client.callOk("schedules", "create", schedule);
    db.exec(`CREATE TRIGGER deny_pause BEFORE UPDATE OF status ON schedule
      BEGIN SELECT RAISE(ABORT, 'pause failed'); END`);
    await client.callErr("projects", "update", archive, "db_error");
    expect(
      db.prepare("SELECT archived FROM project WHERE id='p'").get(),
    ).toEqual({ archived: 0 });
    db.exec("DROP TRIGGER deny_pause");
    db.exec("UPDATE schedule SET machine_id='offline'");
    await client.callErr("projects", "update", archive, "remote_offline");
    db.exec("UPDATE schedule SET machine_id='primary'");
    const run = await client.callOk("schedules", "trigger", trigger);
    const start = client.frames.length;
    await client.callOk("projects", "update", archive);
    const event = await client.waitForEvent(
      "schedules",
      "schedule:paused",
      start,
    );
    expect(event.data).toMatchObject({
      id: schedule.id,
      status: "paused",
      nextRunAt: null,
    });
    expect(numberField(recordField(event, "data"), "pausedAt")).toBeGreaterThan(
      0,
    );
    await client.callErr("projects", "delete", project, "project_in_use");
    await client.callErr("schedules", "trigger", trigger, "schedule_paused");
    await client.callErr(
      "schedules",
      "create",
      { ...schedule, id: "other" },
      "project_archived",
    );
    await client.callOk("sessions", "cancel", {
      sessionId: stringField(run, "sessionId"),
    });
    // A stale enabled row from an older host may still point at an archived project.
    db.exec("UPDATE schedule SET status='active', paused_at=NULL");
    await client.callErr("schedules", "trigger", trigger, "project_archived");
    db.exec("UPDATE schedule SET machine_id='offline', status='paused'");
    await client.callErr("projects", "delete", project, "remote_offline");
    db.exec("UPDATE schedule SET machine_id='primary', status='active'");
    await client.callOk("projects", "delete", project);
    expect(db.prepare("SELECT status FROM schedule").all()).toEqual([
      { status: "paused" },
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM schedule_run").get()).toEqual({
      n: 1,
    });
    await client.callErr(
      "schedules",
      "create",
      { ...schedule, id: "other" },
      "not_found",
    );
  }, 30_000);

  it("exercises all 23 new client ops over real WS Wire, broadcasts, fail-closed validation, ACP reaping, eager hello.state, and full restart persistence", async () => {
    expect(existsSync(bloodServerBin)).toBe(true);
    const tmpDir = mkdtempSync(`${tempBaseDir}/yuki-w10-parity-`);
    cleanups.push(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    const dataDir = `${tmpDir}/data`;
    const readyFile = `${tmpDir}/ready.json`;
    const token = "wave10-parity-secret-token-2026-0123456789";

    const host1 = await spawnStandaloneHost({ dataDir, readyFile, token });
    cleanups.push(async () => {
      await host1.stop();
    });

    const client = await ParityWireClient.connect(host1.wsUrl, token);
    const observer = await ParityWireClient.connect(host1.wsUrl, token);
    cleanups.push(async () => {
      await client.close();
      await observer.close();
    });

    // 1. ADR-0012 hello handshake: verify honest 83-op catalog + all 8 eager `hello.state` projections.
    const hello = await client.hello();
    await observer.hello();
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
    expect(advertisedOps).toHaveLength(EXPECTED_TOTAL_HONEST_OPS);
    expect(new Set(advertisedOps).size).toBe(EXPECTED_TOTAL_HONEST_OPS);
    for (const opName of WAVE10_NEW_OPS) {
      expect(advertisedOps).toContain(opName);
    }
    // Honest capability rule: never advertise unimplemented/dishonest ops.
    expect(advertisedOps).not.toContain("auth.rotateToken");
    expect(advertisedOps).not.toContain("ssh.connect");
    expect(advertisedOps).not.toContain("upgrade.apply");

    const initState = recordField(hello, "state");
    for (const target of [
      "agents",
      "projects",
      "conversations",
      "tasks",
      "machines",
      "runtimes",
      "usage",
      "settings",
    ]) {
      const targetState = recordField(initState, target);
      expect(isRecord(targetState.sections)).toBe(true);
      expect(isRecord(targetState.revisions)).toBe(true);
    }
    const initRuntimes = arrayField(
      recordField(recordField(initState, "runtimes"), "sections"),
      "items",
    );
    const registry = ["acp", ...AGENT_RUNTIMES].toSorted();
    expect(
      initRuntimes
        .map((r) => stringField(isRecord(r) ? r : {}, "id"))
        .toSorted(),
    ).toEqual(registry);

    // Subscribe observer to all mutation targets.
    for (const target of [
      "agents",
      "projects",
      "conversations",
      "tasks",
      "sessions",
      "settings",
    ]) {
      observer.subscribe(target);
    }
    await delayMs(50);

    // ------------------------------------------------------------------
    // 2. Agents lifecycle: update, setDefault, default-delete guard, delete
    // ------------------------------------------------------------------
    await client.callOk("agents", "create", {
      id: "ag-alpha",
      name: "Alpha",
      runtime: "claude",
      model: "claude:sonnet",
    });
    await client.callOk("agents", "create", {
      id: "ag-beta",
      name: "Beta",
      runtime: "codex",
    });

    // Fail-closed validation checks.
    await client.callErr(
      "agents",
      "update",
      { agentId: "ag-alpha", name: "beta" },
      "name_taken",
    );
    await client.callErr(
      "agents",
      "update",
      { agentId: "ag-alpha", thinkingLevel: "warp" },
      "invalid_args",
    );
    await client.callErr(
      "agents",
      "update",
      { agentId: "no-such-agent", name: "Ghost" },
      "not_found",
    );

    let obsIdx = observer.frames.length;
    const updatedAgentRes = await client.callOk("agents", "update", {
      agentId: "ag-alpha",
      name: "Alpha Renamed",
      instructions: "Always verify invariants",
      persona: "Staff Engineer",
      thinkingLevel: "high",
      model: null,
    });
    expect(recordField(updatedAgentRes, "agent")).toMatchObject({
      id: "ag-alpha",
      name: "Alpha Renamed",
      instructions: "Always verify invariants",
      persona: "Staff Engineer",
      thinkingLevel: "high",
      model: null,
    });
    await observer.waitForEvent("agents", "agent:updated", obsIdx);

    await client.callErr("agents", "setDefault", {}, "invalid_args");
    await client.callErr(
      "agents",
      "setDefault",
      { agentId: "missing" },
      "not_found",
    );
    obsIdx = observer.frames.length;
    const setDef1 = await client.callOk("agents", "setDefault", {
      agentId: "ag-alpha",
    });
    expect(setDef1).toEqual({ agentId: "ag-alpha" });
    await observer.waitForEvent("agents", "agent:default_changed", obsIdx);

    // Deleting current default agent MUST be refused cleanly.
    await client.callErr(
      "agents",
      "delete",
      { agentId: "ag-alpha" },
      "agent_in_use",
    );

    // Switch default to ag-beta, then delete ag-alpha.
    await client.callOk("agents", "setDefault", { agentId: "ag-beta" });
    obsIdx = observer.frames.length;
    const delAgent = await client.callOk("agents", "delete", {
      agentId: "ag-alpha",
    });
    expect(delAgent).toEqual({ agentId: "ag-alpha", deleted: true });
    await observer.waitForEvent("agents", "agent:deleted", obsIdx);
    await client.callErr(
      "agents",
      "delete",
      { agentId: "ag-alpha" },
      "not_found",
    );

    // ------------------------------------------------------------------
    // 3. Projects lifecycle: update, delete (with PM 187 validation & cascade)
    // ------------------------------------------------------------------
    await client.callOk("projects", "create", {
      id: "proj-main",
      name: "Main Project",
      description: "Initial",
    });
    await client.callOk("projects", "create", {
      id: "proj-drop",
      name: "Disposable Project",
    });
    await client.callOk("conversations", "create", {
      id: "conv-drop",
      projectId: "proj-drop",
      name: "Disposable Chat",
    });

    await client.callErr(
      "projects",
      "update",
      { projectId: "proj-main", rustAcceleration: "invalid" },
      "invalid_args",
    );
    await client.callErr(
      "projects",
      "update",
      { projectId: "proj-main", archived: "true" },
      "invalid_args",
    );
    await client.callErr(
      "projects",
      "update",
      { projectId: "proj-missing", name: "Nope" },
      "not_found",
    );

    obsIdx = observer.frames.length;
    const updProj = await client.callOk("projects", "update", {
      projectId: "proj-main",
      name: "Main Project v2",
      description: "Updated over Wire",
      shareReports: true,
      rustAcceleration: "enabled",
    });
    expect(recordField(updProj, "project")).toMatchObject({
      id: "proj-main",
      name: "Main Project v2",
      description: "Updated over Wire",
      shareReports: true,
      rustAcceleration: "enabled",
      archived: false,
    });
    await observer.waitForEvent("projects", "project:updated", obsIdx);

    // PM 187: reject malformed array element.
    await client.callErr(
      "projects",
      "delete",
      { projectIds: ["proj-drop", 42] },
      "invalid_args",
    );
    await client.callErr(
      "projects",
      "delete",
      { projectId: "proj-drop" },
      "project_not_archived",
    );
    await client.callOk("projects", "update", {
      projectId: "proj-drop",
      archived: true,
    });
    obsIdx = observer.frames.length;
    const delProj = await client.callOk("projects", "delete", {
      projectId: "proj-drop",
    });
    expect(delProj).toEqual({ deleted: ["proj-drop"] });
    await observer.waitForEvent("projects", "project:deleted", obsIdx);
    // Cascaded conversation under proj-drop is soft-deleted too.
    await client.callErr(
      "conversations",
      "update",
      { conversationId: "conv-drop", name: "Should fail" },
      "not_found",
    );

    // ------------------------------------------------------------------
    // 4. Conversations lifecycle: update, archive, unarchive, delete
    // ------------------------------------------------------------------
    await client.callOk("conversations", "create", {
      id: "conv-main",
      projectId: "proj-main",
      name: "Architecture",
    });
    await client.callOk("conversations", "create", {
      id: "conv-del",
      projectId: "proj-main",
      name: "Ephemeral",
    });

    await client.callErr(
      "conversations",
      "update",
      { conversationId: "conv-main", defaultAgent: "no-agent" },
      "not_found",
    );
    obsIdx = observer.frames.length;
    const updConv = await client.callOk("conversations", "update", {
      conversationId: "conv-main",
      title: "Architecture v2",
      goal: "100% Blood Parity",
      decided: "Single SQLite writer",
      defaultAgent: "ag-beta",
    });
    expect(recordField(updConv, "conversation")).toMatchObject({
      id: "conv-main",
      name: "Architecture v2",
      goal: "100% Blood Parity",
      decided: "Single SQLite writer",
      stewardId: "ag-beta",
      archived: false,
    });
    await observer.waitForEvent(
      "conversations",
      "conversation:updated",
      obsIdx,
    );

    obsIdx = observer.frames.length;
    const archConv = await client.callOk("conversations", "archive", {
      conversationId: "conv-main",
    });
    expect(recordField(archConv, "conversation").archived).toBe(true);
    await observer.waitForEvent(
      "conversations",
      "conversation:archived",
      obsIdx,
    );

    obsIdx = observer.frames.length;
    const unarchConv = await client.callOk("conversations", "unarchive", {
      conversationId: "conv-main",
    });
    expect(recordField(unarchConv, "conversation").archived).toBe(false);
    await observer.waitForEvent(
      "conversations",
      "conversation:unarchived",
      obsIdx,
    );

    obsIdx = observer.frames.length;
    const delConv = await client.callOk("conversations", "delete", {
      conversationId: "conv-del",
    });
    expect(delConv).toEqual({ conversationId: "conv-del", deleted: true });
    await observer.waitForEvent(
      "conversations",
      "conversation:deleted",
      obsIdx,
    );

    // ------------------------------------------------------------------
    // 5. Tasks lifecycle: update, dependencies add/remove + cycle check, live cancel, delete
    // ------------------------------------------------------------------
    await client.callOk("tasks", "create", {
      id: "task-1",
      projectId: "proj-main",
      title: "Build core",
    });
    await client.callOk("tasks", "create", {
      id: "task-2",
      projectId: "proj-main",
      title: "Build tests",
    });
    await client.callOk("tasks", "create", {
      id: "task-3",
      projectId: "proj-main",
      title: "Ship release",
    });
    await client.callOk("tasks", "create", {
      id: "task-del",
      projectId: "proj-main",
      title: "To be deleted",
    });
    await client.callOk("tasks", "create", {
      id: "task-live",
      projectId: "proj-main",
      title: "Live cancellable task",
      assigneeAgent: "ag-beta",
    });

    await client.callErr(
      "tasks",
      "update",
      { taskId: "task-1", status: "bogus" },
      "invalid_args",
    );
    await client.callErr(
      "tasks",
      "update",
      { taskId: "task-1", pinned: "yes" },
      "invalid_args",
    );
    obsIdx = observer.frames.length;
    const updTask = await client.callOk("tasks", "update", {
      taskId: "task-1",
      title: "Build core engine",
      description: "SQLite backed",
      status: "in_progress",
      assigneeAgent: "ag-beta",
      pinned: true,
    });
    expect(recordField(updTask, "task")).toMatchObject({
      id: "task-1",
      title: "Build core engine",
      description: "SQLite backed",
      status: "in_progress",
      assigneeAgent: "ag-beta",
      pinned: true,
    });
    await observer.waitForEvent("tasks", "task:updated", obsIdx);

    // Dependency graph + self-dep + 3-node cycle rejection.
    await client.callErr(
      "tasks.dependencies",
      "add",
      { taskId: "task-1", dependsOnId: "task-1" },
      "self_dependency",
    );
    await client.callOk("tasks.dependencies", "add", {
      taskId: "task-2",
      dependsOnId: "task-1",
      requireDone: true,
    });
    await client.callOk("tasks.dependencies", "add", {
      taskId: "task-3",
      dependsOnId: "task-2",
    });
    await client.callErr(
      "tasks.dependencies",
      "add",
      { taskId: "task-1", dependsOnId: "task-3" },
      "dependency_cycle",
    );
    const remDep = await client.callOk("tasks.dependencies", "remove", {
      taskId: "task-3",
      dependsOnId: "task-2",
    });
    expect(remDep.removed).toBe(true);

    // Live ACP task run -> refuse delete while running -> tasks.cancel reaps ACP child!
    const liveTaskRun = await client.callOk("tasks", "run", {
      taskId: "task-live",
      prompt: "delayed-turn:15000",
      cwd: tmpDir,
    });
    const liveTaskPid = numberField(liveTaskRun, "childPid");
    expect(isPidAlive(liveTaskPid)).toBe(true);

    await client.callErr(
      "tasks",
      "delete",
      { taskId: "task-live" },
      "task_busy",
    );

    obsIdx = observer.frames.length;
    const cancelledTask = await client.callOk("tasks", "cancel", {
      taskId: "task-live",
      reason: "user_cancelled",
    });
    expect(recordField(cancelledTask, "task").status).toBe("cancelled");
    expect(numberField(cancelledTask, "reapedSessions")).toBe(1);
    expect(numberField(cancelledTask, "interruptedRuns")).toBe(1);
    await observer.waitForEvent("tasks", "task:cancelled", obsIdx);
    await delayMs(150);
    expect(isPidAlive(liveTaskPid)).toBe(false);

    obsIdx = observer.frames.length;
    const delTask = await client.callOk("tasks", "delete", {
      taskId: "task-del",
    });
    expect(delTask).toEqual({ taskId: "task-del", deleted: true });
    await observer.waitForEvent("tasks", "task:deleted", obsIdx);

    // ------------------------------------------------------------------
    // 6. Sessions & Usage: real ACP turn -> usage.summary & usage.requests -> sessions.cancel & sessions.delete
    // ------------------------------------------------------------------
    const convEventStart = client.frames.length;
    client.subscribe("conversations.conv-main");
    await delayMs(30);
    const chatRes1 = await client.callOk("chat", "send", {
      conversationId: "conv-main",
      agentId: "ag-beta",
      runtime: "codex",
      model: "gpt-5",
      cwd: tmpDir,
      text: "hello blood parity",
    });
    const chatSessionId = stringField(chatRes1, "sessionId");
    await client.waitForFrame(
      (f) =>
        f.type === "event" &&
        f.name === "chat:turn_ended" &&
        f.target === "conversations.conv-main",
      10_000,
      convEventStart,
    );

    const summary = await client.callOk("usage", "summary", {});
    expect(numberField(summary, "requestCount")).toBeGreaterThanOrEqual(1);
    expect(numberField(summary, "turnCount")).toBeGreaterThanOrEqual(1);
    expect(arrayField(summary, "byProvider").length).toBeGreaterThanOrEqual(1);

    // Fail-closed usage.requests bounds checks.
    await client.callErr("usage", "requests", { limit: 0 }, "invalid_args");
    await client.callErr("usage", "requests", { limit: 501 }, "invalid_args");
    await client.callErr("usage", "requests", { offset: -1 }, "invalid_args");
    await client.callErr(
      "usage",
      "requests",
      { since: 9999, until: 1000 },
      "invalid_args",
    );
    await client.callErr(
      "usage",
      "requests",
      { status: "weird" },
      "invalid_args",
    );

    const reqPage = await client.callOk("usage", "requests", {
      sessionId: chatSessionId,
      limit: 10,
      offset: 0,
    });
    expect(numberField(reqPage, "total")).toBeGreaterThanOrEqual(1);
    expect(arrayField(reqPage, "requests").length).toBeGreaterThanOrEqual(1);

    // Start a hanging live chat turn -> sessions.delete refused while busy -> sessions.cancel reaps child -> sessions.delete succeeds!
    const chatRes2 = await client.callOk("chat", "send", {
      conversationId: "conv-main",
      agentId: "ag-beta",
      runtime: "codex",
      model: "gpt-5",
      cwd: tmpDir,
      text: "delayed-turn:15000",
    });
    const chatPid2 = numberField(chatRes2, "childPid");
    expect(isPidAlive(chatPid2)).toBe(true);

    await client.callErr(
      "sessions",
      "delete",
      { sessionId: chatSessionId },
      "session_busy",
    );

    obsIdx = observer.frames.length;
    const cancelSess = await client.callOk("sessions", "cancel", {
      sessionId: chatSessionId,
      reason: "stop_now",
    });
    expect(cancelSess.cancelled).toBe(true);
    expect(cancelSess.wasLive).toBe(true);
    await observer.waitForEvent("sessions", "session:cancelled", obsIdx);
    await delayMs(150);
    expect(isPidAlive(chatPid2)).toBe(false);

    obsIdx = observer.frames.length;
    const delSess = await client.callOk("sessions", "delete", {
      sessionId: chatSessionId,
    });
    expect(delSess).toEqual({ sessionId: chatSessionId, deleted: true });
    await observer.waitForEvent("sessions", "session:deleted", obsIdx);
    await client.callErr(
      "sessions",
      "delete",
      { sessionId: chatSessionId },
      "not_found",
    );

    // Billed usage rows MUST survive session deletion (ON DELETE SET NULL).
    const summaryAfterDelete = await client.callOk("usage", "summary", {});
    expect(numberField(summaryAfterDelete, "requestCount")).toBe(
      numberField(summary, "requestCount"),
    );

    // ------------------------------------------------------------------
    // 7. Machines, Runtimes, Settings + REST /api/v1/* verification
    // ------------------------------------------------------------------
    const machList = await client.callOk("machines", "list", {});
    expect(machList.primaryId).toBe("primary");
    expect(numberField(machList, "count")).toBe(1);

    const machStatus = await client.callOk("machines", "status", {});
    expect(machStatus.primaryId).toBe("primary");
    expect(numberField(machStatus, "online")).toBe(1);
    await client.callErr(
      "machines",
      "status",
      { machineId: "nonexistent-machine" },
      "not_found",
    );

    const rtList = await client.callOk("runtimes", "list", {});
    expect(rtList.oarFree).toBe(true);
    expect(rtList.acpConfigured).toBe(true);
    const rtIds = arrayField(rtList, "runtimes").map((r) =>
      stringField(isRecord(r) ? r : {}, "id"),
    );
    expect(rtIds.toSorted()).toEqual(registry);
    await client.callErr(
      "runtimes",
      "list",
      { runtime: "oar-deleted" },
      "not_found",
    );

    await client.callOk("settings", "set", {
      key: "client.theme",
      value: "midnight",
    });
    await client.callOk("settings", "set", {
      key: "client.density",
      value: "compact",
    });
    const setList = await client.callOk("settings", "list", {
      prefix: "client.",
    });
    expect(numberField(setList, "count")).toBe(2);

    obsIdx = observer.frames.length;
    const delSet = await client.callOk("settings", "delete", {
      key: "client.density",
    });
    expect(delSet).toEqual({ key: "client.density", deleted: true });
    await observer.waitForEvent("settings", "setting:deleted", obsIdx);
    const delSetAgain = await client.callOk("settings", "delete", {
      key: "client.density",
    });
    expect(delSetAgain).toEqual({ key: "client.density", deleted: false });

    // Confirm EVERY SINGLE ONE of the 23 new Wave 10 ops was live-tested with ok: true!
    for (const opName of WAVE10_NEW_OPS) {
      expect(client.okOps.has(opName), `missing live test for ${opName}`).toBe(
        true,
      );
    }

    // Verify REST /api/v1/ops exposes all 83 honest ops cleanly.
    const restOpsRes = await fetch(`${host1.baseUrl}/api/v1/ops`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(restOpsRes.status).toBe(200);
    const restOpsJson = parseJsonRecord(await restOpsRes.text());
    expect(arrayField(restOpsJson, "ops")).toHaveLength(
      EXPECTED_TOTAL_HONEST_OPS,
    );

    // ------------------------------------------------------------------
    // 8. Graceful SIGTERM -> Node db.ts cross-read + seed SSH machine -> Full Restart Recovery
    // ------------------------------------------------------------------
    await client.close();
    await observer.close();
    expect(await host1.stop()).toBe(0);

    // Single-writer invariant: Blood Host is fully stopped before Node inspects/seeds yuki.sqlite.
    const dbPath = `${dataDir}/yuki.sqlite`;
    const nodeDb = openDatabase(dbPath);
    try {
      expect(nodeDb.prepare("PRAGMA integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(nodeDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(applyMigrations(nodeDb, loadMigrations(migrationsDir))).toEqual(
        [],
      );

      // Seed one persisted SSH machine row to verify `machines.list`/`machines.status`/`hello.state` read it after restart.
      nodeDb
        .prepare(
          "INSERT INTO machine (id, kind, name, status, os, created_at, last_seen_at) VALUES ('m-ssh-e2e', 'ssh', 'build-arm64', 'offline', 'darwin', 1000, 2000)",
        )
        .run();
      nodeDb
        .prepare(
          "INSERT INTO ssh_host (id, machine_id, label, host, port, username, source, created_at, updated_at) VALUES ('sh-e2e', 'm-ssh-e2e', 'Mac Studio', '192.168.1.50', 22, 'dev', 'manual', 1000, 2000)",
        )
        .run();
    } finally {
      nodeDb.close();
    }

    // Boot a brand-new standalone `yuki-server host` process on the same dataDir!
    const readyFile2 = `${tmpDir}/ready-restart.json`;
    const host2 = await spawnStandaloneHost({
      dataDir,
      readyFile: readyFile2,
      token,
    });
    cleanups.push(async () => {
      await host2.stop();
    });

    const client2 = await ParityWireClient.connect(host2.wsUrl, token);
    cleanups.push(async () => {
      await client2.close();
    });

    const hello2 = await client2.hello();
    const state2 = recordField(hello2, "state");

    // Verify all 8 eager `hello.state` snapshots match persisted mutations across process restart!
    const agentsSec = recordField(recordField(state2, "agents"), "sections");
    expect(agentsSec.defaultAgentId).toBe("ag-beta");
    const agentIds = arrayField(agentsSec, "list").map((a) =>
      stringField(isRecord(a) ? a : {}, "id"),
    );
    expect(agentIds).toContain("ag-beta");
    expect(agentIds).not.toContain("ag-alpha");

    const projItems = arrayField(
      recordField(recordField(state2, "projects"), "sections"),
      "list",
    );
    expect(projItems).toHaveLength(1);
    expect(projItems[0]).toMatchObject({
      id: "proj-main",
      name: "Main Project v2",
      shareReports: true,
    });

    const convItems = arrayField(
      recordField(recordField(state2, "conversations"), "sections"),
      "list",
    );
    expect(convItems).toHaveLength(1);
    expect(convItems[0]).toMatchObject({
      id: "conv-main",
      name: "Architecture v2",
      stewardId: "ag-beta",
      archived: false,
    });

    const taskItems = arrayField(
      recordField(recordField(state2, "tasks"), "sections"),
      "list",
    );
    const taskIds = taskItems.map((t) =>
      stringField(isRecord(t) ? t : {}, "id"),
    );
    expect(taskIds).not.toContain("task-del");
    const t2After = taskItems.find((t) => isRecord(t) && t.id === "task-2");
    expect(isRecord(t2After) ? t2After.dependsOn : []).toMatchObject([
      { taskId: "task-1", requireDone: true },
    ]);

    const machItems = arrayField(
      recordField(recordField(state2, "machines"), "sections"),
      "list",
    );
    expect(machItems).toHaveLength(2);
    expect(machItems.some((m) => isRecord(m) && m.id === "m-ssh-e2e")).toBe(
      true,
    );

    const sshStatus = await client2.callOk("machines", "status", {
      machineId: "m-ssh-e2e",
    });
    expect(recordField(sshStatus, "machine")).toMatchObject({
      id: "m-ssh-e2e",
      kind: "ssh",
      name: "build-arm64",
      ssh: {
        host: "192.168.1.50",
        port: 22,
        username: "dev",
        label: "Mac Studio",
      },
    });

    const usageSnap = recordField(
      recordField(recordField(state2, "usage"), "sections"),
      "summary",
    );
    expect(numberField(usageSnap, "requestCount")).toBe(
      numberField(summary, "requestCount"),
    );

    const settingsSnap = recordField(
      recordField(recordField(state2, "settings"), "sections"),
      "values",
    );
    expect(settingsSnap["client.theme"]).toBe("midnight");
    expect(settingsSnap["client.density"]).toBeUndefined();

    await client2.close();
    expect(await host2.stop()).toBe(0);
  }, 60_000);

  it("enforces verifier-3 regressions: idle ACP reaping on tasks.delete/agents.delete, pending_commit guards, filtered usage turnCount, busy conversations.update archive guard, and executable-only runtimes.list", async () => {
    expect(existsSync(bloodServerBin)).toBe(true);
    const tmpDir = mkdtempSync(`${tempBaseDir}/yuki-w10-reg-`);
    cleanups.push(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    // Controlled PATH directory for Finding 5 (runtimes.list):
    // - `claude` is a directory (must NOT be installed)
    // - `codex` is a 0644 non-executable regular file (must NOT be installed)
    // - `qwen` is a 0755 executable regular file (MUST be installed)
    // - `pi` is absent (must NOT be forced installed:true in standalone Blood Host)
    const fakeBinDir = `${tmpDir}/fake-bin`;
    mkdirSync(`${fakeBinDir}/claude`, { recursive: true });
    writeFileSync(`${fakeBinDir}/codex`, "#!/bin/sh\necho hi\n", {
      mode: 0o644,
    });
    chmodSync(`${fakeBinDir}/codex`, 0o644);
    writeFileSync(`${fakeBinDir}/qwen`, "#!/bin/sh\necho hi\n", {
      mode: 0o755,
    });
    chmodSync(`${fakeBinDir}/qwen`, 0o755);

    const dataDir = `${tmpDir}/data`;
    const readyFile = `${tmpDir}/ready.json`;
    const token = "wave10-regression-secret-token-2026-abcdef";

    const host = await spawnStandaloneHost({
      dataDir,
      readyFile,
      token,
      extraEnv: { PATH: fakeBinDir },
    });
    cleanups.push(async () => {
      await host.stop();
    });

    const client = await ParityWireClient.connect(host.wsUrl, token);
    cleanups.push(async () => {
      await client.close();
    });
    await client.hello();

    // Finding 5: runtimes.list must reject directories, 0644 files, and unbundled pi.
    const rtRes = await client.callOk("runtimes", "list", {});
    const rtById = new Map<string, Record<string, unknown>>();
    for (const item of arrayField(rtRes, "runtimes")) {
      if (isRecord(item)) {
        rtById.set(stringField(item, "id"), item);
      }
    }
    expect(rtById.get("claude")?.installed).toBe(false);
    expect(rtById.get("codex")?.installed).toBe(false);
    expect(rtById.get("pi")?.installed).toBe(false);
    expect(rtById.get("qwen")?.installed).toBe(true);
    expect(rtById.get("qwen")?.commandPath).toBe(`${fakeBinDir}/qwen`);

    // Setup entities.
    await client.callOk("projects", "create", {
      id: "p-reg",
      name: "Regression Project",
    });
    await client.callOk("agents", "create", {
      id: "ag-reap",
      name: "ReapAgent",
      runtime: "codex",
    });
    await client.callOk("conversations", "create", {
      id: "c-reap",
      projectId: "p-reg",
      name: "Reap Chat",
    });
    await client.callOk("tasks", "create", {
      id: "t-reap",
      projectId: "p-reg",
      title: "Reap Task",
      assigneeAgent: "ag-reap",
    });

    // Finding 1: idle live ACP child from completed tasks.run MUST be reaped on tasks.delete!
    client.subscribe("tasks.t-reap");
    await delayMs(30);
    let evStart = client.frames.length;
    const taskRunRes = await client.callOk("tasks", "run", {
      taskId: "t-reap",
      prompt: "hello task reap",
      cwd: tmpDir,
    });
    const taskPid = numberField(taskRunRes, "childPid");
    await client.waitForFrame(
      (f) =>
        f.type === "event" &&
        f.name === "chat:turn_ended" &&
        f.target === "tasks.t-reap",
      10_000,
      evStart,
    );
    expect(isPidAlive(taskPid)).toBe(true);
    const msBeforeTaskDel = await client.callOk("machines", "status", {});
    expect(numberField(msBeforeTaskDel, "liveSessions")).toBe(1);

    await client.callOk("tasks", "delete", { taskId: "t-reap" });
    await delayMs(150);
    expect(isPidAlive(taskPid)).toBe(false);
    const msAfterTaskDel = await client.callOk("machines", "status", {});
    expect(numberField(msAfterTaskDel, "liveSessions")).toBe(0);

    // Finding 4: usage.summary MUST filter turnCount by active query filters!
    const sumMissProvider = await client.callOk("usage", "summary", {
      provider: "nonexistent-provider",
    });
    expect(numberField(sumMissProvider, "requestCount")).toBe(0);
    expect(numberField(sumMissProvider, "turnCount")).toBe(0);
    const sumMissAgent = await client.callOk("usage", "summary", {
      agentId: "no-such-agent",
    });
    expect(numberField(sumMissAgent, "requestCount")).toBe(0);
    expect(numberField(sumMissAgent, "turnCount")).toBe(0);

    // Finding 2: idle live ACP child from completed chat.send MUST be reaped on agents.delete!
    client.subscribe("conversations.c-reap");
    await delayMs(30);
    evStart = client.frames.length;
    const chatRes = await client.callOk("chat", "send", {
      conversationId: "c-reap",
      agentId: "ag-reap",
      runtime: "codex",
      model: "gpt-5",
      cwd: tmpDir,
      text: "hello agent reap",
    });
    const chatPid = numberField(chatRes, "childPid");
    await client.waitForFrame(
      (f) =>
        f.type === "event" &&
        f.name === "chat:turn_ended" &&
        f.target === "conversations.c-reap",
      10_000,
      evStart,
    );
    expect(isPidAlive(chatPid)).toBe(true);

    await client.callOk("agents", "delete", { agentId: "ag-reap" });
    await delayMs(150);
    expect(isPidAlive(chatPid)).toBe(false);
    const msAfterAgentDel = await client.callOk("machines", "status", {});
    expect(numberField(msAfterAgentDel, "liveSessions")).toBe(0);

    // Finding 6: conversations.update({ archived: true }) MUST enforce busy-turn guard just like conversations.archive!
    await client.callOk("agents", "create", {
      id: "ag-busy",
      name: "BusyAgent",
      runtime: "codex",
    });
    await client.callOk("conversations", "create", {
      id: "c-busy",
      projectId: "p-reg",
      name: "Busy Chat",
    });
    const busyChat = await client.callOk("chat", "send", {
      conversationId: "c-busy",
      agentId: "ag-busy",
      runtime: "codex",
      model: "gpt-5",
      cwd: tmpDir,
      text: "delayed-turn:15000",
    });
    const busySid = stringField(busyChat, "sessionId");
    const busyPid = numberField(busyChat, "childPid");
    expect(isPidAlive(busyPid)).toBe(true);

    await client.callErr(
      "conversations",
      "archive",
      { conversationId: "c-busy" },
      "conversation_busy",
    );
    await client.callErr(
      "conversations",
      "update",
      { conversationId: "c-busy", archived: true },
      "conversation_busy",
    );

    const verifyUnreadableSessionGuard = async (
      wire: ParityWireClient,
      projectId: string,
    ): Promise<void> => {
      await wire.callOk("projects", "update", { projectId, archived: true });
      const db = openDatabase(`${dataDir}/yuki.sqlite`);
      try {
        db.prepare(
          "UPDATE session SET cwd=CAST(x'FF' AS TEXT) WHERE project_id=?",
        ).run(projectId);
        await wire.callErr("projects", "delete", { projectId }, "db_error");
        expect(
          db
            .prepare("SELECT deleted_at FROM project WHERE id=?")
            .get(projectId),
        ).toEqual({ deleted_at: null });
        db.prepare("UPDATE session SET cwd=? WHERE project_id=?").run(
          tmpDir,
          projectId,
        );
      } finally {
        db.close();
      }
    };
    await verifyUnreadableSessionGuard(client, "p-reg");
    await client.callOk("sessions", "cancel", { sessionId: busySid });
    await delayMs(150);
    expect(isPidAlive(busyPid)).toBe(false);
    // After cancel, archiving via conversations.update succeeds cleanly.
    const archivedAfterCancel = await client.callOk("conversations", "update", {
      conversationId: "c-busy",
      archived: true,
    });
    expect(recordField(archivedAfterCancel, "conversation").archived).toBe(
      true,
    );

    await client.close();
    expect(await host.stop()).toBe(0);

    // Finding 1/2/3/6: REAL pending_commit guard across projects.delete, conversations.delete,
    // conversations.archive, conversations.update({ archived: true }), agents.delete, and tasks.delete!
    // Inject a temporary SQLite BEFORE INSERT trigger on `usage` so live turn commit fails once
    // and leaves `sess.pending_commit = .Some(...)` in the running standalone Blood Host.
    const pcDbPath = `${dataDir}/yuki.sqlite`;
    const pcDb = openDatabase(pcDbPath);
    try {
      pcDb
        .prepare(
          "CREATE TRIGGER fail_usage_commit BEFORE INSERT ON usage BEGIN SELECT RAISE(ABORT, 'simulated_commit_fail'); END",
        )
        .run();
    } finally {
      pcDb.close();
    }

    const hostPc = await spawnStandaloneHost({
      dataDir,
      readyFile: `${tmpDir}/ready-pc.json`,
      token,
    });
    cleanups.push(async () => {
      await hostPc.stop();
    });
    const clientPc = await ParityWireClient.connect(hostPc.wsUrl, token);
    cleanups.push(async () => {
      await clientPc.close();
    });
    await clientPc.hello();

    await clientPc.callOk("projects", "create", {
      id: "p-pc",
      name: "Pending Commit Project",
    });
    await clientPc.callOk("agents", "create", {
      id: "ag-pc",
      name: "PendingAgent",
      runtime: "codex",
    });
    await clientPc.callOk("conversations", "create", {
      id: "c-pc",
      projectId: "p-pc",
      name: "Pending Chat",
    });
    await clientPc.callOk("tasks", "create", {
      id: "t-pc",
      projectId: "p-pc",
      title: "Pending Task",
      assigneeAgent: "ag-pc",
    });

    clientPc.subscribe("conversations.c-pc");
    clientPc.subscribe("tasks.t-pc");
    await delayMs(30);

    // Chat turn ends with committed: false -> leaves pending_commit on c-pc / p-pc / ag-pc.
    const pcChatStart = clientPc.frames.length;
    await clientPc.callOk("chat", "send", {
      conversationId: "c-pc",
      agentId: "ag-pc",
      runtime: "codex",
      model: "gpt-5",
      cwd: tmpDir,
      text: "trigger pending commit chat",
    });
    const pcChatEnd = await clientPc.waitForFrame(
      (f) =>
        f.type === "event" &&
        f.name === "chat:turn_ended" &&
        f.target === "conversations.c-pc",
      10_000,
      pcChatStart,
    );
    expect(recordField(pcChatEnd, "data").committed).toBe(false);

    // Task turn ends with committed: false -> leaves pending_commit on t-pc.
    const pcTaskStart = clientPc.frames.length;
    await clientPc.callOk("tasks", "run", {
      taskId: "t-pc",
      prompt: "trigger pending commit task",
      cwd: tmpDir,
    });
    const pcTaskEnd = await clientPc.waitForFrame(
      (f) =>
        f.type === "event" &&
        f.name === "chat:turn_ended" &&
        f.target === "tasks.t-pc",
      10_000,
      pcTaskStart,
    );
    expect(recordField(pcTaskEnd, "data").committed).toBe(false);

    // EVERY destructive/archive op touching a pending_commit session MUST refuse with `commit_pending`!
    await clientPc.callErr(
      "projects",
      "delete",
      { projectId: "p-pc" },
      "commit_pending",
    );
    await clientPc.callErr(
      "conversations",
      "delete",
      { conversationId: "c-pc" },
      "commit_pending",
    );
    await clientPc.callErr(
      "conversations",
      "archive",
      { conversationId: "c-pc" },
      "commit_pending",
    );
    await clientPc.callErr(
      "conversations",
      "update",
      { conversationId: "c-pc", archived: true },
      "commit_pending",
    );
    await clientPc.callErr(
      "agents",
      "delete",
      { agentId: "ag-pc" },
      "commit_pending",
    );
    await clientPc.callErr(
      "tasks",
      "delete",
      { taskId: "t-pc" },
      "commit_pending",
    );

    await clientPc.callErr(
      "tasks",
      "update",
      { taskId: "t-pc", status: "cancelled", expectedCancelledIds: [] },
      "commit_pending",
    );

    await verifyUnreadableSessionGuard(clientPc, "p-pc");
    await clientPc.close();
    await hostPc.stop();
  }, 60_000);
});
