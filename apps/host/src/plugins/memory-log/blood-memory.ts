import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import type { PrecheckOptions } from "./precheck";
import type { PrecheckClue, PrecheckResult } from "./precheck-rules";
import type { PromptNoteOptions } from "./types";

export type MemoryBackendMode = "ts" | "blood" | "auto";

export interface BloodMemoryBackendConfig {
  /** Backend selection: `"ts"` (default unless `YUKI_MEMORY_BACKEND` is set), `"blood"`, or `"auto"`. */
  readonly backend?: MemoryBackendMode | undefined;
  /** Explicit path to compiled `yuki-server` binary. */
  readonly binPath?: string | undefined;
  /** Path to the real Host SQLite DB (defaults to `<dataDir>/yuki.sqlite`). Opened strictly read-only by Blood. */
  readonly hostDbPath?: string | undefined;
  /** Path to the independent Blood memory SQLite DB (defaults to `<dataDir>/memory-log.db`). */
  readonly memoryDbPath?: string | undefined;
  /** Optional Global Leader conversation ID resolver passed to `mem_sync_from_host`. */
  readonly globalLeaderConvId?:
    | string
    | null
    | (() => string | null | undefined)
    | undefined;
  /** Per-request NDJSON RPC timeout in milliseconds (default 15_000). */
  readonly timeoutMs?: number | undefined;
}

export interface ResolvedBloodMemoryBackend {
  readonly kind: "blood";
  readonly binPath: string;
  readonly hostDbPath: string;
  readonly memoryDbPath: string;
  readonly globalLeaderConvId?: BloodMemoryBackendConfig["globalLeaderConvId"];
  readonly timeoutMs: number;
}

export type ResolvedMemoryBackend =
  | ResolvedBloodMemoryBackend
  | { readonly kind: "ts" };

export interface BloodMemorySyncReport {
  readonly syncedEvents: number;
  readonly skippedDuplicates: number;
  readonly touchedSessions: number;
  readonly cursorRowid: number;
  readonly repairPending: boolean;
}

export interface BloodHotCacheRecord {
  readonly id: string;
  readonly scope: string;
  readonly key: string;
  readonly value: string;
  readonly sourceEventIds: readonly number[];
  readonly status: "active";
  readonly updatedAt: number;
}

export interface BloodMemoryStatus {
  readonly ok: true;
  readonly backend: "blood";
  readonly serverVersion: string;
  readonly hostDbPath: string;
  readonly memoryDbPath: string;
  readonly hostReadOnly: boolean;
  readonly pid: number | null;
  readonly cursor: {
    readonly lastRowid: number;
    readonly lastToken: string;
    readonly repairThrough: number;
    readonly repairNext: number;
  };
  readonly counts: {
    readonly sessions: number;
    readonly visibleSessions: number;
    readonly events: number;
    readonly ftsU61: number;
    readonly ftsTri: number;
    readonly sessionIndex: number;
    readonly hotCacheActive: number;
  };
}

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const SHUTDOWN_TIMEOUT_MS = 2000;
const TERM_GRACE_MS = 1000;
const MAX_STDERR_BYTES = 16_384;
const MAX_LINE_BYTES = 4_194_304;
const MAX_UNEXPECTED_RESPAWNS = 3;

const repoRootDir = resolvePath(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
);
const defaultBloodServerBin = join(
  repoRootDir,
  "native",
  "server",
  "dist",
  process.platform === "win32" ? "yuki-server.exe" : "yuki-server",
);

/** Map Host scope (`project-<id>`) to Blood `memory_engine.blood` scope (`project:<id>`). */
export function toBloodMemoryScope(scope: string): string {
  return scope.startsWith("project-")
    ? `project:${scope.slice("project-".length)}`
    : scope;
}

/** Map Blood scope (`project:<id>`) back to caller's scope convention (`project-<id>` unless caller used `project:`). */
export function fromBloodMemoryScope(
  bloodScope: string,
  callerScopes?: readonly string[],
): string {
  if (callerScopes?.includes(bloodScope) === true) {
    return bloodScope;
  }
  if (bloodScope.startsWith("project:")) {
    return `project-${bloodScope.slice("project:".length)}`;
  }
  return bloodScope;
}

/** Resolve the compiled `yuki-server` binary path if present on disk. */
export function resolveBloodMemoryBinary(explicit?: string): string | null {
  const explicitTrimmed = explicit?.trim();
  if (explicitTrimmed !== undefined && explicitTrimmed !== "") {
    return existsSync(explicitTrimmed) ? resolvePath(explicitTrimmed) : null;
  }
  const testBin = process.env.YUKI_TEST_SERVER_BIN?.trim();
  if (testBin !== undefined && testBin !== "") {
    return existsSync(testBin) ? resolvePath(testBin) : null;
  }
  const bloodBin = process.env.YUKI_BLOOD_SERVER_BIN?.trim();
  if (bloodBin !== undefined && bloodBin !== "") {
    return existsSync(bloodBin) ? resolvePath(bloodBin) : null;
  }
  return existsSync(defaultBloodServerBin)
    ? resolvePath(defaultBloodServerBin)
    : null;
}

export function memoryHostDbPath(
  dataDir: string,
  config?: BloodMemoryBackendConfig,
): string {
  const path = config?.hostDbPath?.trim();
  return path !== undefined && path !== ""
    ? path
    : join(dataDir, "yuki.sqlite");
}

/** Resolve whether `MemoryLogPlugin` should run on compiled Blood `yuki-server memory-serve` or TS fallback. */
export function resolveBloodMemoryBackend(
  dataDir: string,
  config?: BloodMemoryBackendConfig,
): ResolvedMemoryBackend {
  const envBackend = process.env.YUKI_MEMORY_BACKEND?.trim();
  let requested: MemoryBackendMode = "ts";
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
        "Blood memory backend is not supported on Windows; use backend: 'ts'",
      );
    }
    return { kind: "ts" };
  }

  const binPath = resolveBloodMemoryBinary(config?.binPath);
  if (binPath === null) {
    if (requested === "blood") {
      throw new Error(
        `Blood memory server binary not found (checked binPath, YUKI_TEST_SERVER_BIN, YUKI_BLOOD_SERVER_BIN, and ${defaultBloodServerBin})`,
      );
    }
    return { kind: "ts" };
  }

  const hostDbPath = memoryHostDbPath(dataDir, config);
  if (hostDbPath === ":memory:" || !existsSync(hostDbPath)) {
    if (requested === "blood") {
      throw new Error(
        `Blood memory backend requires an existing Host SQLite file: ${hostDbPath}`,
      );
    }
    return { kind: "ts" };
  }

  const rawMemDb = config?.memoryDbPath?.trim();
  const memoryDbPath =
    rawMemDb !== undefined && rawMemDb !== ""
      ? resolvePath(rawMemDb)
      : resolvePath(join(dataDir, "memory-log.db"));

  const timeoutMs =
    typeof config?.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs) &&
    config.timeoutMs > 0
      ? Math.floor(config.timeoutMs)
      : DEFAULT_RPC_TIMEOUT_MS;

  return {
    kind: "blood",
    binPath,
    hostDbPath: resolvePath(hostDbPath),
    globalLeaderConvId: config?.globalLeaderConvId,
    memoryDbPath,
    timeoutMs,
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequiredString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string") {
    throw new TypeError(`blood memory-serve: missing string field "${key}"`);
  }
  return val;
}

function readRequiredNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new TypeError(`blood memory-serve: missing number field "${key}"`);
  }
  return val;
}

function readRequiredBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean {
  const val = obj[key];
  if (typeof val !== "boolean") {
    throw new TypeError(`blood memory-serve: missing boolean field "${key}"`);
  }
  return val;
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
 * Persistent NDJSON JSON-RPC 2.0 client over stdio to `yuki-server memory-serve`.
 * Owns one long-lived Blood worker process that opens the Host SQLite DB strictly read-only
 * (`PRAGMA query_only = ON`) and holds exclusive write ownership of the Memory SQLite DB.
 */
export class BloodMemoryClient {
  readonly #cfg: ResolvedBloodMemoryBackend;
  readonly #warn: (line: string) => void;
  #child: ChildProcessWithoutNullStreams | null = null;
  #stdoutBuf = "";
  #stderrTail = "";
  #nextId = 1;
  readonly #pending = new Map<number, PendingRpc>();
  #exitPromise: Promise<void> | null = null;
  #starting: Promise<BloodMemoryStatus> | null = null;
  #shuttingDown: Promise<void> | null = null;
  #respawnCount = 0;
  #startedOnce = false;
  #closed = false;

  constructor(cfg: ResolvedBloodMemoryBackend, warn: (line: string) => void) {
    this.#cfg = cfg;
    this.#warn = warn;
  }

  get pid(): number | null {
    return this.#child?.pid ?? null;
  }

  get running(): boolean {
    return (
      this.#child !== null &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null &&
      !this.#closed
    );
  }

  async start(): Promise<BloodMemoryStatus> {
    if (this.#closed) {
      throw new Error("BloodMemoryClient is already shut down");
    }
    if (this.#starting !== null) {
      return this.#starting;
    }
    if (this.running) {
      return this.status();
    }
    const task = this.#spawnAndVerify();
    this.#starting = task;
    try {
      const status = await task;
      this.#startedOnce = true;
      return status;
    } finally {
      if (this.#starting === task) {
        this.#starting = null;
      }
    }
  }

  // EPIPE can arrive before exit. Retire the worker before rejecting its
  // requests so callers can immediately start a verified replacement.
  #retire(child: ChildProcessWithoutNullStreams): void {
    if (this.#child === child && !child.killed) {
      child.kill("SIGKILL");
    }
  }

  async #spawnAndVerify(): Promise<BloodMemoryStatus> {
    const child = spawn(
      this.#cfg.binPath,
      [
        "memory-serve",
        "--host-db",
        this.#cfg.hostDbPath,
        "--memory-db",
        this.#cfg.memoryDbPath,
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
      const finish = (error: Error): void => {
        if (this.#child === child) {
          this.#child = null;
          this.#rejectAllPending(error);
        }
        resolve();
      };
      child.once("exit", (code, signal) => {
        const detail = this.#stderrTail.trim();
        finish(
          new Error(
            `yuki-server memory-serve exited (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ""}`,
          ),
        );
      });
      child.once("error", finish);
    });

    const retire = (): void => {
      this.#retire(child);
    };
    child.stdin.on("error", retire);
    child.stdout.on("error", retire);
    child.stderr.on("error", () => {
      // Ignore transient stderr pipe errors during child shutdown.
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.#child === child) {
        this.#onStdout(chunk);
      }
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
      if (!st.hostReadOnly) {
        throw new Error(
          "yuki-server memory-serve did not confirm read-only host SQLite mode",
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
        this.#child = null;
      }
      throw error;
    }
  }

  #leaderId(): string | undefined {
    const resolver = this.#cfg.globalLeaderConvId;
    return (typeof resolver === "function" ? resolver() : resolver)?.trim();
  }

  async sync(
    globalLeaderConvId: string | null | undefined = this.#leaderId(),
  ): Promise<BloodMemorySyncReport> {
    const raw = await this.#request("sync", { globalLeaderConvId });
    if (!isObjectRecord(raw)) {
      throw new Error("blood memory-serve: invalid sync response");
    }
    return {
      syncedEvents: readRequiredNumber(raw, "syncedEvents"),
      skippedDuplicates: readRequiredNumber(raw, "skippedDuplicates"),
      touchedSessions: readRequiredNumber(raw, "touchedSessions"),
      cursorRowid: readRequiredNumber(raw, "cursorRowid"),
      repairPending: readRequiredBoolean(raw, "repairPending"),
    };
  }

  async precheck(options: PrecheckOptions): Promise<PrecheckResult> {
    const bloodScopes = options.scopes.map((s) => toBloodMemoryScope(s));
    const params: Record<string, unknown> = {
      scopes: bloodScopes,
      globalLeaderConvId: this.#leaderId(),
      query: options.query,
    };
    if (
      options.currentSessionId !== undefined &&
      options.currentSessionId !== null &&
      options.currentSessionId.trim() !== ""
    ) {
      params.currentSessionId = options.currentSessionId;
    }
    if (
      options.excludeMessageId !== undefined &&
      options.excludeMessageId !== null &&
      options.excludeMessageId.trim() !== ""
    ) {
      params.excludeSourceId = options.excludeMessageId;
    }
    if (options.excludeRecent !== undefined) {
      params.excludeRecent = Math.max(0, Math.floor(options.excludeRecent));
    }
    if (options.maxClues !== undefined) {
      params.maxClues = Math.max(1, Math.floor(options.maxClues));
    }
    if (options.maxTokens !== undefined) {
      params.maxTokens = Math.max(1, Math.floor(options.maxTokens));
    }

    const raw = await this.#request("precheck", params);
    if (!isObjectRecord(raw) || !Array.isArray(raw.clues)) {
      throw new Error("blood memory-serve: invalid precheck response");
    }
    const clues: PrecheckClue[] = [];
    for (const item of raw.clues) {
      if (!isObjectRecord(item)) {
        continue;
      }
      const focusVal = item.focus;
      clues.push({
        eventId: readRequiredNumber(item, "eventId"),
        sessionId: readRequiredString(item, "sessionId"),
        scope: fromBloodMemoryScope(
          readRequiredString(item, "scope"),
          options.scopes,
        ),
        seq: readRequiredNumber(item, "seq"),
        ts: readRequiredNumber(item, "ts"),
        role: "",
        kind: "",
        sessionTitle: "",
        snippet: readRequiredString(item, "snippet"),
        originalLength: readRequiredNumber(item, "originalLen"),
        truncated: readRequiredBoolean(item, "truncated"),
        matchedTerms: [],
        ...(typeof focusVal === "string" ? { focus: focusVal } : {}),
        score: readRequiredNumber(item, "score"),
      });
    }
    return {
      clues,
      text: readRequiredString(raw, "text"),
      estimatedTokens: readRequiredNumber(raw, "estimatedTokens"),
      recallCueDetected: readRequiredBoolean(raw, "recallCueDetected"),
    };
  }

  async promptNote(
    scopes: readonly string[],
    options?: PromptNoteOptions & { readonly maxChars?: number },
  ): Promise<string> {
    const bloodScopes = scopes.map((s) => toBloodMemoryScope(s));
    const params: Record<string, unknown> = {
      scopes: bloodScopes,
      globalLeaderConvId: this.#leaderId(),
      includeDirectory: options?.includeDirectory !== false,
    };
    if (
      options?.excludeSessionId !== undefined &&
      options.excludeSessionId !== null &&
      options.excludeSessionId.trim() !== ""
    ) {
      params.excludeSessionId = options.excludeSessionId;
    }
    if (options?.maxChars !== undefined) {
      params.maxChars = Math.max(1, Math.floor(options.maxChars));
    }
    const pre = options?.precheck;
    if (pre !== undefined && pre.query.trim() !== "") {
      params.precheckQuery = pre.query;
      if (
        pre.currentSessionId !== undefined &&
        pre.currentSessionId !== null &&
        pre.currentSessionId.trim() !== ""
      ) {
        params.precheckCurrentSessionId = pre.currentSessionId;
      }
      if (
        pre.excludeMessageId !== undefined &&
        pre.excludeMessageId !== null &&
        pre.excludeMessageId.trim() !== ""
      ) {
        params.precheckExcludeSourceId = pre.excludeMessageId;
      }
      if (pre.excludeRecent !== undefined) {
        params.precheckExcludeRecent = Math.max(
          0,
          Math.floor(pre.excludeRecent),
        );
      }
      if (pre.maxClues !== undefined) {
        params.precheckMaxClues = Math.max(1, Math.floor(pre.maxClues));
      }
      if (pre.maxTokens !== undefined) {
        params.precheckMaxTokens = Math.max(1, Math.floor(pre.maxTokens));
      }
    }

    const raw = await this.#request("promptNote", params);
    if (!isObjectRecord(raw)) {
      throw new Error("blood memory-serve: invalid promptNote response");
    }
    return readRequiredString(raw, "text");
  }

  async setHotCache(
    scope: string,
    input: {
      readonly id?: string | undefined;
      readonly key: string;
      readonly value: string;
      readonly sourceEventIds?: readonly number[] | undefined;
      readonly nowMs?: number | undefined;
    },
  ): Promise<BloodHotCacheRecord> {
    const bloodScope = toBloodMemoryScope(scope);
    const id =
      input.id !== undefined && input.id.trim() !== ""
        ? input.id.trim()
        : `hc_${randomUUID().slice(0, 12)}`;
    const sourceIds = (input.sourceEventIds ?? []).filter(
      (eventId) => Number.isSafeInteger(eventId) && eventId > 0,
    );
    const params: Record<string, unknown> = {
      scope: bloodScope,
      id,
      key: input.key,
      value: input.value,
      sourceEventIds: JSON.stringify(sourceIds),
    };
    if (input.nowMs !== undefined && Number.isFinite(input.nowMs)) {
      params.nowMs = Math.floor(input.nowMs);
    }

    const raw = await this.#request("setHotCache", params);
    if (!isObjectRecord(raw) || raw.sourceEventIds !== params.sourceEventIds) {
      throw new Error("blood memory-serve: invalid setHotCache response");
    }
    return {
      id: readRequiredString(raw, "id"),
      scope: fromBloodMemoryScope(readRequiredString(raw, "scope"), [scope]),
      key: readRequiredString(raw, "key"),
      value: readRequiredString(raw, "value"),
      sourceEventIds: sourceIds,
      status: "active",
      updatedAt: readRequiredNumber(raw, "updatedAt"),
    };
  }

  async readEventText(
    scopes: readonly string[],
    eventId: number,
  ): Promise<string | null> {
    const raw = await this.#request("readEventText", {
      globalLeaderConvId: this.#leaderId(),
      scopes: scopes.map((s) => toBloodMemoryScope(s)),
      eventId: Math.floor(eventId),
    });
    if (!isObjectRecord(raw)) {
      throw new Error("blood memory-serve: invalid readEventText response");
    }
    const text = raw.text;
    if (text === null) {
      return null;
    }
    if (typeof text === "string") {
      return text;
    }
    throw new Error("blood memory-serve: invalid readEventText text field");
  }

  async status(): Promise<BloodMemoryStatus> {
    const raw = await this.#request("status", {});
    return this.#parseStatus(raw);
  }

  async #sendStatusDirect(): Promise<BloodMemoryStatus> {
    const raw = await this.#requestRaw("status", {}, this.#cfg.timeoutMs);
    return this.#parseStatus(raw);
  }

  #parseStatus(raw: unknown): BloodMemoryStatus {
    if (
      !isObjectRecord(raw) ||
      !isObjectRecord(raw.cursor) ||
      !isObjectRecord(raw.counts)
    ) {
      throw new Error("blood memory-serve: invalid status response");
    }
    return {
      ok: true,
      backend: "blood",
      serverVersion: readRequiredString(raw, "serverVersion"),
      hostDbPath: readRequiredString(raw, "hostDbPath"),
      memoryDbPath: readRequiredString(raw, "memoryDbPath"),
      hostReadOnly: readRequiredBoolean(raw, "hostReadOnly"),
      pid: this.pid,
      cursor: {
        lastRowid: readRequiredNumber(raw.cursor, "lastRowid"),
        lastToken: readRequiredString(raw.cursor, "lastToken"),
        repairThrough: readRequiredNumber(raw.cursor, "repairThrough"),
        repairNext: readRequiredNumber(raw.cursor, "repairNext"),
      },
      counts: {
        sessions: readRequiredNumber(raw.counts, "sessions"),
        visibleSessions: readRequiredNumber(raw.counts, "visibleSessions"),
        events: readRequiredNumber(raw.counts, "events"),
        ftsU61: readRequiredNumber(raw.counts, "ftsU61"),
        ftsTri: readRequiredNumber(raw.counts, "ftsTri"),
        sessionIndex: readRequiredNumber(raw.counts, "sessionIndex"),
        hotCacheActive: readRequiredNumber(raw.counts, "hotCacheActive"),
      },
    };
  }

  async shutdown(): Promise<void> {
    if (this.#shuttingDown !== null) {
      await this.#shuttingDown;
      return;
    }
    this.#closed = true;
    const child = this.#child;
    if (child === null) {
      return;
    }
    const isAlive = (): boolean =>
      child.exitCode === null && child.signalCode === null;
    const task = (async (): Promise<void> => {
      try {
        if (isAlive()) {
          await this.#requestRaw("shutdown", {}, SHUTDOWN_TIMEOUT_MS);
        }
      } catch {
        // Best effort: fall through to closing stdin / signal termination.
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
      this.#rejectAllPending(new Error("BloodMemoryClient shut down"));
      this.#child = null;
    })();
    this.#shuttingDown = task;
    await task;
  }

  async #request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.#cfg.timeoutMs,
  ): Promise<unknown> {
    if (this.#closed) {
      throw new Error(`BloodMemoryClient is shut down (${method})`);
    }
    if (this.#starting !== null) {
      await this.#starting;
    } else if (!this.running) {
      if (!this.#startedOnce) {
        throw new Error(`yuki-server memory-serve is not started (${method})`);
      }
      if (this.#respawnCount >= MAX_UNEXPECTED_RESPAWNS) {
        throw new Error(
          `yuki-server memory-serve exceeded unexpected respawn limit (${MAX_UNEXPECTED_RESPAWNS})`,
        );
      }
      this.#respawnCount += 1;
      this.#warn(
        `[memory-log:blood] respawning yuki-server memory-serve after unexpected exit (attempt ${this.#respawnCount}/${MAX_UNEXPECTED_RESPAWNS})`,
      );
      await this.start();
    }
    return this.#requestRaw(method, params, timeoutMs);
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
      throw new Error(`yuki-server memory-serve is not running (${method})`);
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes > MAX_LINE_BYTES) {
      throw new Error(
        `yuki-server memory-serve request exceeds ${MAX_LINE_BYTES} byte line cap (${lineBytes} bytes, ${method})`,
      );
    }
    const payload = `${line}\n`;

    const response = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new Error(
            `yuki-server memory-serve timed out after ${timeoutMs}ms (${method})`,
          ),
        );
      }, timeoutMs);
      timer.unref();

      this.#pending.set(id, {
        resolve,
        reject,
        timer,
      });

      child.stdin.write(payload, "utf8", (err) => {
        if (err) {
          this.#retire(child);
        }
      });
    });
    return response;
  }

  #onStdout(chunk: string): void {
    this.#stdoutBuf += chunk;
    for (;;) {
      const nl = this.#stdoutBuf.indexOf("\n");
      if (nl === -1) {
        return;
      }
      const line = this.#stdoutBuf.slice(0, nl).trim();
      this.#stdoutBuf = this.#stdoutBuf.slice(nl + 1);
      if (line === "") {
        continue;
      }
      let parsed: unknown = undefined;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        this.#warn(
          `[memory-log:blood] malformed JSON from memory-serve: ${error instanceof Error ? error.message : String(error)}`,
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
            : "unknown memory-serve RPC error";
        const code =
          typeof parsed.error.code === "number" ? parsed.error.code : -32_000;
        entry.reject(new Error(`blood memory-serve(${code}): ${msg}`));
      } else {
        entry.resolve(parsed.result);
      }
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
