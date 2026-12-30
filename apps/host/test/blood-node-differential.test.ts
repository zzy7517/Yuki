/**
 * Node Host vs Standalone Blood Host Side-by-Side Differential Harness (`carbon-n7-design.md` §6.3 防线 4).
 *
 * Launches BOTH:
 * - Node Host via `startHost()`
 * - Standalone Blood Host via `launchStandaloneBloodHost()`
 * on identical cloned `0084` SQLite seed directories (temp dir only; NEVER touches `~/.yuki`),
 * connects BOTH through the REAL `@yuki/client-transport` `Wire` (no raw hand-rolled JSON),
 * validates payloads with the zero-duplication `TypeChecker` validator (`runtime-schema-validator.ts`),
 * normalizes only non-deterministic IDs/timestamps/ports/paths, and asserts response, refusal,
 * restart persistence, and `yuki-server db-check` / SQLite integrity equivalence across the
 * canonical overlapping ops (`agents.create`, `projects.create`, `conversations.create`,
 * `tasks.create`, `schedules.create`) — structured to scale cleanly across all 175 P0 ops in Wave 11B.
 */
import {
  Wire,
  WireError,
  initialWireState,
  type WireState,
} from "@yuki/client-transport";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  validateOperationArgs,
  validateOperationResult,
} from "../../../packages/client-contracts/test/runtime-schema-validator";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { startHost, type Host } from "../src/host";
import { CLAUDE, registryOf } from "./world";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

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

function decodeWsPayload(data: unknown): string | undefined {
  if (typeof data === "string") {
    return data;
  }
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
  return undefined;
}

interface RealWireHandle {
  readonly wire: Wire;
  state(): WireState;
  readonly greeted: Promise<void>;
  close(): void;
}

function connectRealWire(url: string): RealWireHandle {
  let state = initialWireState();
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
        rejectHello?.(new Error("wire failed before hello"));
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
    state: () => state,
    greeted,
    close: () => {
      wire.close();
    },
  };
}

/* --------------------------------------------------------------------------
 * Deterministic Differential Normalization (IDs, Timestamps, Ports, Temp Paths)
 * -------------------------------------------------------------------------- */

const TIMESTAMP_KEYS = new Set([
  "createdAt",
  "updatedAt",
  "lastSeenAt",
  "lastActivityAt",
  "lastMessageAt",
  "nextRunAt",
  "lastRunAt",
  "startedAt",
  "finishedAt",
  "pausedAt",
  "archivedAt",
  "deletedAt",
]);

const ID_KEYS = new Set([
  "id",
  "agentId",
  "machineId",
  "directAgentId",
  "stewardId",
  "leaderId",
  "executionConversationId",
  "projectIds",
  "directoryIds",
  "assigneeAgentId",
  "projectId",
  "homeProjectId",
  "primaryDirectoryId",
  "directoryId",
  "conversationId",
  "taskId",
  "scheduleId",
  "sessionId",
  "runId",
  "avatarSeed",
]);

export interface NormalizeOptions {
  readonly stripPaths?: readonly string[] | undefined;
  readonly stripPorts?: readonly number[] | undefined;
}

/**
 * Normalizes non-deterministic IDs, timestamps, temp paths, and ephemeral ports while preserving
 * intra-payload referential equality (identical IDs map to the same `$ID_N` placeholder).
 */
export function normalizeDifferentialValue(
  value: unknown,
  options: NormalizeOptions = {},
): unknown {
  const idMap = new Map<string, string>();
  let nextId = 1;

  const mapId = (raw: string): string => {
    const existing = idMap.get(raw);
    if (existing !== undefined) {
      return existing;
    }
    const token = `$ID_${String(nextId)}`;
    nextId += 1;
    idMap.set(raw, token);
    return token;
  };

  const scrubString = (text: string): string => {
    let out = text;
    for (const p of options.stripPaths ?? []) {
      if (p !== "") {
        out = out.replaceAll(p, "<TEMP_DIR>");
      }
    }
    for (const port of options.stripPorts ?? []) {
      out = out.replaceAll(`:${String(port)}`, ":<PORT>");
    }
    return out;
  };

  const walk = (node: unknown, key?: string): unknown => {
    if (node === null || node === undefined) {
      return node;
    }
    if (typeof node === "number") {
      if (key !== undefined && TIMESTAMP_KEYS.has(key)) {
        return node > 0 ? "<TIMESTAMP>" : node;
      }
      if (
        key === "port" ||
        (options.stripPorts !== undefined && options.stripPorts.includes(node))
      ) {
        return "<PORT>";
      }
      return node;
    }
    if (typeof node === "string") {
      if (key !== undefined && ID_KEYS.has(key) && node !== "") {
        return mapId(node);
      }
      if (key === "home") {
        return scrubString(node).replace(
          /(\/agents\/)([^/]+)$/u,
          (_, prefix: string, id: string) => prefix + mapId(id),
        );
      }
      return scrubString(node);
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, key));
    }
    if (isRecord(node)) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(node).toSorted()) {
        out[k] = walk(node[k], k);
      }
      return out;
    }
    return node;
  };

  return walk(value);
}

/* --------------------------------------------------------------------------
 * Reusable Differential Harness (`startHost` + `launchStandaloneBloodHost`)
 * -------------------------------------------------------------------------- */

interface DbCheckSummary {
  readonly exitCode: number | null;
  readonly integrityCheck: string;
  readonly foreignKeyViolations: number;
  readonly stderr: string;
}

class DifferentialHarness {
  readonly rootDir: string;
  readonly seedDir: string;
  readonly nodeDataDir: string;
  readonly bloodDataDir: string;
  readonly projectWorkDir: string;

  nodeHost: Host | undefined;
  bloodHost: StandaloneBloodHostHandle | undefined;
  nodeWire: RealWireHandle | undefined;
  bloodWire: RealWireHandle | undefined;

  private constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.seedDir = `${rootDir}/seed`;
    this.nodeDataDir = `${rootDir}/node-data`;
    this.bloodDataDir = `${rootDir}/blood-data`;
    this.projectWorkDir = `${rootDir}/workspace-alpha`;
  }

  static async create(): Promise<DifferentialHarness> {
    const rootDir = mkdtempSync(`${tempBaseDir}/yuki-diff-harness-`);
    const harness = new DifferentialHarness(rootDir);
    try {
      mkdirSync(harness.seedDir, { recursive: true, mode: 0o700 });
      mkdirSync(harness.nodeDataDir, { recursive: true, mode: 0o700 });
      mkdirSync(harness.bloodDataDir, { recursive: true, mode: 0o700 });
      mkdirSync(harness.projectWorkDir, { recursive: true, mode: 0o700 });

      execFileSync("git", ["init", "--quiet", harness.projectWorkDir]);

      // Build ONE canonical `0084` SQLite seed DB and clone it identically to both hosts.
      const seedDbPath = `${harness.seedDir}/yuki.sqlite`;
      const db = openDatabase(seedDbPath);
      try {
        applyMigrations(db, loadMigrations(migrationsDir));
      } finally {
        db.close();
      }
      copyFileSync(seedDbPath, `${harness.nodeDataDir}/yuki.sqlite`);
      copyFileSync(seedDbPath, `${harness.bloodDataDir}/yuki.sqlite`);

      await harness.startBoth();
      return harness;
    } catch (error) {
      await harness.dispose();
      throw error;
    }
  }

  async startBoth(): Promise<void> {
    this.nodeHost = await startHost({
      dataDir: this.nodeDataDir,
      port: 0,
      timer: false,
      taskRuns: false,
      localDaemon: false,
      runtimes: registryOf(CLAUDE),
    });
    this.bloodHost = await launchStandaloneBloodHost({
      dataDir: this.bloodDataDir,
      port: 0,
      bloodServerBin,
      sqliteLib: resolveTestSqliteLib(),
    });

    const nodeWsUrl = `${this.nodeHost.url.replace("http://", "ws://")}/ws`;
    this.nodeWire = connectRealWire(nodeWsUrl);
    this.bloodWire = connectRealWire(this.bloodHost.wsUrl);
    await Promise.all([this.nodeWire.greeted, this.bloodWire.greeted]);
  }

  async stopBoth(): Promise<void> {
    this.nodeWire?.close();
    this.nodeWire = undefined;
    this.bloodWire?.close();
    this.bloodWire = undefined;
    if (this.nodeHost !== undefined) {
      await this.nodeHost.stop().catch(() => undefined);
      this.nodeHost = undefined;
    }
    if (this.bloodHost !== undefined) {
      await this.bloodHost.stop().catch(() => undefined);
      this.bloodHost = undefined;
    }
  }

  async restartBoth(): Promise<void> {
    await this.stopBoth();
    await this.startBoth();
  }

  async callNode(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    if (this.nodeWire === undefined) {
      throw new Error("Node Wire client is not connected");
    }
    return this.nodeWire.wire.call(target, action, args);
  }

  async callBlood(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    if (this.bloodWire === undefined) {
      throw new Error("Blood Wire client is not connected");
    }
    return this.bloodWire.wire.call(target, action, args);
  }

  normalize(value: unknown): unknown {
    return normalizeDifferentialValue(value, {
      stripPaths: [this.nodeDataDir, this.bloodDataDir, this.projectWorkDir],
      stripPorts: [
        ...(this.nodeHost === undefined ? [] : [this.nodeHost.port]),
        ...(this.bloodHost === undefined ? [] : [this.bloodHost.port]),
      ],
    });
  }

  verifyDatabase(dbPath: string): DbCheckSummary {
    const db = openDatabase(dbPath);
    let integrityCheck = "";
    let foreignKeyViolations = -1;
    try {
      const integRow = db.prepare("PRAGMA integrity_check;").get();
      if (isRecord(integRow) && typeof integRow.integrity_check === "string") {
        integrityCheck = integRow.integrity_check;
      }
      const fkRows = db.prepare("PRAGMA foreign_key_check;").all();
      foreignKeyViolations = fkRows.length;
    } finally {
      db.close();
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    const sqliteLib = resolveTestSqliteLib();
    if (sqliteLib !== undefined) {
      env.YUKI_SQLITE_LIB = sqliteLib;
    }
    const check = spawnSync(
      bloodServerBin,
      ["db-check", "--db", dbPath, "--migrations-dir", migrationsDir],
      {
        cwd: repoRoot,
        env,
        encoding: "utf8",
      },
    );
    return {
      exitCode: check.status,
      integrityCheck,
      foreignKeyViolations,
      stderr: check.stderr.trim(),
    };
  }

  async dispose(): Promise<void> {
    await this.stopBoth();
    rmSync(this.rootDir, { recursive: true, force: true });
  }
}

function entityId(reply: unknown, key: string): string {
  if (!isRecord(reply) || !isRecord(reply[key])) {
    throw new TypeError(`expected '${key}' in reply`);
  }
  return requireStringField(reply[key], "id");
}

function requireStringField(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string" || val === "") {
    throw new TypeError(
      `expected non-empty string '${key}', got ${String(val)}`,
    );
  }
  return val;
}

async function captureRefusal(
  fn: () => Promise<unknown>,
): Promise<WireError | null> {
  try {
    await fn();
    return null;
  } catch (error) {
    if (error instanceof WireError) {
      return error;
    }
    throw error;
  }
}

function queryRows(dbPath: string, sql: string): Record<string, unknown>[] {
  const db = openDatabase(dbPath);
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

/* --------------------------------------------------------------------------
 * Suite
 * -------------------------------------------------------------------------- */

const activeHarnesses: DifferentialHarness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    if (harness !== undefined) {
      await harness.dispose();
    }
  }
});

describe("differential normalization utility", () => {
  it("normalizes dynamic IDs (preserving referential equality), timestamps, temp paths, and ports", () => {
    const a = normalizeDifferentialValue(
      {
        id: "agent-aaa",
        homeProjectId: "proj-111",
        createdAt: 1_700_000_000_001,
        updatedAt: 1_700_000_000_002,
        nested: { agentId: "agent-aaa", path: "/tmp/a/file.ts" },
        url: "http://127.0.0.1:41234/ws",
      },
      { stripPaths: ["/tmp/a"], stripPorts: [41_234] },
    );
    const b = normalizeDifferentialValue(
      {
        id: "uuid-999",
        homeProjectId: "proj-zzz",
        createdAt: 1_800_000_000_100,
        updatedAt: 1_800_000_000_200,
        nested: { agentId: "uuid-999", path: "/tmp/b/file.ts" },
        url: "http://127.0.0.1:59876/ws",
      },
      { stripPaths: ["/tmp/b"], stripPorts: [59_876] },
    );
    expect(a).toEqual(b);
  });
});

interface TaskRefs {
  projectId: string;
  agentId: string;
}
const conversationArgs = ({ projectId, agentId }: TaskRefs) => ({
  projectId,
  name: "Kickoff",
  agentIds: [agentId],
});
const taskArgs = ({ projectId, agentId }: TaskRefs) => ({
  projectId,
  tasks: [
    {
      title: "Ship differential oracle",
      description: "Compare Node and Blood side by side",
      assignee: agentId,
    },
  ],
});

const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

describe.skipIf(!hasBloodBin)(
  "Node Host vs Standalone Blood Host side-by-side differential oracle",
  () => {
    it("verifies equivalence across agents/projects/conversations/tasks/schedules create, invalid-arg refusals, restart persistence, and db-check", async () => {
      const harness = await DifferentialHarness.create();
      activeHarnesses.push(harness);

      const targets = [
        "agents",
        "projects",
        "conversations",
        "tasks",
        "schedules",
      ];
      for (const target of targets) {
        harness.nodeWire?.wire.subscribe(target);
        harness.bloodWire?.wire.subscribe(target);
      }
      async function create(
        target: string,
        nodeArgs: unknown,
        bloodArgs = nodeArgs,
      ) {
        for (const args of [nodeArgs, bloodArgs]) {
          expect(validateOperationArgs(target, "create", args)).toEqual([]);
        }
        const [node, blood] = await Promise.all([
          harness.callNode(target, "create", nodeArgs),
          harness.callBlood(target, "create", bloodArgs),
        ]);
        for (const reply of [node, blood]) {
          expect
            .soft(validateOperationResult(target, "create", reply), target)
            .toEqual([]);
        }
        expect
          .soft(harness.normalize(blood), target)
          .toEqual(harness.normalize(node));
        return { node, blood };
      }

      const agent = await create("agents", { name: "Kuro", runtime: "claude" });
      const nodeAgentId = entityId(agent.node, "agent");
      const bloodAgentId = entityId(agent.blood, "agent");
      const project = await create("projects", {
        path: harness.projectWorkDir,
        name: "Alpha",
      });
      const nodeProjectId = entityId(project.node, "project");
      const bloodProjectId = entityId(project.blood, "project");
      const nodeRefs = { projectId: nodeProjectId, agentId: nodeAgentId };
      const bloodRefs = { projectId: bloodProjectId, agentId: bloodAgentId };
      await create(
        "conversations",
        conversationArgs(nodeRefs),
        conversationArgs(bloodRefs),
      );
      await create("tasks", taskArgs(nodeRefs), taskArgs(bloodRefs));
      const localPath = `${harness.rootDir}/plain/subdir`;
      mkdirSync(localPath, { recursive: true });
      mkdirSync(`${harness.rootDir}/plain/.git`);
      const local = await create("projects", {
        path: localPath,
        name: "Plain",
      });
      await create(
        "tasks",
        taskArgs({ ...nodeRefs, projectId: entityId(local.node, "project") }),
        taskArgs({ ...bloodRefs, projectId: entityId(local.blood, "project") }),
      );
      const schedule = {
        name: "Morning Check",
        prompt: "Report repository status",
        cron: "0 9 * * *",
        timezone: "UTC",
      };
      await create(
        "schedules",
        { ...schedule, ...nodeRefs },
        { ...schedule, ...bloodRefs },
      );

      await Promise.all(
        targets.map(async (target) => {
          await expect
            .poll(
              () => {
                for (const client of [harness.nodeWire, harness.bloodWire]) {
                  const list = client?.state().targets[target]?.sections.list;
                  if (!Array.isArray(list) || list.length === 0) {
                    return false;
                  }
                }
                return true;
              },
              { message: target },
            )
            .toBe(true);
          const keys = (client: RealWireHandle | undefined) =>
            Object.keys(
              client?.state().targets[target]?.sections ?? {},
            ).toSorted();
          expect
            .soft(keys(harness.bloodWire), target)
            .toEqual(keys(harness.nodeWire));
        }),
      );

      // 6. Invalid-arg refusal equivalence (BOTH hosts must refuse cleanly)
      // ------------------------------------------------------------------
      const refusalCases: readonly {
        readonly label: string;
        readonly target: string;
        readonly action: string;
        readonly nodeArgs: unknown;
        readonly bloodArgs: unknown;
      }[] = [
        {
          label: "agents.create with empty name",
          target: "agents",
          action: "create",
          nodeArgs: { name: "", runtime: "claude" },
          bloodArgs: { name: "", runtime: "claude" },
        },
        {
          label: "conversations.create with nonexistent projectId",
          target: "conversations",
          action: "create",
          nodeArgs: {
            projectId: "proj-does-not-exist",
            name: "Ghost",
            agentIds: [nodeAgentId],
          },
          bloodArgs: {
            projectId: "proj-does-not-exist",
            name: "Ghost",
            agentIds: [bloodAgentId],
          },
        },
        {
          label: "tasks.create cannot override Git isolation",
          target: "tasks",
          action: "create",
          nodeArgs: { ...taskArgs(nodeRefs), workspace: "local" },
          bloodArgs: { ...taskArgs(bloodRefs), workspace: "local" },
        },
        {
          label: "tasks.create with empty/missing title",
          target: "tasks",
          action: "create",
          nodeArgs: {
            projectId: nodeProjectId,
            tasks: [{ title: "", assignee: nodeAgentId }],
          },
          bloodArgs: {
            projectId: bloodProjectId,
            tasks: [{ title: "", assignee: bloodAgentId }],
          },
        },
        {
          label: "schedules.create with invalid cron expression",
          target: "schedules",
          action: "create",
          nodeArgs: {
            name: "Bad Cron",
            prompt: "Never runs",
            projectId: nodeProjectId,
            agentId: nodeAgentId,
            cron: "not-a-cron",
            timezone: "UTC",
          },
          bloodArgs: {
            name: "Bad Cron",
            prompt: "Never runs",
            projectId: bloodProjectId,
            agentId: bloodAgentId,
            cron: "not-a-cron",
            timezone: "UTC",
          },
        },
      ];

      for (const rc of refusalCases) {
        const [nodeErr, bloodErr] = await Promise.all([
          captureRefusal(async () =>
            harness.callNode(rc.target, rc.action, rc.nodeArgs),
          ),
          captureRefusal(async () =>
            harness.callBlood(rc.target, rc.action, rc.bloodArgs),
          ),
        ]);
        expect(nodeErr, `Node must refuse: ${rc.label}`).toBeInstanceOf(
          WireError,
        );
        expect(bloodErr, `Blood must refuse: ${rc.label}`).toBeInstanceOf(
          WireError,
        );
        expect(nodeErr?.code).toBe("server");
        expect(bloodErr?.code).toBe("server");
        expect
          .soft(bloodErr?.problem?.code, rc.label)
          .toBe(nodeErr?.problem?.code);
      }

      // ------------------------------------------------------------------
      // 7. Restart persistence equivalence via fresh `@yuki/client-transport` Wire
      // ------------------------------------------------------------------
      await harness.restartBoth();

      const nodeState = harness.nodeWire?.state();
      const bloodState = harness.bloodWire?.state();
      expect(nodeState?.status).toBe("open");
      expect(bloodState?.status).toBe("open");

      const listNames = (
        state: WireState | undefined,
        target: string,
        field: "name" | "title",
      ): string[] => {
        const list = state?.targets[target]?.sections.list;
        if (!Array.isArray(list)) {
          return [];
        }
        return list
          .filter((item): item is Record<string, unknown> => isRecord(item))
          .map((item) => item[field])
          .filter((val): val is string => typeof val === "string");
      };

      expect(listNames(nodeState, "agents", "name")).toContain("Kuro");
      expect(listNames(bloodState, "agents", "name")).toContain("Kuro");

      expect(listNames(nodeState, "projects", "name")).toContain("Alpha");
      expect(listNames(bloodState, "projects", "name")).toContain("Alpha");

      expect(listNames(nodeState, "conversations", "name")).toContain(
        "Kickoff",
      );
      expect(listNames(bloodState, "conversations", "name")).toContain(
        "Kickoff",
      );

      expect(listNames(nodeState, "tasks", "title")).toContain(
        "Ship differential oracle",
      );
      expect(listNames(bloodState, "tasks", "title")).toContain(
        "Ship differential oracle",
      );

      // ------------------------------------------------------------------
      // 8. Clean shutdown + SQLite row parity + `yuki-server db-check` on BOTH DBs
      // ------------------------------------------------------------------
      await harness.stopBoth();

      const nodeDbPath = `${harness.nodeDataDir}/yuki.sqlite`;
      const bloodDbPath = `${harness.bloodDataDir}/yuki.sqlite`;

      const nodeCheck = harness.verifyDatabase(nodeDbPath);
      const bloodCheck = harness.verifyDatabase(bloodDbPath);

      expect(nodeCheck.integrityCheck).toBe("ok");
      expect(nodeCheck.foreignKeyViolations).toBe(0);
      expect(nodeCheck.exitCode, nodeCheck.stderr).toBe(0);

      expect(bloodCheck.integrityCheck).toBe("ok");
      expect(bloodCheck.foreignKeyViolations).toBe(0);
      expect(bloodCheck.exitCode, bloodCheck.stderr).toBe(0);

      // Persisted SQLite table equivalence for all 5 entity families
      const tableQueries: readonly {
        readonly label: string;
        readonly sql: string;
      }[] = [
        {
          label: "agent",
          sql: "SELECT name, runtime FROM agent WHERE deleted_at IS NULL ORDER BY name;",
        },
        {
          label: "project (non-agent_home)",
          sql: "SELECT name, archived FROM project WHERE kind != 'agent_home' AND deleted_at IS NULL ORDER BY name;",
        },
        {
          label: "conversation (user-created)",
          sql: "SELECT name, archived FROM conversation WHERE task_id IS NULL AND deleted_at IS NULL ORDER BY name;",
        },
        {
          label: "task",
          sql: "SELECT number, title, description FROM task WHERE archived_at IS NULL ORDER BY number;",
        },
        {
          label: "task workspace, executor and initial request",
          sql: `SELECT t.number, t.workspace_mode, d.path, a.name, m.text, m.status
                  FROM task t
                  JOIN task_workspace w ON w.task_id = t.id
                  JOIN directory d ON d.id = w.directory_id AND d.machine_id = t.machine_id
                  JOIN conversation c ON c.task_id = t.id AND c.scope = 'task'
                  JOIN conversation_directory cd ON cd.conversation_id = c.id AND cd.directory_id = d.id
                  JOIN participant p ON p.conversation_id = c.id AND p.agent_id = t.assignee_agent
                  JOIN agent a ON a.id = p.agent_id
                  JOIN message m ON m.conversation_id = c.id AND m.seq = 1 AND m.author = 'user'
                 ORDER BY t.number`,
        },
        {
          label: "schedule",
          sql: "SELECT name, prompt, cron, timezone, status FROM schedule ORDER BY name;",
        },
      ];

      for (const q of tableQueries) {
        const nodeRows = queryRows(nodeDbPath, q.sql);
        const bloodRows = queryRows(bloodDbPath, q.sql);
        expect(
          bloodRows,
          `persisted SQLite rows diverged for ${q.label}`,
        ).toEqual(nodeRows);
        expect(nodeRows.length).toBeGreaterThanOrEqual(1);
      }
    });
  },
);
