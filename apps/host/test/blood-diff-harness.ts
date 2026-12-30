/**
 * Shared Node Host vs Standalone Blood Host Side-by-Side Differential Harness (W13-12).
 *
 * Launches BOTH:
 * - Node Host via `startHost()`
 * - Standalone Blood Host via `launchStandaloneBloodHost()`
 * on identical cloned `0084` SQLite seed directories (temp dir only; NEVER touches `~/.yuki`),
 * connects BOTH via the real `@yuki/client-transport` `Wire`, validates args/results with
 * `runtime-schema-validator.ts`, and supports deterministic normalization, refusal checks,
 * HTTP checks, restart persistence, and `yuki-server db-check`.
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

export { WireError } from "@yuki/client-transport";

export const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
export const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
export const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

export const hasBloodBin =
  process.platform !== "win32" &&
  (requireBloodBin || existsSync(bloodServerBin));

export function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireStringField(
  obj: Record<string, unknown>,
  key: string,
): string {
  const val = obj[key];
  if (typeof val !== "string" || val === "") {
    throw new TypeError(
      `expected non-empty string '${key}', got ${String(val)}`,
    );
  }
  return val;
}

export function entityId(reply: unknown, key: string): string {
  if (!isRecord(reply) || !isRecord(reply[key])) {
    throw new TypeError(`expected '${key}' object in reply`);
  }
  return requireStringField(reply[key], "id");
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

export interface RealWireHandle {
  readonly wire: Wire;
  state(): WireState;
  readonly greeted: Promise<void>;
  close(): void;
}

export function connectRealWire(url: string): RealWireHandle {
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
  "sampledAt",
  "checkedAt",
  "expiresAt",
  "joinedAt",
  "lastPostAt",
  "at",
  "surfacedAt",
  "time",
  "since",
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
  "profileId",
  "artifactId",
  "attachmentId",
  "channelId",
  "swarmId",
  "relayHostId",
  "deviceId",
  "etag",
  "originMessageId",
  "messageId",
  "deleted",
]);

export interface NormalizeOptions {
  readonly stripPaths?: readonly string[] | undefined;
  readonly stripPorts?: readonly number[] | undefined;
}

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

export interface DbCheckSummary {
  readonly exitCode: number | null;
  readonly integrityCheck: string;
  readonly foreignKeyViolations: number;
  readonly stderr: string;
}

export interface HarnessCreateOptions {
  readonly seedDb?:
    | ((db: ReturnType<typeof openDatabase>, workDir: string) => void)
    | undefined;
}

export async function captureRefusal(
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

export function queryRows(
  dbPath: string,
  sql: string,
): Record<string, unknown>[] {
  const db = openDatabase(dbPath);
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

export class DifferentialHarness {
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

  static async create(
    options: HarnessCreateOptions = {},
  ): Promise<DifferentialHarness> {
    const rootDir = mkdtempSync(`${tempBaseDir}/yuki-w13-diff-`);
    const harness = new DifferentialHarness(rootDir);
    try {
      mkdirSync(harness.seedDir, { recursive: true, mode: 0o700 });
      mkdirSync(harness.nodeDataDir, { recursive: true, mode: 0o700 });
      mkdirSync(harness.bloodDataDir, { recursive: true, mode: 0o700 });
      mkdirSync(harness.projectWorkDir, { recursive: true, mode: 0o700 });

      execFileSync("git", ["init", "--quiet", harness.projectWorkDir]);

      const seedDbPath = `${harness.seedDir}/yuki.sqlite`;
      const db = openDatabase(seedDbPath);
      try {
        applyMigrations(db, loadMigrations(migrationsDir));
        options.seedDb?.(db, harness.projectWorkDir);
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

  async callBoth(
    target: string,
    action: string,
    nodeArgs: unknown,
    bloodArgs: unknown = nodeArgs,
  ): Promise<{
    readonly node: unknown;
    readonly blood: unknown;
    readonly argErrors: readonly unknown[];
    readonly nodeResultErrors: readonly unknown[];
    readonly bloodResultErrors: readonly unknown[];
  }> {
    const argErrors = [
      ...validateOperationArgs(target, action, nodeArgs),
      ...validateOperationArgs(target, action, bloodArgs),
    ];
    const [node, blood] = await Promise.all([
      this.callNode(target, action, nodeArgs),
      this.callBlood(target, action, bloodArgs),
    ]);
    return {
      node,
      blood,
      argErrors,
      nodeResultErrors: validateOperationResult(target, action, node),
      bloodResultErrors: validateOperationResult(target, action, blood),
    };
  }

  async refuseBoth(
    target: string,
    action: string,
    nodeArgs: unknown,
    bloodArgs: unknown = nodeArgs,
  ): Promise<{
    readonly nodeErr: WireError | null;
    readonly bloodErr: WireError | null;
  }> {
    const [nodeErr, bloodErr] = await Promise.all([
      captureRefusal(async () => this.callNode(target, action, nodeArgs)),
      captureRefusal(async () => this.callBlood(target, action, bloodArgs)),
    ]);
    return { nodeErr, bloodErr };
  }

  async fetchNode(path: string, init?: RequestInit): Promise<Response> {
    if (this.nodeHost === undefined) {
      throw new Error("Node Host is not running");
    }
    return fetch(`${this.nodeHost.url}${path}`, init);
  }

  async fetchBlood(path: string, init?: RequestInit): Promise<Response> {
    if (this.bloodHost === undefined) {
      throw new Error("Blood Host is not running");
    }
    return fetch(`${this.bloodHost.baseUrl}${path}`, init);
  }

  normalize(value: unknown): unknown {
    return normalizeDifferentialValue(value, {
      stripPaths: [
        this.nodeDataDir,
        this.bloodDataDir,
        this.projectWorkDir,
        this.rootDir,
      ],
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
