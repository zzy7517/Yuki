/*
 * Production Host Machine Library client & single-writer wiring over compiled Blood
 * `yuki-server library-serve` (N6 / T09).
 *
 * Guarantees:
 * - Zero Wasm FFI: communicates directly with native `yuki-server library-serve --db <path>`
 *   over framed NDJSON JSON-RPC 2.0 on stdio.
 * - Zero unhandled stream errors: attaches `error` listeners to `stdin`, `stdout`, and `stderr`.
 * - 4 MiB per-line frame cap on both outbound requests (fail-fast before write) and inbound
 *   responses (per-line + unterminated buffer guard).
 * - Single-flight bounded lazy respawn on unexpected worker exit (e.g. SIGKILL), strictly
 *   disabled after `shutdown()`.
 * - Fail-closed single-writer guard blocking any legacy TS writes on the same library SQLite DB
 *   while Blood owns it (zero dual writable state).
 */
import {
  defaultBloodServerBin,
  resolveBloodServiceBinary as resolveBloodLibraryBinary,
} from "../blood-server";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Store } from "@yuki/host-core/store";
import {
  type BloodCatalogStore,
  openBloodCatalog,
} from "./blood-catalog-store";
import { dirname, join, resolve as resolvePath } from "node:path";
import {
  BloodLibrarySingleWriterError,
  assertTsLibraryWriteAllowed,
  canonicalLibraryDbPath,
  claimBloodLibraryWriter,
  guardLegacyLibraryStore,
  releaseBloodLibraryWriter,
  type LegacyWritableLibraryStore,
} from "./blood-library-guard";

export { resolveBloodServiceBinary as resolveBloodLibraryBinary } from "../blood-server";

export {
  BloodLibrarySingleWriterError,
  assertTsLibraryWriteAllowed,
  guardLegacyLibraryStore,
  isBloodLibraryDbClaimed,
} from "./blood-library-guard";
export type { LegacyWritableLibraryStore } from "./blood-library-guard";

export type LibraryBackendMode = "ts" | "blood" | "auto";

export const BLOOD_LIBRARY_MAX_LINE_BYTES = 4_194_304;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 2000;
const TERM_GRACE_MS = 1000;
const MAX_STDERR_BYTES = 16_384;
const DEFAULT_MAX_UNEXPECTED_RESPAWNS = 3;

export interface BloodLibraryBackendConfig {
  /** Backend selection: `"auto"` (default on Linux x64), `"blood"`, or `"ts"`. */
  readonly backend?: LibraryBackendMode | undefined;
  /** Explicit path to compiled `yuki-server` binary. */
  readonly binPath?: string | undefined;
  /** Path to the Blood library SQLite DB (defaults to `<dataDir>/library/blood-library.sqlite`). */
  readonly dbPath?: string | undefined;
  /** Per-request NDJSON RPC timeout in milliseconds (default 15_000). */
  readonly timeoutMs?: number | undefined;
  /** Maximum unexpected worker respawns after initial start (default 3). */
  readonly maxUnexpectedRespawns?: number | undefined;
  /** SQLite busy timeout passed to `--busy-timeout-ms` (default 5000). */
  readonly busyTimeoutMs?: number | undefined;
}

export interface ResolvedBloodLibraryBackend {
  readonly kind: "blood";
  readonly binPath: string;
  readonly dbPath: string;
  readonly timeoutMs: number;
  readonly maxUnexpectedRespawns: number;
  readonly busyTimeoutMs: number;
}

export type ResolvedLibraryBackend =
  | ResolvedBloodLibraryBackend
  | { readonly kind: "ts" };

export interface BloodMcpKv {
  readonly key: string;
  readonly value: string;
}

export interface BloodMcpDef {
  readonly transport: "stdio" | "http" | "sse";
  readonly command: string | null;
  readonly args: readonly string[];
  readonly url: string | null;
  readonly env: readonly BloodMcpKv[];
  readonly headers: readonly BloodMcpKv[];
}

export interface BloodMcpRuntimeTarget {
  readonly runtime: string;
  readonly filePath: string;
  readonly format: "json" | "jsonc" | "toml";
  readonly writable?: boolean | undefined;
}

export interface BloodMcpAgentBinding {
  readonly agentId: string;
  readonly runtime: string;
  readonly onThisMachine: boolean;
}

export interface BloodMcpDiscoveredEntry {
  readonly runtime: string;
  readonly filePath: string;
  readonly name: string;
  readonly def: BloodMcpDef;
}

export interface BloodMcpCluster {
  readonly name: string;
  readonly primary: BloodMcpDiscoveredEntry;
  readonly fromRuntimes: readonly string[];
  readonly others: readonly BloodMcpDiscoveredEntry[];
}

export interface BloodMcpUnreadTarget {
  readonly runtime: string;
  readonly filePath: string;
  readonly refuseOverwrite: boolean;
}

export interface BloodMcpCatalogMatch {
  readonly serverId: string;
  readonly nativeRuntimes: readonly string[];
  readonly diffRuntimes: readonly string[];
}

export interface BloodMcpScanParams {
  readonly targets: readonly BloodMcpRuntimeTarget[];
  readonly machineId?: string | undefined;
}

export interface BloodMcpScanResult {
  readonly clusters: readonly BloodMcpCluster[];
  readonly unread: readonly BloodMcpUnreadTarget[];
  readonly matches: readonly BloodMcpCatalogMatch[];
  readonly unmatched: readonly BloodMcpCluster[];
}

export interface BloodMcpSyncOutcome {
  readonly writtenRuntimes: readonly string[];
  readonly retractedRuntimes: readonly string[];
  readonly preservedUserRuntimes: readonly string[];
  readonly retainedFailedRetracts: readonly string[];
  readonly conflicts: readonly string[];
  readonly errors: readonly string[];
}

export interface BloodMcpAppliedRecord {
  readonly runtime: string;
  readonly serverName: string;
  readonly serverId: string;
  readonly filePath: string;
  readonly updatedAt: number;
}

export interface BloodMcpUpsertParams {
  readonly machineId: string;
  readonly serverId: string;
  readonly name: string;
  readonly enabled?: boolean | undefined;
  readonly transport?: "stdio" | "http" | "sse" | undefined;
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly env?:
    | readonly BloodMcpKv[]
    | Readonly<Record<string, string>>
    | undefined;
  readonly headers?:
    | readonly BloodMcpKv[]
    | Readonly<Record<string, string>>
    | undefined;
  readonly targets?: readonly string[] | undefined;
  readonly disabledTools?: readonly string[] | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly runtimeTargets?: readonly BloodMcpRuntimeTarget[] | undefined;
  readonly agents?: readonly BloodMcpAgentBinding[] | undefined;
  readonly nowMs?: number | undefined;
}

export interface BloodMcpUpsertResult {
  readonly ok: true;
  readonly machineId: string;
  readonly serverId: string;
  readonly sync: BloodMcpSyncOutcome | null;
}

export interface BloodMcpRetractParams {
  readonly machineId: string;
  readonly serverId: string;
  readonly runtimeTargets: readonly BloodMcpRuntimeTarget[];
}

export interface BloodMcpRetractResult extends BloodMcpSyncOutcome {
  readonly ok: true;
  readonly machineId: string;
  readonly serverId: string;
  readonly remainingApplied: readonly BloodMcpAppliedRecord[];
}

export interface BloodMcpEffectiveToolsParams {
  readonly machineId: string;
  readonly runtime: string;
  readonly agentId?: string | undefined;
}

export interface BloodMcpEffectiveToolsResult {
  readonly machineId: string;
  readonly runtime: string;
  readonly agentId: string;
  readonly tools: readonly string[];
}

export interface BloodMcpServerRecord {
  readonly serverId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly def: BloodMcpDef;
  readonly targets: readonly string[];
  readonly disabledTools: readonly string[];
}

export interface BloodMcpListResult {
  readonly machineId: string;
  readonly servers: readonly BloodMcpServerRecord[];
  readonly applied: readonly BloodMcpAppliedRecord[];
}

export interface BloodSkillRuntimeRoot {
  readonly runtime: string;
  readonly dir: string;
  readonly readsShared: boolean;
}

export interface BloodSkillsScanParams {
  readonly roots: readonly BloodSkillRuntimeRoot[];
  readonly sharedDir?: string | undefined;
}

export interface BloodSkillNativeGroup {
  readonly realPath: string;
  readonly firstPath: string;
  readonly inShared: boolean;
  readonly nativeRuntimes: readonly string[];
  readonly places: readonly string[];
}

export interface BloodSkillsScanResult {
  readonly groups: readonly BloodSkillNativeGroup[];
}

export interface BloodSkillsUpsertParams {
  readonly machineId: string;
  readonly skillId: string;
  readonly folderName?: string | undefined;
  readonly skillMd?: string | undefined;
  readonly description?: string | undefined;
  readonly sourceKind?: string | undefined;
  readonly sourcePath: string;
  readonly nowMs?: number | undefined;
}

export interface BloodSkillsUpsertResult {
  readonly ok: true;
  readonly machineId: string;
  readonly skillId: string;
  readonly folderName: string;
  readonly description: string;
  readonly skillCount: number;
}

export type BloodSkillStanding =
  | "absent"
  | "linked"
  | "copied"
  | "conflict_link"
  | "conflict_file"
  | "conflict_folder"
  | "error";

export interface BloodSkillsPlaceParams {
  readonly machineId: string;
  readonly skillId: string;
  readonly placementKey: string;
  readonly scope?: string | undefined;
  readonly runtime?: string | undefined;
  readonly libraryDir: string;
  readonly targetPath: string;
  readonly backupDir?: string | undefined;
  readonly strategy?: "symlink" | "copy" | undefined;
  readonly rewrite?: boolean | undefined;
  readonly nowMs?: number | undefined;
}

export interface BloodSkillsRetractParams {
  readonly machineId: string;
  readonly skillId: string;
  readonly placementKey: string;
  readonly libraryDir: string;
  readonly targetPath: string;
  readonly backupDir: string;
  readonly nowMs?: number | undefined;
}

export interface BloodSkillPlaceResult {
  readonly standing: BloodSkillStanding;
  readonly detail: string | null;
  readonly backedUpTo: string | null;
}

export interface BloodSkillsPreviewParams {
  readonly skillRoot: string;
  readonly relPath: string;
  readonly maxBytes?: number | undefined;
}

export type BloodSkillsPreviewResult =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly reason: string };

export interface BloodLibraryStatus {
  readonly ok: true;
  readonly backend: "blood";
  readonly serverVersion: string;
  readonly dbPath: string;
  readonly tablesSeparated: boolean;
  readonly pid: number | null;
  readonly counts: {
    readonly mcpServers: number;
    readonly mcpApplied: number;
    readonly mcpTools: number;
    readonly skills: number;
    readonly skillPlacements: number;
    readonly skillKept: number;
  };
}

/**
 * Resolve whether Host Machine Library (MCP + Skills) should run on compiled Blood
 * `yuki-server library-serve` or preserve the TS fallback.
 * Enabled automatically on Linux x64 when the binary is available and not overridden to `"ts"`.
 */
export function resolveBloodLibraryBackend(
  dataDir: string,
  config?: BloodLibraryBackendConfig,
): ResolvedLibraryBackend {
  const envBackend = process.env.YUKI_LIBRARY_BACKEND?.trim();
  let requested: LibraryBackendMode =
    process.platform === "linux" && process.arch === "x64" ? "auto" : "ts";
  if (config?.backend !== undefined) {
    requested = config.backend;
  } else if (
    envBackend === "blood" ||
    envBackend === "auto" ||
    envBackend === "ts"
  ) {
    requested = envBackend;
  } else if (config?.binPath !== undefined && config.binPath.trim() !== "") {
    requested = "blood";
  }

  if (requested === "ts") {
    return { kind: "ts" };
  }

  if (process.platform === "win32") {
    if (requested === "blood") {
      throw new Error(
        "Blood library backend is not supported on Windows; use backend: 'ts'",
      );
    }
    return { kind: "ts" };
  }

  if (
    requested === "auto" &&
    !(process.platform === "linux" && process.arch === "x64")
  ) {
    return { kind: "ts" };
  }

  const binPath = resolveBloodLibraryBinary(config?.binPath);
  if (binPath === null) {
    if (requested === "blood") {
      throw new Error(
        `Blood library server binary not found (checked binPath, YUKI_TEST_SERVER_BIN, YUKI_BLOOD_SERVER_BIN, and ${defaultBloodServerBin()})`,
      );
    }
    return { kind: "ts" };
  }

  const rawDb = config?.dbPath?.trim();
  const dbPath =
    rawDb !== undefined && rawDb !== ""
      ? resolvePath(rawDb)
      : resolvePath(join(dataDir, "library", "blood-library.sqlite"));

  const timeoutMs =
    typeof config?.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs) &&
    config.timeoutMs > 0
      ? Math.floor(config.timeoutMs)
      : DEFAULT_RPC_TIMEOUT_MS;

  const maxUnexpectedRespawns =
    typeof config?.maxUnexpectedRespawns === "number" &&
    Number.isFinite(config.maxUnexpectedRespawns) &&
    config.maxUnexpectedRespawns >= 0
      ? Math.floor(config.maxUnexpectedRespawns)
      : DEFAULT_MAX_UNEXPECTED_RESPAWNS;

  const busyTimeoutMs =
    typeof config?.busyTimeoutMs === "number" &&
    Number.isFinite(config.busyTimeoutMs) &&
    config.busyTimeoutMs > 0
      ? Math.floor(config.busyTimeoutMs)
      : 5000;

  return {
    kind: "blood",
    binPath,
    dbPath,
    timeoutMs,
    maxUnexpectedRespawns,
    busyTimeoutMs,
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequiredString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string") {
    throw new TypeError(`blood library-serve: missing string field "${key}"`);
  }
  return val;
}

function readNullableString(
  obj: Record<string, unknown>,
  key: string,
): string | null {
  const val = obj[key];
  if (val === null || val === undefined) {
    return null;
  }
  if (typeof val !== "string") {
    throw new TypeError(
      `blood library-serve: invalid nullable string field "${key}"`,
    );
  }
  return val;
}

function readRequiredNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new TypeError(`blood library-serve: missing number field "${key}"`);
  }
  return val;
}

function readRequiredBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean {
  const val = obj[key];
  if (typeof val !== "boolean") {
    throw new TypeError(`blood library-serve: missing boolean field "${key}"`);
  }
  return val;
}

function readStringArray(obj: Record<string, unknown>, key: string): string[] {
  const val = obj[key];
  if (!Array.isArray(val)) {
    throw new TypeError(`blood library-serve: missing array field "${key}"`);
  }
  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== "string") {
      throw new TypeError(
        `blood library-serve: non-string element in "${key}"`,
      );
    }
    out.push(item);
  }
  return out;
}

function parseKvArray(raw: unknown): BloodMcpKv[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: BloodMcpKv[] = [];
  for (const item of raw) {
    if (isObjectRecord(item)) {
      out.push({
        key: readRequiredString(item, "key"),
        value: readRequiredString(item, "value"),
      });
    }
  }
  return out;
}

function parseMcpDef(raw: unknown): BloodMcpDef {
  if (!isObjectRecord(raw)) {
    throw new TypeError("blood library-serve: invalid MCP definition");
  }
  const rawTransport = readRequiredString(raw, "transport");
  const transport: BloodMcpDef["transport"] =
    rawTransport === "http" || rawTransport === "sse" ? rawTransport : "stdio";
  return {
    transport,
    command: readNullableString(raw, "command"),
    args: readStringArray(raw, "args"),
    url: readNullableString(raw, "url"),
    env: parseKvArray(raw.env),
    headers: parseKvArray(raw.headers),
  };
}

function parseDiscoveredEntry(raw: unknown): BloodMcpDiscoveredEntry {
  if (!isObjectRecord(raw)) {
    throw new TypeError("blood library-serve: invalid discovered entry");
  }
  return {
    runtime: readRequiredString(raw, "runtime"),
    filePath: readRequiredString(raw, "filePath"),
    name: readRequiredString(raw, "name"),
    def: parseMcpDef(raw.def),
  };
}

function parseClusters(raw: unknown): BloodMcpCluster[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: BloodMcpCluster[] = [];
  for (const item of raw) {
    if (!isObjectRecord(item)) {
      continue;
    }
    const othersRaw = Array.isArray(item.others) ? item.others : [];
    out.push({
      name: readRequiredString(item, "name"),
      primary: parseDiscoveredEntry(item.primary),
      fromRuntimes: readStringArray(item, "fromRuntimes"),
      others: othersRaw.map((o) => parseDiscoveredEntry(o)),
    });
  }
  return out;
}

function parseSyncOutcome(raw: unknown): BloodMcpSyncOutcome {
  if (!isObjectRecord(raw)) {
    throw new TypeError("blood library-serve: invalid sync outcome");
  }
  return {
    writtenRuntimes: readStringArray(raw, "writtenRuntimes"),
    retractedRuntimes: readStringArray(raw, "retractedRuntimes"),
    preservedUserRuntimes: readStringArray(raw, "preservedUserRuntimes"),
    retainedFailedRetracts: readStringArray(raw, "retainedFailedRetracts"),
    conflicts: readStringArray(raw, "conflicts"),
    errors: readStringArray(raw, "errors"),
  };
}

function parseAppliedRecords(raw: unknown): BloodMcpAppliedRecord[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: BloodMcpAppliedRecord[] = [];
  for (const item of raw) {
    if (!isObjectRecord(item)) {
      continue;
    }
    out.push({
      runtime: readRequiredString(item, "runtime"),
      serverName: readRequiredString(item, "serverName"),
      serverId: readRequiredString(item, "serverId"),
      filePath: readRequiredString(item, "filePath"),
      updatedAt: readRequiredNumber(item, "updatedAt"),
    });
  }
  return out;
}

function parseStanding(raw: string): BloodSkillStanding {
  switch (raw) {
    case "absent":
    case "linked":
    case "copied":
    case "conflict_link":
    case "conflict_file":
    case "conflict_folder":
    case "error":
      return raw;
    default:
      throw new TypeError(`blood library-serve: unknown standing "${raw}"`);
  }
}

function parsePlaceResult(raw: unknown): BloodSkillPlaceResult {
  if (!isObjectRecord(raw)) {
    throw new TypeError("blood library-serve: invalid skill place result");
  }
  return {
    standing: parseStanding(readRequiredString(raw, "standing")),
    detail: readNullableString(raw, "detail"),
    backedUpTo: readNullableString(raw, "backedUpTo"),
  };
}

async function waitForExitWithin(
  exitPromise: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  const completed = async (): Promise<boolean> => {
    await exitPromise;
    return true;
  };
  const timedOut = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    timer.unref();
  });
  const raced = await Promise.race([completed(), timedOut]);
  return raced;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent NDJSON JSON-RPC 2.0 client over stdio to `yuki-server library-serve`.
 * Holds exclusive single-writer ownership over `cfg.dbPath` until `shutdown()` finishes reaping.
 */
export class BloodLibraryClient {
  readonly #cfg: ResolvedBloodLibraryBackend;
  readonly #warn: (line: string) => void;
  #dbKey: string;
  #child: ChildProcessWithoutNullStreams | null = null;
  #stdoutBuf = "";
  #stderrTail = "";
  #nextId = 1;
  readonly #pending = new Map<number, PendingRpc>();
  #exitPromise: Promise<void> | null = null;
  #starting: Promise<BloodLibraryStatus> | null = null;
  #shuttingDown: Promise<void> | null = null;
  #respawnCount = 0;
  #startedOnce = false;
  #closed = false;
  #ownsClaim = false;

  constructor(
    cfg: ResolvedBloodLibraryBackend,
    warn: (line: string) => void = (): void => {},
  ) {
    this.#cfg = cfg;
    this.#warn = warn;
    this.#dbKey = canonicalLibraryDbPath(cfg.dbPath);
  }

  get dbPath(): string {
    return this.#cfg.dbPath;
  }

  get pid(): number | null {
    return this.#child?.pid ?? null;
  }

  get respawnCount(): number {
    return this.#respawnCount;
  }

  get running(): boolean {
    return (
      this.#child !== null &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null &&
      this.#child.stdin.writable &&
      !this.#child.stdin.destroyed &&
      !this.#closed
    );
  }

  #claimDbWriter(): void {
    const nextKey = canonicalLibraryDbPath(this.#cfg.dbPath);
    if (this.#ownsClaim && this.#dbKey !== nextKey) {
      releaseBloodLibraryWriter(this.#dbKey, this);
      this.#ownsClaim = false;
    }
    this.#dbKey = nextKey;
    claimBloodLibraryWriter(this.#dbKey, this);
    this.#ownsClaim = true;
  }

  #releaseDbWriter(): void {
    if (this.#ownsClaim) {
      releaseBloodLibraryWriter(this.#dbKey, this);
    }
    this.#ownsClaim = false;
  }

  #isClosed(): boolean {
    return this.#closed;
  }

  #markChildDead(child: ChildProcessWithoutNullStreams, reason: Error): void {
    if (this.#child !== child) {
      return;
    }
    this.#child = null;
    this.#rejectAllPending(reason);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }

  async start(): Promise<BloodLibraryStatus> {
    if (this.#closed) {
      throw new Error("BloodLibraryClient is already shut down");
    }
    if (this.running) {
      return this.status();
    }
    if (this.#starting !== null) {
      return this.#starting;
    }
    this.#claimDbWriter();
    const task = this.#spawnAndVerify();
    this.#starting = task;
    try {
      const status = await task;
      this.#startedOnce = true;
      return status;
    } catch (error) {
      if (!this.#startedOnce) {
        this.#releaseDbWriter();
      }
      throw error;
    } finally {
      if (this.#starting === task) {
        this.#starting = null;
      }
    }
  }

  async #spawnAndVerify(): Promise<BloodLibraryStatus> {
    const child = spawn(
      this.#cfg.binPath,
      [
        "library-serve",
        "--db",
        this.#cfg.dbPath,
        "--busy-timeout-ms",
        String(this.#cfg.busyTimeoutMs),
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
      },
    );
    this.#child = child;
    this.#stdoutBuf = "";
    this.#stderrTail = "";

    this.#exitPromise = new Promise<void>((resolve) => {
      let done = false;
      const finish = (err: Error): void => {
        if (done) {
          return;
        }
        done = true;
        if (this.#child === child) {
          this.#child = null;
          this.#rejectAllPending(err);
        }
        resolve();
      };
      child.once("exit", (code, signal) => {
        const detail = this.#stderrTail.trim();
        const reason = `yuki-server library-serve exited (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}`;
        finish(new Error(reason));
      });
      child.once("error", (err) => {
        finish(err);
      });
    });

    child.stdin.on("error", (err) => {
      this.#markChildDead(child, err);
    });
    child.stdout.on("error", (err) => {
      this.#markChildDead(child, err);
    });
    child.stderr.on("error", () => {
      // Ignore transient stderr pipe errors during child shutdown.
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.#onStdout(child, chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.#child !== child) {
        return;
      }
      this.#stderrTail += chunk;
      if (this.#stderrTail.length > MAX_STDERR_BYTES) {
        this.#stderrTail = this.#stderrTail.slice(-MAX_STDERR_BYTES);
      }
    });

    try {
      const st = await this.#sendStatusDirect();
      if (!st.tablesSeparated) {
        throw new Error(
          "yuki-server library-serve did not confirm strict MCP/Skills table separation",
        );
      }
      return st;
    } catch (error) {
      if (this.#child === child) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        await this.#exitPromise;
        this.#child = null;
      }
      throw error;
    }
  }

  async catalogStore(
    legacy: Store,
    machineId: string,
    migrated: boolean,
  ): Promise<BloodCatalogStore> {
    const store = await openBloodCatalog(
      legacy,
      async (method, params) => {
        const result = await this.#request(method, { ...params, machineId });
        return result;
      },
      BLOOD_LIBRARY_MAX_LINE_BYTES,
      migrated,
    );
    return store;
  }

  async status(): Promise<BloodLibraryStatus> {
    const raw = await this.#request("status", {});
    return this.#parseStatus(raw);
  }

  async mcpScan(params: BloodMcpScanParams): Promise<BloodMcpScanResult> {
    const payload: Record<string, unknown> = {
      targets: params.targets.map((t) => ({
        runtime: t.runtime,
        filePath: t.filePath,
        format: t.format,
        writable: t.writable !== false,
      })),
    };
    if (params.machineId !== undefined && params.machineId !== "") {
      payload.machineId = params.machineId;
    }
    const raw = await this.#request("mcp.scan", payload);
    if (!isObjectRecord(raw)) {
      throw new Error("blood library-serve: invalid mcp.scan response");
    }
    const unreadRaw = Array.isArray(raw.unread) ? raw.unread : [];
    const unread: BloodMcpUnreadTarget[] = [];
    for (const item of unreadRaw) {
      if (isObjectRecord(item)) {
        unread.push({
          runtime: readRequiredString(item, "runtime"),
          filePath: readRequiredString(item, "filePath"),
          refuseOverwrite: readRequiredBoolean(item, "refuseOverwrite"),
        });
      }
    }
    const matchesRaw = Array.isArray(raw.matches) ? raw.matches : [];
    const matches: BloodMcpCatalogMatch[] = [];
    for (const item of matchesRaw) {
      if (isObjectRecord(item)) {
        matches.push({
          serverId: readRequiredString(item, "serverId"),
          nativeRuntimes: readStringArray(item, "nativeRuntimes"),
          diffRuntimes: readStringArray(item, "diffRuntimes"),
        });
      }
    }
    return {
      clusters: parseClusters(raw.clusters),
      unread,
      matches,
      unmatched: parseClusters(raw.unmatched),
    };
  }

  async mcpUpsert(params: BloodMcpUpsertParams): Promise<BloodMcpUpsertResult> {
    const payload: Record<string, unknown> = {
      machineId: params.machineId,
      serverId: params.serverId,
      name: params.name,
      enabled: params.enabled !== false,
      transport: params.transport ?? "stdio",
    };
    if (params.command !== undefined) {
      payload.command = params.command;
    }
    if (params.args !== undefined) {
      payload.args = [...params.args];
    }
    if (params.url !== undefined) {
      payload.url = params.url;
    }
    if (params.env !== undefined) {
      payload.env = params.env;
    }
    if (params.headers !== undefined) {
      payload.headers = params.headers;
    }
    if (params.targets !== undefined) {
      payload.targets = [...params.targets];
    }
    if (params.disabledTools !== undefined) {
      payload.disabledTools = [...params.disabledTools];
    }
    if (params.tools !== undefined) {
      payload.tools = [...params.tools];
    }
    if (params.runtimeTargets !== undefined) {
      payload.runtimeTargets = params.runtimeTargets.map((t) => ({
        runtime: t.runtime,
        filePath: t.filePath,
        format: t.format,
        writable: t.writable !== false,
      }));
    }
    if (params.agents !== undefined) {
      payload.agents = params.agents.map((a) => ({
        agentId: a.agentId,
        runtime: a.runtime,
        onThisMachine: a.onThisMachine,
      }));
    }
    if (params.nowMs !== undefined && Number.isFinite(params.nowMs)) {
      payload.nowMs = Math.floor(params.nowMs);
    }
    const raw = await this.#request("mcp.upsert", payload);
    if (!isObjectRecord(raw)) {
      throw new Error("blood library-serve: invalid mcp.upsert response");
    }
    return {
      ok: true,
      machineId: readRequiredString(raw, "machineId"),
      serverId: readRequiredString(raw, "serverId"),
      sync:
        raw.sync === null || raw.sync === undefined
          ? null
          : parseSyncOutcome(raw.sync),
    };
  }

  async mcpRetract(
    params: BloodMcpRetractParams,
  ): Promise<BloodMcpRetractResult> {
    const raw = await this.#request("mcp.retract", {
      machineId: params.machineId,
      serverId: params.serverId,
      runtimeTargets: params.runtimeTargets.map((t) => ({
        runtime: t.runtime,
        filePath: t.filePath,
        format: t.format,
        writable: t.writable !== false,
      })),
    });
    if (!isObjectRecord(raw)) {
      throw new Error("blood library-serve: invalid mcp.retract response");
    }
    return {
      ok: true,
      machineId: readRequiredString(raw, "machineId"),
      serverId: readRequiredString(raw, "serverId"),
      ...parseSyncOutcome(raw),
      remainingApplied: parseAppliedRecords(raw.remainingApplied),
    };
  }

  async mcpEffectiveTools(
    params: BloodMcpEffectiveToolsParams,
  ): Promise<BloodMcpEffectiveToolsResult> {
    const raw = await this.#request("mcp.effectiveTools", {
      machineId: params.machineId,
      runtime: params.runtime,
      ...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
    });
    if (!isObjectRecord(raw)) {
      throw new Error(
        "blood library-serve: invalid mcp.effectiveTools response",
      );
    }
    return {
      machineId: readRequiredString(raw, "machineId"),
      runtime: readRequiredString(raw, "runtime"),
      agentId: readRequiredString(raw, "agentId"),
      tools: readStringArray(raw, "tools"),
    };
  }

  async mcpList(machineId: string): Promise<BloodMcpListResult> {
    const raw = await this.#request("mcp.list", { machineId });
    if (!isObjectRecord(raw)) {
      throw new Error("blood library-serve: invalid mcp.list response");
    }
    const serversRaw = Array.isArray(raw.servers) ? raw.servers : [];
    const servers: BloodMcpServerRecord[] = [];
    for (const item of serversRaw) {
      if (!isObjectRecord(item)) {
        continue;
      }
      servers.push({
        serverId: readRequiredString(item, "serverId"),
        name: readRequiredString(item, "name"),
        enabled: readRequiredBoolean(item, "enabled"),
        def: parseMcpDef(item.def),
        targets: readStringArray(item, "targets"),
        disabledTools: readStringArray(item, "disabledTools"),
      });
    }
    return {
      machineId: readRequiredString(raw, "machineId"),
      servers,
      applied: parseAppliedRecords(raw.applied),
    };
  }

  async skillsScan(
    params: BloodSkillsScanParams,
  ): Promise<BloodSkillsScanResult> {
    const payload: Record<string, unknown> = {
      roots: params.roots.map((r) => ({
        runtime: r.runtime,
        dir: r.dir,
        readsShared: r.readsShared,
      })),
    };
    if (params.sharedDir !== undefined && params.sharedDir !== "") {
      payload.sharedDir = params.sharedDir;
    }
    const raw = await this.#request("skills.scan", payload);
    if (!isObjectRecord(raw) || !Array.isArray(raw.groups)) {
      throw new Error("blood library-serve: invalid skills.scan response");
    }
    const groups: BloodSkillNativeGroup[] = [];
    for (const item of raw.groups) {
      if (!isObjectRecord(item)) {
        continue;
      }
      groups.push({
        realPath: readRequiredString(item, "realPath"),
        firstPath: readRequiredString(item, "firstPath"),
        inShared: readRequiredBoolean(item, "inShared"),
        nativeRuntimes: readStringArray(item, "nativeRuntimes"),
        places: readStringArray(item, "places"),
      });
    }
    return { groups };
  }

  async skillsUpsert(
    params: BloodSkillsUpsertParams,
  ): Promise<BloodSkillsUpsertResult> {
    const payload: Record<string, unknown> = {
      machineId: params.machineId,
      skillId: params.skillId,
      sourcePath: params.sourcePath,
      ...(params.folderName !== undefined
        ? { folderName: params.folderName }
        : {}),
      ...(params.skillMd !== undefined ? { skillMd: params.skillMd } : {}),
      ...(params.description !== undefined
        ? { description: params.description }
        : {}),
      ...(params.sourceKind !== undefined
        ? { sourceKind: params.sourceKind }
        : {}),
      ...(params.nowMs !== undefined && Number.isFinite(params.nowMs)
        ? { nowMs: Math.floor(params.nowMs) }
        : {}),
    };
    const raw = await this.#request("skills.upsert", payload);
    if (!isObjectRecord(raw)) {
      throw new Error("blood library-serve: invalid skills.upsert response");
    }
    return {
      ok: true,
      machineId: readRequiredString(raw, "machineId"),
      skillId: readRequiredString(raw, "skillId"),
      folderName: readRequiredString(raw, "folderName"),
      description: readRequiredString(raw, "description"),
      skillCount: readRequiredNumber(raw, "skillCount"),
    };
  }

  async skillsPlace(
    params: BloodSkillsPlaceParams,
  ): Promise<BloodSkillPlaceResult> {
    const payload: Record<string, unknown> = {
      machineId: params.machineId,
      skillId: params.skillId,
      placementKey: params.placementKey,
      libraryDir: params.libraryDir,
      targetPath: params.targetPath,
      ...(params.scope !== undefined ? { scope: params.scope } : {}),
      ...(params.runtime !== undefined ? { runtime: params.runtime } : {}),
      ...(params.backupDir !== undefined
        ? { backupDir: params.backupDir }
        : {}),
      ...(params.strategy !== undefined ? { strategy: params.strategy } : {}),
      ...(params.rewrite !== undefined ? { rewrite: params.rewrite } : {}),
      ...(params.nowMs !== undefined && Number.isFinite(params.nowMs)
        ? { nowMs: Math.floor(params.nowMs) }
        : {}),
    };
    const raw = await this.#request("skills.place", payload);
    return parsePlaceResult(raw);
  }

  async skillsRetract(
    params: BloodSkillsRetractParams,
  ): Promise<BloodSkillPlaceResult> {
    const raw = await this.#request("skills.retract", {
      machineId: params.machineId,
      skillId: params.skillId,
      placementKey: params.placementKey,
      libraryDir: params.libraryDir,
      targetPath: params.targetPath,
      backupDir: params.backupDir,
      ...(params.nowMs !== undefined && Number.isFinite(params.nowMs)
        ? { nowMs: Math.floor(params.nowMs) }
        : {}),
    });
    return parsePlaceResult(raw);
  }

  async skillsPreview(
    params: BloodSkillsPreviewParams,
  ): Promise<BloodSkillsPreviewResult> {
    const raw = await this.#request("skills.preview", {
      skillRoot: params.skillRoot,
      relPath: params.relPath,
      ...(params.maxBytes !== undefined
        ? { maxBytes: Math.max(1, Math.floor(params.maxBytes)) }
        : {}),
    });
    if (!isObjectRecord(raw)) {
      throw new Error("blood library-serve: invalid skills.preview response");
    }
    const ok = readRequiredBoolean(raw, "ok");
    if (ok) {
      return { ok: true, content: readRequiredString(raw, "content") };
    }
    return { ok: false, reason: readRequiredString(raw, "reason") };
  }

  async skillsSyncExclude(
    repoDir: string,
    entries: readonly string[],
  ): Promise<void> {
    await this.#request("skills.syncExclude", {
      repoDir,
      entries: [...entries],
    });
  }

  async shutdown(): Promise<void> {
    if (this.#shuttingDown !== null) {
      await this.#shuttingDown;
      return;
    }
    this.#closed = true;
    const task = (async (): Promise<void> => {
      try {
        if (this.#starting !== null) {
          await this.#starting.catch(() => null);
        }
        const child = this.#child;
        if (child === null) {
          return;
        }
        const isAlive = (): boolean =>
          child.exitCode === null && child.signalCode === null;
        try {
          if (isAlive()) {
            await this.#requestRaw("shutdown", {}, SHUTDOWN_TIMEOUT_MS);
          }
        } catch {
          // Best effort: fall through to EOF / signal termination.
        }
        try {
          child.stdin.end();
        } catch {
          // Already closed.
        }
        const exitPromise = this.#exitPromise ?? Promise.resolve();
        const exitedCleanly = await waitForExitWithin(
          exitPromise,
          SHUTDOWN_TIMEOUT_MS,
        );
        if (!exitedCleanly && isAlive()) {
          try {
            child.kill("SIGTERM");
          } catch {
            // Already exited.
          }
          const exitedAfterTerm = await waitForExitWithin(
            exitPromise,
            TERM_GRACE_MS,
          );
          if (!exitedAfterTerm && isAlive()) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already exited.
            }
            await exitPromise;
          }
        }
        this.#rejectAllPending(new Error("BloodLibraryClient shut down"));
        this.#child = null;
      } finally {
        this.#releaseDbWriter();
      }
    })();
    this.#shuttingDown = task;
    await task;
  }

  async #sendStatusDirect(): Promise<BloodLibraryStatus> {
    const raw = await this.#requestRaw("status", {}, this.#cfg.timeoutMs);
    return this.#parseStatus(raw);
  }

  #parseStatus(raw: unknown): BloodLibraryStatus {
    if (!isObjectRecord(raw) || !isObjectRecord(raw.counts)) {
      throw new Error("blood library-serve: invalid status response");
    }
    return {
      ok: true,
      backend: "blood",
      serverVersion: readRequiredString(raw, "serverVersion"),
      dbPath: readRequiredString(raw, "dbPath"),
      tablesSeparated: readRequiredBoolean(raw, "tablesSeparated"),
      pid: this.pid,
      counts: {
        mcpServers: readRequiredNumber(raw.counts, "mcpServers"),
        mcpApplied: readRequiredNumber(raw.counts, "mcpApplied"),
        mcpTools: readRequiredNumber(raw.counts, "mcpTools"),
        skills: readRequiredNumber(raw.counts, "skills"),
        skillPlacements: readRequiredNumber(raw.counts, "skillPlacements"),
        skillKept: readRequiredNumber(raw.counts, "skillKept"),
      },
    };
  }

  async #ensureRunningForRpc(method: string): Promise<void> {
    if (this.#isClosed()) {
      throw new Error(`BloodLibraryClient is shut down (${method})`);
    }
    if (this.running) {
      return;
    }
    if (this.#starting !== null) {
      await this.#starting;
      if (this.#isClosed()) {
        throw new Error(`BloodLibraryClient is shut down (${method})`);
      }
      return;
    }
    if (this.#startedOnce) {
      if (this.#respawnCount >= this.#cfg.maxUnexpectedRespawns) {
        throw new Error(
          `yuki-server library-serve exceeded unexpected respawn limit (${this.#cfg.maxUnexpectedRespawns})`,
        );
      }
      this.#respawnCount += 1;
      this.#warn(
        `[library:blood] respawning yuki-server library-serve after unexpected exit (attempt ${this.#respawnCount}/${this.#cfg.maxUnexpectedRespawns})`,
      );
    }
    await this.start();
  }

  async #request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.#cfg.timeoutMs,
  ): Promise<unknown> {
    await this.#ensureRunningForRpc(method);
    const result = await this.#requestRaw(method, params, timeoutMs);
    return result;
  }

  async #requestRaw(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const child = this.#child;
    if (
      child === null ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      throw new Error(`yuki-server library-serve is not running (${method})`);
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes > BLOOD_LIBRARY_MAX_LINE_BYTES) {
      throw new Error(
        `yuki-server library-serve request exceeds ${BLOOD_LIBRARY_MAX_LINE_BYTES} byte line cap (${lineBytes} bytes, ${method})`,
      );
    }
    const payload = `${line}\n`;

    const response = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) {
          reject(
            new Error(
              `yuki-server library-serve timed out after ${timeoutMs}ms (${method})`,
            ),
          );
        }
      }, timeoutMs);
      timer.unref();

      this.#pending.set(id, { resolve, reject, timer });

      child.stdin.write(payload, "utf8", (err) => {
        if (err !== null && err !== undefined) {
          this.#markChildDead(child, err);
          const entry = this.#pending.get(id);
          if (entry !== undefined) {
            this.#pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(err);
          }
        }
      });
    });
    return response;
  }

  #onStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    if (this.#child !== child) {
      return;
    }
    this.#stdoutBuf += chunk;
    for (;;) {
      const nl = this.#stdoutBuf.indexOf("\n");
      if (nl === -1) {
        if (
          Buffer.byteLength(this.#stdoutBuf, "utf8") >
          BLOOD_LIBRARY_MAX_LINE_BYTES
        ) {
          this.#abortOversizedStdout(child);
        }
        return;
      }
      const rawLine = this.#stdoutBuf.slice(0, nl).replace(/\r$/u, "");
      this.#stdoutBuf = this.#stdoutBuf.slice(nl + 1);
      if (Buffer.byteLength(rawLine, "utf8") > BLOOD_LIBRARY_MAX_LINE_BYTES) {
        this.#abortOversizedStdout(child);
        return;
      }
      const line = rawLine.trim();
      if (line === "") {
        continue;
      }
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        this.#warn(
          `[library:blood] malformed JSON from library-serve: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (!isObjectRecord(parsed) || typeof parsed.id !== "number") {
        continue;
      }
      const entry = this.#pending.get(parsed.id);
      if (entry === undefined) {
        continue;
      }
      this.#pending.delete(parsed.id);
      clearTimeout(entry.timer);

      if (isObjectRecord(parsed.error)) {
        const msg =
          typeof parsed.error.message === "string"
            ? parsed.error.message
            : "unknown library-serve RPC error";
        const code =
          typeof parsed.error.code === "number" ? parsed.error.code : -32_000;
        entry.reject(new Error(`blood library-serve(${code}): ${msg}`));
      } else {
        entry.resolve(parsed.result);
      }
    }
  }

  #abortOversizedStdout(child: ChildProcessWithoutNullStreams): void {
    this.#stdoutBuf = "";
    this.#warn(
      `[library:blood] stdout frame exceeded ${BLOOD_LIBRARY_MAX_LINE_BYTES} byte cap; terminating worker`,
    );
    this.#rejectAllPending(
      new Error(
        `yuki-server library-serve response exceeded ${BLOOD_LIBRARY_MAX_LINE_BYTES} byte line cap`,
      ),
    );
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }

  #rejectAllPending(error: Error): void {
    for (const [id, entry] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }
}

export interface HostBloodLibraryOptions extends BloodLibraryBackendConfig {
  readonly dataDir: string;
  readonly warn?: (line: string) => void;
  /** Optional legacy TS store to hard-guard against dual writes whenever Blood owns the DB. */
  readonly legacyStore?: LegacyWritableLibraryStore | undefined;
}

export interface HostBloodLibrary {
  readonly backend: "blood" | "ts";
  readonly dbPath: string | null;
  readonly client: BloodLibraryClient;
  catalogStore(legacy: Store, machineId: string): Promise<Store>;
  assertLegacyTsAllowed(dbPath?: string): void;
  start(): Promise<BloodLibraryStatus | null>;
  stop(): Promise<void>;
}

/**
 * Production Host Machine Library controller that selects Blood `yuki-server library-serve`
 * on Linux x64 (or explicit `"blood"`), enforces single-writer isolation against any legacy TS
 * store, and exposes clean lifecycle (`start` / `stop`).
 */
export function createHostBloodLibrary(
  options: HostBloodLibraryOptions,
): HostBloodLibrary {
  const resolved = resolveBloodLibraryBackend(options.dataDir, options);
  const client =
    resolved.kind === "blood"
      ? new BloodLibraryClient(resolved, options.warn)
      : null;
  let stopped = false;
  let projection: BloodCatalogStore | undefined = undefined;
  const marker = join(options.dataDir, "library", "catalog-owner.json");
  const savedOwner = (): string | undefined => {
    try {
      return readFileSync(marker, "utf8");
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return undefined;
      }
      throw error;
    }
  };
  const unguardLegacy =
    resolved.kind === "blood" && options.legacyStore !== undefined
      ? guardLegacyLibraryStore(
          options.legacyStore,
          resolved.dbPath,
          () => !stopped,
        )
      : null;

  return {
    get backend(): "blood" | "ts" {
      return resolved.kind;
    },
    get dbPath(): string | null {
      return resolved.kind === "blood" ? resolved.dbPath : null;
    },
    get client(): BloodLibraryClient {
      if (client === null) {
        throw new Error(
          "Blood library backend is not active on this host (resolved to TS fallback)",
        );
      }
      return client;
    },
    async catalogStore(legacy: Store, machineId: string): Promise<Store> {
      if (client === null) {
        if (savedOwner() !== undefined) {
          throw new Error("This machine library requires its Blood backend");
        }
        return legacy;
      }
      const owner = JSON.stringify({
        machineId,
        dbPath: canonicalLibraryDbPath(client.dbPath),
      });
      const saved = savedOwner();
      const migrated = saved !== undefined;
      if (migrated && saved !== owner) {
        throw new Error("Machine library owner changed");
      }
      projection ??= await client.catalogStore(legacy, machineId, migrated);
      if (!migrated) {
        mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
        writeFileSync(marker, owner, { flag: "wx", mode: 0o600 });
      }
      return projection;
    },
    assertLegacyTsAllowed(dbPath?: string): void {
      if (resolved.kind === "blood" && !stopped) {
        throw new BloodLibrarySingleWriterError(dbPath ?? resolved.dbPath);
      }
      if (dbPath !== undefined) {
        assertTsLibraryWriteAllowed(dbPath);
      }
    },
    async start(): Promise<BloodLibraryStatus | null> {
      if (client === null) {
        return null;
      }
      if (savedOwner() !== undefined && !existsSync(client.dbPath)) {
        throw new Error("Previously migrated machine library is missing");
      }
      mkdirSync(dirname(client.dbPath), { recursive: true, mode: 0o700 });
      const st = await client.start();
      return st;
    },
    async stop(): Promise<void> {
      try {
        if (client !== null) {
          try {
            await projection?.close();
          } finally {
            await client.shutdown();
          }
        }
      } finally {
        stopped = true;
        unguardLegacy?.();
      }
    },
  };
}
