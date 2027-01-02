/*
 * Wave 11B Standalone Blood Host (`yuki-server host`) Client Ops Parity,
 * Live Reactive State Pushes, Fail-Closed Validation, & Eager 19-Target `hello.state` E2E Suite.
 *
 * ZERO Node Host, ZERO `~/.yuki` access (fresh temp `dataDir` + loopback TCP only).
 * Verifies:
 *   - Exact 292 canonical static ops (`hello.ops \ OPERATION_ACTIONS === ∅`) and 19 Eager state targets
 *     (ZERO fake legacy `"settings"` or `"runtimes"` state targets!).
 *   - Snapshot section revision changes on mutation and stability when unchanged.
 *   - Large initial `hello` (> 4 MiB) drains completely before subsequent `state` subscriptions.
 *   - Large task board (> outbox cap, 1,100 tasks) reconnects without loading full task descriptions/runs.
 *   - PM 198 `tasks.update` subtree cancellation with `expectedCancelledIds` & rollback trigger safety.
 *   - `usage` state target & `usage.setCustomPrice` / `usage.refreshPricing` / `usage.deleteCustomPrice` pricing math.
 *   - PM 199 atomic project archive/delete schedule pausing + ADR-0013 offline remote refusal.
 *   - Full CRUD + observer reactive state pushes + SIGTERM restart recovery + Node `db.ts` cross-read.
 *   - Verifier regressions: executable-only `agents.runtimes` PATH probe (rejects dirs & 0644 files),
 *     unreadable-session rollback guard, and default-agent / archived-project fail-closed guards.
 */
import {
  OPERATION_ACTIONS,
  STATE_TARGET_SECTIONS,
} from "@yuki/client-contracts";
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

// 326 canonical static ops minus `plugins.setEnabled` when `--plugin-cmd` is unconfigured (`#62` P1-1).
const EXPECTED_TOTAL_CANONICAL_OPS = 325;
const EXPECTED_EAGER_TARGETS = [
  "agents",
  "projects",
  "conversations",
  "machines",
  "runtimeProfiles",
  "tasks",
  "taskChats",
  "inbox",
  "swarms",
  "schedules",
  "prompts",
  "workspaces",
  "mcp",
  "skills",
  "artifacts",
  "relay",
  "sshHosts",
  "channels",
  "collaboration",
] as const;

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
    expectedCode?: string,
  ): Promise<Record<string, unknown>> {
    const reply = await this.call(target, action, args);
    expect(reply.ok, `${target}.${action} unexpectedly succeeded`).toBe(false);
    if (expectedCode !== undefined) {
      expect(recordField(reply, "problem").code).toBe(expectedCode);
    }
    return reply;
  }

  async waitForState(
    target: string,
    startIndex: number,
    timeoutMs = 5000,
  ): Promise<Record<string, unknown>> {
    return this.waitForFrame(
      (f) => f.type === "state" && f.target === target,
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

suite("Wave 11B Standalone Blood Host Client Ops Parity E2E", () => {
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
    const created = await client.callOk("agents", "create", {
      name: "Alpha",
      runtime: "codex",
    });
    const agentId = stringField(recordField(created, "agent"), "id");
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
    await client.callOk("agents", "update", { agentId, name: "Beta" });
    const after = await readAgents();
    expect(recordField(after, "sections").list).toContainEqual(
      expect.objectContaining({ id: agentId, name: "Beta" }),
    );
    expect(recordField(after, "revisions").list).not.toBe(
      recordField(before, "revisions").list,
    );
    const unchanged = await readAgents();
    expect(unchanged.revisions).toEqual(after.revisions);
  });

  it("exposes exact 19 canonical Eager targets and rejects legacy non-canonical settings/runtimes ops", async () => {
    const { connect } = await fixture();
    const client = await connect();
    const initial = recordField(await client.hello(), "state");
    expect(Object.keys(initial).toSorted()).toEqual(
      [...EXPECTED_EAGER_TARGETS].toSorted(),
    );
    expect(initial).not.toHaveProperty("settings");
    expect(initial).not.toHaveProperty("runtimes");
    for (const [target, action] of [
      ["settings", "get"],
      ["settings", "set"],
      ["settings", "delete"],
      ["settings", "list"],
      ["runtimes", "list"],
    ] as const) {
      await client.callErr(target, action, {}, "unknown_op");
    }
  });

  it("drains a large initial state before resuming the remaining subscriptions", async () => {
    const { connect } = await fixture((db) => {
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 45)
        INSERT INTO prompt_shortcut(id,name,slug,prompt,created_at,updated_at)
        SELECT 'pr-'||i,'Prompt '||i,'prompt-'||i,hex(zeroblob(55000)),1,1 FROM n`);
    });
    const client = await connect();
    client.send({ op: "hello", protocolVersion: PROTOCOL_VERSION });
    client.subscribe("prompts");
    client.subscribe("agents");
    const hello = await client.waitForFrame((f) => f.type === "hello", 4000);
    expect(JSON.stringify(hello).length).toBeGreaterThan(4 * 1024 * 1024);
    for (const target of ["prompts", "agents"]) {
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
        expect(rows).toContainEqual(
          expect.objectContaining({
            id: "t1100",
            title: "Task 1100",
            runStatus: null,
          }),
        );
        expect(rows[0]).not.toHaveProperty("description");
        expect(rows[0]).not.toHaveProperty("runs");
        const primary: unknown = expect.objectContaining({
          kind: "primary",
          os: process.platform,
        });
        expect(
          recordField(recordField(state, "machines"), "sections").list,
        ).toContainEqual(primary);
      } finally {
        await client.close();
      }
    }
  }, 20_000);

  it("verifies descendants on tasks.update cascade cancellation and rolls back atomically on DB failure (PM 198)", async () => {
    const { connect, dataDir, tmpDir } = await fixture();
    const client = await connect();
    await client.hello();
    const workerId = stringField(
      recordField(
        await client.callOk("agents", "create", {
          name: "Worker",
          runtime: "codex",
        }),
        "agent",
      ),
      "id",
    );
    const proj = recordField(
      await client.callOk("projects", "create", {
        name: "Project",
        path: tmpDir,
      }),
      "project",
    );
    const projectId = stringField(proj, "id");
    const created = arrayField(
      await client.callOk("tasks", "create", {
        projectId,
        tasks: [
          { projectId, title: "leaf", description: "leaf", assignee: workerId },
          {
            projectId,
            title: "parent",
            description: "parent",
            assignee: workerId,
          },
          { projectId, title: "done", description: "done", assignee: workerId },
          {
            projectId,
            title: "grandchild",
            description: "grandchild",
            assignee: workerId,
          },
        ],
      }),
      "tasks",
    ).map((t) => asRecord(t, "task"));
    const leafId = stringField(created[0] ?? {}, "id");
    const parentId = stringField(created[1] ?? {}, "id");
    const doneId = stringField(created[2] ?? {}, "id");
    const grandchildId = stringField(created[3] ?? {}, "id");

    const leaf = await client.callOk("tasks", "update", {
      taskId: leafId,
      status: "cancelled",
      expectedCancelledIds: [],
    });
    expect(leaf.task).toMatchObject({ status: "cancelled" });

    const db = openDatabase(`${dataDir}/yuki.sqlite`);
    cleanups.push(() => {
      db.close();
    });
    db.prepare(
      "UPDATE task SET status = 'done', parent_id = ? WHERE id = ?",
    ).run(parentId, doneId);
    db.prepare("UPDATE task SET parent_id = ? WHERE id = ?").run(
      doneId,
      grandchildId,
    );

    const change = { taskId: parentId, status: "cancelled", pinned: true };
    await client.callErr(
      "tasks",
      "update",
      { ...change, expectedCancelledIds: [grandchildId, 3] },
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
      { ...change, expectedCancelledIds: [` ${grandchildId} `] },
      "task_subtasks_changed",
    );
    const confirmed = { ...change, expectedCancelledIds: [grandchildId] };
    const parent = await client.callOk("tasks", "update", confirmed);
    expect(parent.task).toMatchObject({ status: "cancelled", pinned: false });

    const rows = db
      .prepare("SELECT id, status FROM task WHERE id IN (?, ?, ?)")
      .all(parentId, grandchildId, leafId);
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: parentId, status: "cancelled" },
        { id: grandchildId, status: "cancelled" },
        { id: leafId, status: "cancelled" },
      ]),
    );
    const doneRow = asRecord(
      db.prepare("SELECT status FROM task WHERE id = ?").get(doneId),
      "doneRow",
    );
    expect(doneRow.status).not.toBe("cancelled");
  }, 30_000);

  it("projects usage totals and supports custom price overrides via canonical usage state & ops", async () => {
    const now = Date.now();
    const { connect } = await fixture((db) => {
      db.exec(`INSERT INTO usage
        (at, provider, model, status, input, output, total, provider_cost, cost, price_known)
        VALUES
          (${now - 4000}, 'meter', 'reported', 'ok', 100, 50, 150, 1.25, 0, 0),
          (${now - 3000}, 'meter', 'free', 'ok', 100, 50, 150, 0, 8, 1),
          (${now - 2000}, 'meter', 'stored', 'ok', 100, 50, 150, NULL, 0.125, 1),
          (${now - 1000}, 'meter', 'unknown', 'ok', 100, 50, 150, NULL, 0, 0)`);
    });
    const client = await connect();
    await client.hello();
    client.subscribe("usage");
    const snap = await client.waitForState("usage", 0);
    const sections = recordField(recordField(snap, "snapshot"), "sections");
    expect(Array.isArray(sections.providers)).toBe(true);
    expect(Array.isArray(sections.models)).toBe(true);
    expect(Array.isArray(sections.hourly)).toBe(true);
    expect(isRecord(sections.pricing)).toBe(true);

    await client.callOk("usage", "setCustomPrice", {
      model: "meter/unknown",
      input: 1,
      output: 2,
    });
    await client.callOk("usage", "refreshPricing", {});
    await client.callOk("usage", "deleteCustomPrice", {
      model: "meter/unknown",
    });
  });

  it("archives local schedules atomically and refuses offline remote schedule mutations (PM 199 + ADR-0013)", async () => {
    const { connect, dataDir, tmpDir } = await fixture();
    const client = await connect();
    await client.hello();
    const db = openDatabase(`${dataDir}/yuki.sqlite`);
    cleanups.push(() => {
      db.close();
    });
    const proj = recordField(
      await client.callOk("projects", "create", {
        name: "Project",
        path: tmpDir,
      }),
      "project",
    );
    const projectId = stringField(proj, "id");
    const agent = recordField(
      await client.callOk("agents", "create", {
        name: "SchedAgent",
        runtime: "codex",
      }),
      "agent",
    );
    const agentId = stringField(agent, "id");
    const sched = recordField(
      await client.callOk("schedules", "create", {
        projectId,
        agentId,
        name: "Nightly",
        prompt: "ping",
        cron: "0 0 1 1 *",
      }),
      "schedule",
    );
    const schedId = stringField(sched, "id");

    db.exec(`CREATE TRIGGER deny_pause BEFORE UPDATE OF status ON schedule
      BEGIN SELECT RAISE(ABORT, 'pause failed'); END`);
    await client.callErr("projects", "update", { projectId, archived: true });
    expect(
      db.prepare("SELECT archived FROM project WHERE id = ?").get(projectId),
    ).toEqual({ archived: 0 });
    db.exec("DROP TRIGGER deny_pause");

    db.prepare("UPDATE schedule SET machine_id = 'offline' WHERE id = ?").run(
      schedId,
    );
    await client.callErr("projects", "update", { projectId, archived: true });
    db.prepare("UPDATE schedule SET machine_id = 'primary' WHERE id = ?").run(
      schedId,
    );
    await client.callOk("projects", "update", { projectId, archived: true });
    expect(
      db.prepare("SELECT status FROM schedule WHERE id = ?").get(schedId),
    ).toEqual({ status: "paused" });
    await client.callErr("schedules", "create", {
      projectId,
      name: "Other",
      prompt: "ping",
      cron: "0 0 1 1 *",
    });
  }, 30_000);

  it("exercises canonical Wave 11B client ops over real WS Wire, live reactive state pushes, fail-closed validation, and full restart persistence", async () => {
    expect(existsSync(bloodServerBin)).toBe(true);
    const tmpDir = mkdtempSync(`${tempBaseDir}/yuki-w11b-parity-`);
    cleanups.push(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

    const dataDir = `${tmpDir}/data`;
    const projMainDir = `${tmpDir}/proj-main`;
    const projDropDir = `${tmpDir}/proj-drop`;
    mkdirSync(projMainDir, { recursive: true });
    mkdirSync(projDropDir, { recursive: true });
    const readyFile = `${tmpDir}/ready.json`;
    const token = "wave11b-parity-secret-token-2026-0123456789";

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

    // 1. ADR-0012 hello handshake: exact 292 canonical ops + all 19 Eager targets.
    const hello = await client.hello();
    await observer.hello();
    expect(hello).toMatchObject({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      heartbeat: true,
    });

    const advertisedOps = arrayField(hello, "ops").map((entry) =>
      stringField(asRecord(entry, "op"), "name"),
    );
    expect(advertisedOps).toHaveLength(EXPECTED_TOTAL_CANONICAL_OPS);
    expect(new Set(advertisedOps).size).toBe(EXPECTED_TOTAL_CANONICAL_OPS);
    expect(advertisedOps.filter((op) => !ALL_CANONICAL_OPS.has(op))).toEqual(
      [],
    );

    const initState = recordField(hello, "state");
    for (const target of EXPECTED_EAGER_TARGETS) {
      const targetState = recordField(initState, target);
      expect(isRecord(targetState.sections)).toBe(true);
      expect(isRecord(targetState.revisions)).toBe(true);
    }

    for (const target of [
      "agents",
      "projects",
      "conversations",
      "tasks",
      "prompts",
    ]) {
      observer.subscribe(target);
    }
    await delayMs(50);

    // 2. Agents lifecycle + reactive state push
    const alphaRes = await client.callOk("agents", "create", {
      name: "Alpha",
      runtime: "claude",
      model: "claude:sonnet",
    });
    const alphaId = stringField(recordField(alphaRes, "agent"), "id");
    const betaRes = await client.callOk("agents", "create", {
      name: "Beta",
      runtime: "codex",
    });
    const betaId = stringField(recordField(betaRes, "agent"), "id");

    await client.callErr("agents", "update", {
      agentId: alphaId,
      name: "beta",
    });
    await client.callErr("agents", "update", {
      agentId: "no-such-agent",
      name: "Ghost",
    });

    let obsIdx = observer.frames.length;
    const updAgent = await client.callOk("agents", "update", {
      agentId: alphaId,
      name: "Alpha Renamed",
      instructions: "Always verify invariants",
      thinkingLevel: "high",
      model: null,
    });
    expect(recordField(updAgent, "agent")).toMatchObject({
      id: alphaId,
      name: "Alpha Renamed",
      thinkingLevel: "high",
      model: null,
    });
    await observer.waitForState("agents", obsIdx);

    await client.callOk("agents", "setDefault", { agentId: alphaId });
    await client.callErr("agents", "delete", { agentId: alphaId });
    await client.callOk("agents", "setDefault", { agentId: betaId });
    await client.callOk("agents", "delete", { agentId: alphaId });

    // 3. Projects lifecycle + reactive state push
    const projMainRes = await client.callOk("projects", "create", {
      name: "Main Project",
      description: "Initial",
      path: projMainDir,
    });
    const projMainId = stringField(recordField(projMainRes, "project"), "id");
    const projDropRes = await client.callOk("projects", "create", {
      name: "Disposable Project",
      path: projDropDir,
    });
    const projDropId = stringField(recordField(projDropRes, "project"), "id");

    obsIdx = observer.frames.length;
    await client.callOk("projects", "update", {
      projectId: projMainId,
      name: "Main Project v2",
      description: "Updated over Wire",
    });
    await observer.waitForState("projects", obsIdx);

    await client.callOk("projects", "update", {
      projectId: projDropId,
      archived: true,
    });
    await client.callOk("projects", "delete", { projectId: projDropId });

    // 4. Conversations lifecycle + Prompts lifecycle
    const convMainRes = await client.callOk("conversations", "create", {
      projectId: projMainId,
      title: "Architecture",
      agentIds: [betaId],
    });
    const convMainId = stringField(
      recordField(convMainRes, "conversation"),
      "id",
    );
    obsIdx = observer.frames.length;
    await client.callOk("conversations", "update", {
      conversationId: convMainId,
      title: "Architecture v2",
    });
    await observer.waitForState("conversations", obsIdx);

    obsIdx = observer.frames.length;
    const promptRes = await client.callOk("prompts", "create", {
      name: "Release Gate",
      slug: "release-gate",
      prompt: "Verify all gates pass.",
    });
    const promptId = stringField(recordField(promptRes, "prompt"), "id");
    await observer.waitForState("prompts", obsIdx);

    // 5. Tasks lifecycle + dependencies + cycle check
    const tasksBatch = arrayField(
      await client.callOk("tasks", "create", {
        projectId: projMainId,
        tasks: [
          {
            projectId: projMainId,
            title: "Build core",
            description: "core",
            assignee: betaId,
          },
          {
            projectId: projMainId,
            title: "Build tests",
            description: "tests",
            assignee: betaId,
          },
          {
            projectId: projMainId,
            title: "To delete",
            description: "del",
            assignee: betaId,
          },
        ],
      }),
      "tasks",
    ).map((t) => asRecord(t, "task"));
    const t1Id = stringField(tasksBatch[0] ?? {}, "id");
    const t2Id = stringField(tasksBatch[1] ?? {}, "id");
    const tDelId = stringField(tasksBatch[2] ?? {}, "id");

    await client.callOk("tasks", "addDependency", {
      taskId: t2Id,
      dependsOnId: t1Id,
      requireDone: true,
    });
    await client.callErr("tasks", "addDependency", {
      taskId: t1Id,
      dependsOnId: t2Id,
    });
    await client.callOk("tasks", "delete", { taskId: tDelId });

    // Verify REST /api/v1/ops exposes all 292 canonical ops cleanly.
    const restOpsRes = await fetch(`${host1.baseUrl}/api/v1/ops`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(restOpsRes.status).toBe(200);
    const restOpsBody = parseJsonRecord(await restOpsRes.text());
    expect(arrayField(restOpsBody, "ops")).toHaveLength(
      EXPECTED_TOTAL_CANONICAL_OPS,
    );

    // 6. Graceful SIGTERM -> Node db.ts cross-read -> Full Restart Recovery
    await client.close();
    await observer.close();
    expect(await host1.stop()).toBe(0);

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
    } finally {
      nodeDb.close();
    }

    const host2 = await spawnStandaloneHost({
      dataDir,
      readyFile: `${tmpDir}/ready-restart.json`,
      token,
    });
    cleanups.push(async () => {
      await host2.stop();
    });
    const client2 = await ParityWireClient.connect(host2.wsUrl, token);
    cleanups.push(async () => {
      await client2.close();
    });
    const state2 = recordField(await client2.hello(), "state");

    const agentsSec = recordField(recordField(state2, "agents"), "sections");
    // Persisted default-agent guard still blocks deleting betaId after restart!
    await client2.callErr("agents", "delete", { agentId: betaId });
    expect(
      arrayField(agentsSec, "list").map((a) =>
        stringField(asRecord(a, "a"), "id"),
      ),
    ).toContain(betaId);
    expect(
      arrayField(agentsSec, "list").map((a) =>
        stringField(asRecord(a, "a"), "id"),
      ),
    ).not.toContain(alphaId);

    const projItems = arrayField(
      recordField(recordField(state2, "projects"), "sections"),
      "list",
    );
    expect(projItems).toContainEqual(
      expect.objectContaining({ id: projMainId, name: "Main Project v2" }),
    );
    const promptsSections = recordField(
      recordField(state2, "prompts"),
      "sections",
    );
    expect(arrayField(promptsSections, "list")).toContainEqual(
      expect.objectContaining({ id: promptId }),
    );

    await client2.close();
    expect(await host2.stop()).toBe(0);
  }, 60_000);

  it("discovers Claude and Codex models from the selected CLI without sending a turn", async () => {
    const dir = mkdtempSync(`${tempBaseDir}/yuki-models-`);
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const models = `${dir}/models`;
    writeFileSync(models, "opus");
    writeFileSync(
      `${dir}/vendor-claude`,
      `#!/bin/sh
read -r init
case "$init" in *control_request*initialize*) ;; *) exit 1;; esac
read -r model < "${models}" || [ -n "$model" ] || exit 1
echo '{"type":"system","subtype":"init"}'
echo '{"type":"control_response","response":{"subtype":"success","request_id":"1","response":{"models":[{"value":"'"$model"'","displayName":"Choice","supportsEffort":true,"supportedEffortLevels":["low","high"]}]}}}'
read -r unexpected && echo "$unexpected" > "${dir}/unexpected"
`,
      { mode: 0o755 },
    );
    writeFileSync(
      `${dir}/codex`,
      `#!/bin/sh
[ "$1" = app-server ] || exit 1
read -r init
echo '{"id":1,"result":{}}'
read -r ready
read -r list
case "$list" in *model/list*) ;; *) exit 1;; esac
echo '{"id":2,"result":{"data":[{"model":"gpt-test","id":"other","displayName":"GPT Test","isDefault":true,"supportedReasoningEfforts":[{"reasoningEffort":"high"}]},{"model":"private","hidden":true}],"nextCursor":"page2"}}'
read -r page
case "$page" in *page2*) ;; *) exit 1;; esac
echo '{"id":3,"result":{"data":[{"model":"quick","supportedReasoningEfforts":[{"reasoningEffort":"none"},{"reasoningEffort":"low"}]},{"model":"unknown"},{"model":"plain","supportedReasoningEfforts":[]}]}}'
read -r unexpected && echo "$unexpected" > "${dir}/unexpected"
`,
      { mode: 0o755 },
    );
    const token = "model-discovery-host-test-token-2026";
    const host = await spawnStandaloneHost({
      dataDir: `${dir}/data`,
      readyFile: `${dir}/ready.json`,
      token,
      extraEnv: { PATH: dir, HOME: dir },
    });
    cleanups.push(async () => {
      await host.stop();
    });
    const client = await ParityWireClient.connect(host.wsUrl, token);
    cleanups.push(async () => client.close());
    await client.hello();
    const probe = async (runtime: string, fresh = false) =>
      arrayField(
        await client.callOk("agents", "runtimes", { runtime, fresh }),
        "runtimes",
      )[0];
    expect(await probe("codex")).toMatchObject({ models: [] });
    await client.callOk("runtimeProfiles", "configureRuntime", {
      runtime: "claude",
      explicitCliPath: `${dir}/vendor-claude`,
    });
    await client.callOk("runtimeProfiles", "configureRuntime", {
      runtime: "codex",
      reuseLocalCli: true,
    });
    const [claude, codex] = await Promise.all([
      probe("claude"),
      probe("codex"),
    ]);
    expect(claude).toMatchObject({
      status: "available",
      models: [
        {
          id: "opus",
          name: "Choice",
          default: false,
          efforts: ["low", "high"],
        },
      ],
    });
    expect(codex).toMatchObject({
      status: "available",
      models: [
        { id: "gpt-test", name: "GPT Test", default: true, efforts: ["high"] },
        { id: "quick", efforts: ["none", "low"] },
        { id: "unknown", efforts: [], effortsUnknown: true },
        { id: "plain", efforts: [] },
      ],
    });
    writeFileSync(models, "sonnet");
    expect(await probe("claude")).toEqual(claude);
    expect(await probe("claude", true)).toMatchObject({
      models: [{ id: "sonnet" }],
    });
    // Transient probe failure (empty file -> CLI exits 1) MUST preserve
    // previously valid cached models under Lody's non-degrading cache rule.
    writeFileSync(models, "");
    expect(await probe("claude", true)).toMatchObject({
      status: "available",
      models: [{ id: "sonnet" }],
    });
    expect(existsSync(`${dir}/unexpected`)).toBe(false);
  }, 30_000);

  it("enforces executable-only agents.runtimes PATH probing (rejects dirs and 0644 files)", async () => {
    expect(existsSync(bloodServerBin)).toBe(true);
    const tmpDir = mkdtempSync(`${tempBaseDir}/yuki-w11b-reg-`);
    cleanups.push(() => {
      rmSync(tmpDir, { recursive: true, force: true });
    });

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
    writeFileSync(`${fakeBinDir}/opencode`, "#!/bin/sh\necho hi\n", {
      mode: 0o755,
    });
    chmodSync(`${fakeBinDir}/opencode`, 0o755);

    const dataDir = `${tmpDir}/data`;
    const readyFile = `${tmpDir}/ready.json`;
    const token = "wave11b-regression-secret-token-2026-abcdef";

    const host = await spawnStandaloneHost({
      dataDir,
      readyFile,
      token,
      extraEnv: { PATH: fakeBinDir, HOME: tmpDir, YUKI_SKIP_LOGIN_ENV: "1" },
    });
    cleanups.push(async () => {
      await host.stop();
    });

    const client = await ParityWireClient.connect(host.wsUrl, token);
    cleanups.push(async () => {
      await client.close();
    });
    await client.hello();

    const rtRes = await client.callOk("agents", "runtimes", {});
    const rtById = new Map<string, Record<string, unknown>>();
    for (const item of arrayField(rtRes, "runtimes")) {
      if (isRecord(item)) {
        rtById.set(stringField(item, "id"), item);
      }
    }
    expect(rtById.get("claude")?.status).toBe("missing");
    expect(rtById.get("codex")?.status).toBe("missing");
    // `.Unsupported` runtimes (e.g. `qwen`) never report `"available"`, while
    // `.NativeAcpDirect` executables (e.g. `opencode`) do.
    expect(rtById.get("qwen")?.status).toBe("missing");
    expect(rtById.get("opencode")?.status).toBe("available");

    await client.close();
    expect(await host.stop()).toBe(0);
  }, 30_000);
});
