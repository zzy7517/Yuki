import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MemoryCacheEntry, MemorySearchHit } from "@yuki/client-contracts";
import type { MemoryLogSource } from "../../memory/log-source";
import type {
  HostPlugin,
  HostPluginContext,
  SessionMemoryScope,
} from "../types";
import {
  BloodMemoryClient,
  memoryHostDbPath,
  resolveBloodMemoryBackend,
  type BloodHotCacheRecord,
  type BloodMemoryBackendConfig,
  type BloodMemoryStatus,
  type BloodMemorySyncReport,
  type ResolvedBloodMemoryBackend,
} from "./blood-memory";
import { MEMORY_LOG_MANIFEST, MEMORY_LOG_PLUGIN_ID } from "./manifest";
import type { PrecheckOptions } from "./precheck";
import type { PrecheckResult } from "./precheck-rules";
import {
  MemoryLogStore,
  type EventFullSliceResult,
  type FailureHit,
  type FileHistoryHit,
  type HostSyncResolvers,
  type PromptNoteOptions,
  type ReadOnlyQueryResult,
  type ReadWindowResult,
  type ScopeStatsRow,
  type SessionSummaryRow,
} from "./store";
import { buildMemoryLogTools, MEMORY_LOG_TOOL_INSTRUCTIONS } from "./tools";

export {
  BloodMemoryClient,
  fromBloodMemoryScope,
  resolveBloodMemoryBackend,
  resolveBloodMemoryBinary,
  toBloodMemoryScope,
} from "./blood-memory";
export type {
  BloodHotCacheRecord,
  BloodMemoryBackendConfig,
  BloodMemoryStatus,
  BloodMemorySyncReport,
  MemoryBackendMode,
  ResolvedBloodMemoryBackend,
  ResolvedMemoryBackend,
} from "./blood-memory";
export { MEMORY_LOG_MANIFEST, MEMORY_LOG_PLUGIN_ID } from "./manifest";
export { MEMORY_LOG_TOOL_INSTRUCTIONS } from "./tools";
export {
  extractPrecheckTerms,
  hasRecallCue,
  preparePrecheckQuery,
} from "./terms";
export { formatPrecheckClues } from "./precheck-rules";
export { runPrecheck } from "./precheck";
export type { ExtractedTerm } from "./terms";
export type { PrecheckOptions } from "./precheck";
export type { PrecheckClue, PrecheckResult } from "./precheck-rules";
export { MemoryLogStore } from "./store";
export type {
  EventFullSliceResult,
  FailureHit,
  FileHistoryHit,
  HostSyncResolvers,
  PromptNoteOptions,
  ReadOnlyQueryResult,
  ReadWindowResult,
  ScopeStatsRow,
  SessionSummaryRow,
} from "./store";

export interface MemoryLogPluginDeps {
  dataDir: string;
  source: MemoryLogSource;
  resolvers: HostSyncResolvers | (() => HostSyncResolvers);
  warn: (line: string) => void;
  blood?: BloodMemoryBackendConfig;
  refine?: (
    sessionId: string,
    transcript: string,
    signal: AbortSignal,
  ) => Promise<string | null>;
}

const EMPTY_PRECHECK_RESULT: PrecheckResult = {
  clues: [],
  text: "",
  estimatedTokens: 0,
  recallCueDetected: false,
};

/**
 * Built-in Yuki host plugin implementing Hatchery's three-tier memory architecture:
 * - L2: immutable SQLite event log (`memory-log.db`) synced from host messages, tool calls & task activity
 * - L1: high-scent session directory & topic pointers into L2 `[start_seq..end_seq]`
 * - L0: zero-hop hot cache with source event traceability & superseding history
 */
export class MemoryLogPlugin implements HostPlugin {
  readonly manifest = MEMORY_LOG_MANIFEST;
  readonly #deps: MemoryLogPluginDeps;
  readonly #bloodConfig: BloodMemoryBackendConfig | undefined;
  readonly #dbPath: string;
  #store: MemoryLogStore | null = null;
  #blood: BloodMemoryClient | null = null;
  #closingBlood: Promise<void> | null = null;
  #storeBackend: "ts" | "blood" | undefined;
  #repairTimer: ReturnType<typeof setTimeout> | undefined;
  #signal: AbortSignal | undefined;

  constructor(deps: MemoryLogPluginDeps) {
    this.#deps = deps;
    this.#bloodConfig = deps.blood;
    const customMemPath = deps.blood?.memoryDbPath?.trim();
    this.#dbPath =
      customMemPath !== undefined && customMemPath !== ""
        ? customMemPath
        : join(deps.dataDir, "memory-log.db");
  }

  get id(): string {
    return MEMORY_LOG_PLUGIN_ID;
  }

  get active(): boolean {
    return this.#signal?.aborted === false;
  }

  get backend(): "ts" | "blood" {
    return this.#blood !== null || this.#closingBlood !== null ? "blood" : "ts";
  }

  get bloodPid(): number | null {
    return this.#blood?.pid ?? null;
  }

  get dbPath(): string {
    return this.#dbPath;
  }

  /** Total on-disk size of `memory-log.db` (plus active WAL file, if any) in bytes. */
  storageSizeBytes(): number {
    const mainStat = statSync(this.#dbPath, { throwIfNoEntry: false });
    if (!mainStat) {
      return 0;
    }
    const walStat = statSync(`${this.#dbPath}-wal`, { throwIfNoEntry: false });
    return mainStat.size + (walStat?.size ?? 0);
  }

  /** Format the canonical memory-log session identifier for a host conversation without leaking key conventions. */
  conversationSessionId(conversationId: string): string {
    return `conv:${conversationId}`;
  }

  activate(ctx: HostPluginContext): void | Promise<void> {
    const resolved = resolveBloodMemoryBackend(
      this.#deps.dataDir,
      this.#bloodConfig,
    );
    // A stopped or failed worker does not transfer its database to the TS store.
    this.#storeBackend = resolved.kind;
    if (resolved.kind === "blood") {
      return this.#activateBlood(ctx, resolved);
    }

    this.#signal = ctx.signal;
    ctx.track(() => {
      this.#release();
    });
    this.#ensureStore();
    try {
      this.syncStrict();
    } catch (error) {
      ctx.warn(
        `initial host sync failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    ctx.registerSessionTools(
      (sessionCtx) => {
        if (!this.active) {
          return [];
        }
        const resolveScope =
          sessionCtx.resolveMemoryScope ??
          (sessionCtx.memoryScope
            ? (): SessionMemoryScope | undefined => sessionCtx.memoryScope
            : undefined);
        if (!resolveScope || !resolveScope()) {
          return [];
        }
        return buildMemoryLogTools({
          isActive: () => this.active,
          store: () => {
            if (!this.active) {
              throw new Error("Memory log plugin is inactive");
            }
            return this.#ensureStore();
          },
          sync: () => {
            if (!this.active) {
              throw new Error("Memory log plugin is inactive");
            }
            this.sync();
          },
          scope: resolveScope,
          currentSessionId: () => {
            const convId =
              typeof sessionCtx.conversationId === "function"
                ? sessionCtx.conversationId()
                : sessionCtx.conversationId;
            return convId !== null && convId !== ""
              ? this.conversationSessionId(convId)
              : null;
          },
        });
      },
      { instructions: MEMORY_LOG_TOOL_INSTRUCTIONS },
    );

    ctx.registerPromptNote((scope, query) => {
      if (!this.active) {
        return "";
      }
      this.sync();
      return this.#ensureStore().directory.formatPromptNote(
        scope.scopes,
        query.trim() && scope.role !== "task_worker"
          ? { precheck: { query } }
          : undefined,
      );
    });
  }

  async #activateBlood(
    ctx: HostPluginContext,
    resolved: ResolvedBloodMemoryBackend,
  ): Promise<void> {
    this.#store?.close();
    this.#store = null;
    this.#signal = ctx.signal;
    this.#closingBlood = null;

    const client = new BloodMemoryClient(resolved, (line) => {
      ctx.warn(line);
    });
    this.#blood = client;
    ctx.track(() => {
      this.#release();
    });

    try {
      await client.start();
    } catch (error) {
      if (this.#blood === client) {
        this.#blood = null;
      }
      this.#signal = undefined;
      throw error;
    }

    if (ctx.signal.aborted || this.#blood !== client) {
      await client.shutdown();
      return;
    }

    try {
      await this.syncStrictAsync();
    } catch (error) {
      ctx.warn(
        `initial blood host sync failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!this.active) {
      return;
    }

    ctx.registerPromptNote(async (scope, query) => {
      if (!this.active) {
        return "";
      }
      const note = await this.promptNoteAsync(
        scope,
        query.trim() && scope.role !== "task_worker"
          ? { precheck: { query } }
          : undefined,
      );
      return note;
    });
  }

  async deactivate(): Promise<void> {
    if (this.#closingBlood !== null) {
      await this.#closingBlood;
      return;
    }
    await this.#shutdownBlood();
  }

  #release(): void {
    clearTimeout(this.#repairTimer);
    this.#repairTimer = undefined;
    this.#signal = undefined;
    this.#store?.close();
    this.#store = null;
    if (this.#blood !== null) {
      this.#closingBlood ??= this.#shutdownBloodQuiet();
      void this.#closingBlood;
    }
  }

  async #shutdownBloodQuiet(): Promise<void> {
    try {
      await this.#shutdownBlood();
    } catch {
      // Best-effort teardown when released synchronously via ctx.track.
    }
  }

  async #shutdownBlood(): Promise<void> {
    const client = this.#blood;
    this.#blood = null;
    try {
      if (client !== null) {
        await client.shutdown();
      }
    } finally {
      this.#closingBlood = null;
    }
  }

  /** Sync new host records into L2/L1 and propagate errors to callers tracking sync health. */
  syncStrict(): { syncedEvents: number; touchedSessions: string[] } {
    if (!this.active) {
      return { syncedEvents: 0, touchedSessions: [] };
    }
    const { source, resolvers } = this.#deps;
    const store = this.#ensureStore();
    const started = performance.now();
    let result;
    try {
      result = store.syncFromHost(
        source,
        typeof resolvers === "function" ? resolvers() : resolvers,
      );
    } catch (error) {
      // Failed pages roll back with their cursor. Retry a pending repair
      // even when no user request arrives after a transient write failure.
      if (store.repairPending()) {
        this.#scheduleRepair(30_000);
      }
      throw error;
    }
    // Yield between pages, even if no foreground queries arrive. A slow batch
    // leaves the event loop proportionally more time for interactive requests.
    if (!store.repairPending()) {
      clearTimeout(this.#repairTimer);
      this.#repairTimer = undefined;
    } else {
      this.#scheduleRepair(Math.max(50, (performance.now() - started) * 5));
    }
    return result;
  }

  #scheduleRepair(delay: number): void {
    if (this.#repairTimer || !this.active) {
      return;
    }
    this.#repairTimer = setTimeout(() => {
      this.#repairTimer = undefined;
      this.sync();
    }, delay);
    this.#repairTimer.unref();
  }

  /** Sync new host records into L2/L1 when the plugin is active. */
  sync(): { syncedEvents: number; touchedSessions: string[] } {
    if (!this.active) {
      return { syncedEvents: 0, touchedSessions: [] };
    }
    try {
      return this.syncStrict();
    } catch (error) {
      this.#deps.warn(
        `[plugin:${this.id}] sync failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { syncedEvents: 0, touchedSessions: [] };
    }
  }

  /** Optional LLM-assisted L1 directory refinement that preserves exact L2 seq bounds. */
  async refineSession(sessionId: string): Promise<boolean> {
    const signal = this.#signal;
    const active = (): boolean => signal !== undefined && !signal.aborted;
    if (!signal || !active() || !this.#deps.refine) {
      return false;
    }
    this.sync();
    const store = this.#ensureStore();
    const scope = store.journal.getSessionScope(sessionId);
    if (scope === null || scope === "") {
      return false;
    }
    const overview = store.history.readWindow(
      [scope],
      sessionId,
      1,
      80,
      12_000,
    );
    if (!overview || overview.events.length === 0) {
      return false;
    }
    const expectedEndSeq = overview.events[overview.events.length - 1]?.seq;
    if (expectedEndSeq === undefined) {
      return false;
    }
    const transcript = overview.events
      .map(
        (e) =>
          `[seq ${e.seq} ${e.role}/${e.kind}${e.toolName !== null && e.toolName !== "" ? `:${e.toolName}` : ""}] ${e.content}`,
      )
      .join("\n");
    const refined = await this.#deps.refine(sessionId, transcript, signal);
    if (!active() || this.#signal !== signal || this.#store !== store) {
      return false;
    }
    if (refined === null || refined === "" || !refined.trim()) {
      return false;
    }
    return store.journal.refineSessionIndex(
      sessionId,
      refined,
      undefined,
      expectedEndSeq,
    );
  }

  /** Per-scope counts of active notes and visible sessions (read-only, never creates an empty DB). */
  scopeStats(scopes: readonly string[]): Map<string, ScopeStatsRow> {
    if (this.active) {
      this.sync();
    }
    const empty = new Map<string, ScopeStatsRow>();
    for (const scope of scopes) {
      empty.set(scope, { notesCount: 0, sessionsCount: 0, updatedAt: null });
    }
    return this.#withExistingReadableStore(empty, (store) =>
      store.history.scopeStats(scopes),
    );
  }

  /** Read saved L0 + L1 view for the UI memory panel (works even while paused). */
  inspect(
    scopes: readonly string[],
    page = 1,
  ): { text: string; hasMore: boolean } {
    if (this.active) {
      this.sync();
    }
    return this.#withExistingReadableStore(
      { text: "", hasMore: false },
      (store) => store.directory.formatInspect(scopes, page),
    );
  }

  /** Search L2 raw logs for the UI memory panel (works even while paused). */
  search(
    scopes: readonly string[],
    query: string,
    limit = 20,
  ): MemorySearchHit[] {
    if (this.active) {
      this.sync();
    }
    return this.#withExistingReadableStore([], (store) =>
      store.history.search(scopes, query, { limit }),
    );
  }

  listCache(
    scopes: readonly string[],
    includeInactive = false,
  ): MemoryCacheEntry[] {
    if (this.active) {
      this.sync();
    }
    return this.#withExistingReadableStore([], (store) =>
      store.cache.listHotCache(scopes, { includeInactive }),
    );
  }

  /** Both parts of the browser page use the same refresh and the same connection. */
  readScope(
    scope: string,
    options: { includeInactive: boolean; sessionLimit: number },
  ): { entries: MemoryCacheEntry[]; sessions: SessionSummaryRow[] } {
    if (this.active) {
      this.syncStrict();
    }
    return this.#withExistingReadableStore(
      { entries: [], sessions: [] },
      (store) => ({
        entries: store.cache.listHotCache([scope], {
          includeInactive: options.includeInactive,
        }),
        sessions: store.history.listSessions([scope], {
          limit: options.sessionLimit,
        }),
      }),
    );
  }

  setCache(
    scope: string,
    input: {
      key: string;
      value: string;
      sourceEventIds?: readonly number[];
      expiresAt?: number | null;
    },
  ): MemoryCacheEntry {
    return this.#withReadableStore((store) =>
      store.cache.setHotCache(scope, input),
    );
  }

  invalidateCache(scopes: readonly string[], id: string): boolean {
    return this.#withExistingReadableStore(false, (store) =>
      store.cache.invalidateHotCache(scopes, id),
    );
  }

  restoreCache(scopes: readonly string[], id: string): MemoryCacheEntry | null {
    return this.#withExistingReadableStore(null, (store) =>
      store.cache.restoreHotCache(scopes, id),
    );
  }

  listSessions(
    scopes: readonly string[],
    limitOrOptions?:
      | number
      | { limit?: number; sinceTs?: number; query?: string },
  ): SessionSummaryRow[] {
    if (this.active) {
      this.sync();
    }
    const options =
      typeof limitOrOptions === "number"
        ? { limit: limitOrOptions }
        : (limitOrOptions ?? { limit: 30 });
    return this.#withExistingReadableStore([], (store) =>
      store.history.listSessions(scopes, options),
    );
  }

  readWindow(
    scopes: readonly string[],
    sessionId: string,
    fromSeq = 1,
    toSeq?: number,
  ): ReadWindowResult | null {
    if (this.active) {
      this.sync();
    }
    return this.#withExistingReadableStore(null, (store) =>
      store.history.readWindow(scopes, sessionId, fromSeq, toSeq),
    );
  }

  readAround(
    scopes: readonly string[],
    sessionId: string,
    aroundSeq: number,
    options?: { before?: number; after?: number; maxChars?: number },
  ): ReadWindowResult | null {
    if (this.active) {
      this.sync();
    }
    return this.#withExistingReadableStore(null, (store) =>
      store.history.readAround(scopes, sessionId, aroundSeq, options),
    );
  }

  readEventsFull(
    scopes: readonly string[],
    eventIds: readonly number[],
    options?: { offset?: number; limit?: number },
  ): EventFullSliceResult[] {
    if (this.active) {
      this.sync();
    }
    return this.#withExistingReadableStore([], (store) =>
      store.history.readEventsFull(scopes, eventIds, options),
    );
  }

  readEventFull(
    scopes: readonly string[],
    eventId: number,
    options?: { offset?: number; limit?: number },
  ): EventFullSliceResult | null {
    if (this.active) {
      this.sync();
    }
    return this.#withExistingReadableStore(null, (store) =>
      store.history.readEventFull(scopes, eventId, options),
    );
  }

  fileHistory(
    scopes: readonly string[],
    filePath: string,
    options?: { limit?: number; sessionId?: string },
  ): FileHistoryHit[] {
    if (this.active) {
      this.sync();
    }
    return this.#withReadableStore((store) =>
      store.history.fileHistory(scopes, filePath, options),
    );
  }

  listFailures(
    scopes: readonly string[],
    options?: { limit?: number; sessionId?: string; toolName?: string },
  ): FailureHit[] {
    if (this.active) {
      this.sync();
    }
    return this.#withReadableStore((store) =>
      store.history.listFailures(scopes, options),
    );
  }

  queryReadOnly(
    scopes: readonly string[],
    sql: string,
    maxRows?: number,
  ): ReadOnlyQueryResult {
    if (this.active) {
      this.sync();
    }
    return this.#withReadableStore((store) =>
      store.history.queryReadOnly(scopes, sql, {
        ...(maxRows === undefined ? {} : { maxRows }),
      }),
    );
  }

  /** Sync new host records through the active backend (Blood `memory-serve` or TS fallback), propagating errors. */
  async syncStrictAsync(): Promise<BloodMemorySyncReport> {
    if (!this.active) {
      return {
        syncedEvents: 0,
        skippedDuplicates: 0,
        touchedSessions: 0,
        cursorRowid: 0,
        repairPending: false,
      };
    }
    if (this.#blood !== null) {
      const report = await this.#blood.sync();
      return report;
    }
    const res = this.syncStrict();
    return {
      syncedEvents: res.syncedEvents,
      skippedDuplicates: 0,
      touchedSessions: res.touchedSessions.length,
      cursorRowid: 0,
      repairPending: this.#ensureStore().repairPending(),
    };
  }

  /** Sync new host records through the active backend, warning on failure. */
  async syncAsync(): Promise<BloodMemorySyncReport> {
    if (!this.active) {
      return {
        syncedEvents: 0,
        skippedDuplicates: 0,
        touchedSessions: 0,
        cursorRowid: 0,
        repairPending: false,
      };
    }
    try {
      return await this.syncStrictAsync();
    } catch (error) {
      this.#deps.warn(
        `[plugin:${this.id}] sync failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return {
        syncedEvents: 0,
        skippedDuplicates: 0,
        touchedSessions: 0,
        cursorRowid: 0,
        repairPending: false,
      };
    }
  }

  /** Run 0-token rare-word historical precheck through Blood `memory-serve` (or TS fallback). */
  async precheckAsync(
    scopes: readonly string[],
    query: string,
    options?: Omit<PrecheckOptions, "scopes" | "query">,
  ): Promise<PrecheckResult> {
    if (!this.active) {
      return EMPTY_PRECHECK_RESULT;
    }
    if (this.#blood !== null) {
      const result = await this.#blood.precheck({
        scopes,
        query,
        ...(options?.currentSessionId !== undefined
          ? { currentSessionId: options.currentSessionId }
          : {}),
        ...(options?.excludeMessageId !== undefined
          ? { excludeMessageId: options.excludeMessageId }
          : {}),
        ...(options?.excludeRecent !== undefined
          ? { excludeRecent: options.excludeRecent }
          : {}),
        ...(options?.maxClues !== undefined
          ? { maxClues: options.maxClues }
          : {}),
        ...(options?.maxTokens !== undefined
          ? { maxTokens: options.maxTokens }
          : {}),
      });
      return result;
    }
    return this.#ensureStore().directory.precheck(scopes, query, options);
  }

  /** Format prompt note through Blood `memory-serve` (or TS fallback) after syncing committed host records. */
  async promptNoteAsync(
    scope: SessionMemoryScope,
    options?: PromptNoteOptions & { readonly maxChars?: number },
  ): Promise<string> {
    if (!this.active) {
      return "";
    }
    if (this.#blood !== null) {
      const note = await this.#blood.promptNote(scope.scopes, options);
      return note;
    }
    return this.promptNote(scope, options);
  }

  /** Upsert an active L0 hot-cache fact through Blood `memory-serve` (or TS fallback). */
  async setHotCacheAsync(
    scope: string,
    input: {
      readonly id?: string | undefined;
      readonly key: string;
      readonly value: string;
      readonly sourceEventIds?: readonly number[] | undefined;
      readonly nowMs?: number | undefined;
    },
  ): Promise<BloodHotCacheRecord> {
    if (this.#blood !== null) {
      const record = await this.#blood.setHotCache(scope, input);
      return record;
    }
    const saved = this.setCache(scope, {
      key: input.key,
      value: input.value,
      ...(input.sourceEventIds !== undefined
        ? { sourceEventIds: input.sourceEventIds }
        : {}),
    });
    return {
      id: saved.id,
      scope: saved.scope,
      key: saved.key,
      value: saved.value,
      sourceEventIds: saved.sourceEventIds,
      status: "active",
      updatedAt: saved.updatedAt,
    };
  }

  /** Read redacted event text (including >16KB full text) with live scope re-check. */
  async readEventTextAsync(
    scopes: readonly string[],
    eventId: number,
  ): Promise<string | null> {
    if (this.#blood !== null) {
      const text = await this.#blood.readEventText(scopes, eventId);
      return text;
    }
    return this.readEventFull(scopes, eventId)?.text ?? null;
  }

  /** Return live backend status, cursor, and table counts from Blood `memory-serve` (or TS status). */
  async statusAsync(): Promise<
    | BloodMemoryStatus
    | {
        readonly ok: true;
        readonly backend: "ts";
        readonly active: boolean;
        readonly memoryDbPath: string;
      }
  > {
    if (this.#blood !== null) {
      const status = await this.#blood.status();
      return status;
    }
    return {
      ok: true,
      backend: "ts",
      active: this.active,
      memoryDbPath: this.#dbPath,
    };
  }

  /** Format prompt note directly for a given host-resolved scope. */
  promptNote(scope: SessionMemoryScope, options?: PromptNoteOptions): string {
    if (!this.active) {
      return "";
    }
    this.sync();
    return this.#ensureStore().directory.formatPromptNote(
      scope.scopes,
      options,
    );
  }

  test(): boolean {
    if (this.#usesBloodStore()) {
      return this.#blood?.running === true;
    }
    return this.#withReadableStore((store) => store.selfTest());
  }

  /** Direct access to store when active (primarily for tests and diagnostics). */
  store(): MemoryLogStore {
    return this.#ensureStore();
  }

  #usesBloodStore(): boolean {
    const kind =
      this.#storeBackend ??
      resolveBloodMemoryBackend(this.#deps.dataDir, this.#bloodConfig).kind;
    return kind === "blood";
  }

  #assertTsStoreAllowed(): void {
    if (this.#usesBloodStore()) {
      throw new Error(
        this.backend === "blood"
          ? "Legacy TS MemoryLogStore is disabled while Blood memory backend is active"
          : "Legacy TS MemoryLogStore is disabled for a Blood memory database",
      );
    }
  }

  #openTsStore(): MemoryLogStore {
    // Even a temporary reader initializes tables and can change journal mode.
    const options = { bigint: true, throwIfNoEntry: false } as const;
    const memory = statSync(this.#dbPath, options);
    if (memory) {
      const host = statSync(
        memoryHostDbPath(this.#deps.dataDir, this.#bloodConfig),
        options,
      );
      if (host && host.dev === memory.dev && host.ino === memory.ino) {
        throw new Error("Memory database must be separate from Host SQLite");
      }
    }
    return new MemoryLogStore(this.#dbPath);
  }

  #ensureStore(): MemoryLogStore {
    this.#assertTsStoreAllowed();
    this.#store ??= this.#openTsStore();
    return this.#store;
  }

  #withExistingReadableStore<T>(
    fallback: T,
    fn: (store: MemoryLogStore) => T,
  ): T {
    this.#assertTsStoreAllowed();
    if (this.#store) {
      return fn(this.#store);
    }
    if (!existsSync(this.#dbPath)) {
      return fallback;
    }
    return this.#withReadableStore(fn);
  }

  #withReadableStore<T>(fn: (store: MemoryLogStore) => T): T {
    this.#assertTsStoreAllowed();
    if (this.#store) {
      return fn(this.#store);
    }
    const temp = this.#openTsStore();
    try {
      return fn(temp);
    } finally {
      temp.close();
    }
  }
}
