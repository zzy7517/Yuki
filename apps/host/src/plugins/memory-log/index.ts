import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { MemoryCacheEntry, MemorySearchHit } from "@yuki/client-contracts";
import type { MemoryLogSource } from "../../memory/log-source";
import type {
  HostPlugin,
  HostPluginContext,
  SessionMemoryScope,
} from "../types";
import { MEMORY_LOG_MANIFEST, MEMORY_LOG_PLUGIN_ID } from "./manifest";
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

export { MEMORY_LOG_MANIFEST, MEMORY_LOG_PLUGIN_ID } from "./manifest";
export { MEMORY_LOG_TOOL_INSTRUCTIONS } from "./tools";
export {
  estimateTokens,
  extractPrecheckTerms,
  hasRecallCue,
  preparePrecheckQuery,
} from "./terms";
export {
  countIndependentHits,
  formatPrecheckClues,
} from "./precheck-rules";
export { runPrecheck } from "./precheck";
export type { ExtractedTerm } from "./terms";
export type { PrecheckOptions } from "./precheck";
export type {
  PrecheckCandidateEvent,
  PrecheckCandidateInput,
  PrecheckClue,
  PrecheckResult,
  PrecheckTermHit,
  RankedPrecheckCandidate,
} from "./precheck-rules";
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
  refine?: (
    sessionId: string,
    transcript: string,
    signal: AbortSignal,
  ) => Promise<string | null>;
}

/**
 * Built-in Yuki host plugin implementing Hatchery's three-tier memory architecture:
 * - L2: immutable SQLite event log (`memory-log.db`) synced from host messages, tool calls & task activity
 * - L1: high-scent session directory & topic pointers into L2 `[start_seq..end_seq]`
 * - L0: zero-hop hot cache with source event traceability & superseding history
 */
export class MemoryLogPlugin implements HostPlugin {
  readonly manifest = MEMORY_LOG_MANIFEST;
  readonly #deps: MemoryLogPluginDeps;
  readonly #dbPath: string;
  #store: MemoryLogStore | null = null;
  #repairTimer: ReturnType<typeof setTimeout> | undefined;
  #signal: AbortSignal | undefined;

  constructor(deps: MemoryLogPluginDeps) {
    this.#deps = deps;
    this.#dbPath = join(deps.dataDir, "memory-log.db");
  }

  get id(): string {
    return MEMORY_LOG_PLUGIN_ID;
  }

  get active(): boolean {
    return this.#signal?.aborted === false;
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

  activate(ctx: HostPluginContext): void {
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

  #release(): void {
    clearTimeout(this.#repairTimer);
    this.#repairTimer = undefined;
    this.#signal = undefined;
    this.#store?.close();
    this.#store = null;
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
    return this.#withReadableStore((store) => store.selfTest());
  }

  /** Direct access to store when active (primarily for tests and diagnostics). */
  store(): MemoryLogStore {
    return this.#ensureStore();
  }

  #ensureStore(): MemoryLogStore {
    if (!this.#store) {
      this.#store = new MemoryLogStore(this.#dbPath);
    }
    return this.#store;
  }

  #withExistingReadableStore<T>(
    fallback: T,
    fn: (store: MemoryLogStore) => T,
  ): T {
    if (this.#store) {
      return fn(this.#store);
    }
    if (!existsSync(this.#dbPath)) {
      return fallback;
    }
    return this.#withReadableStore(fn);
  }

  #withReadableStore<T>(fn: (store: MemoryLogStore) => T): T {
    if (this.#store) {
      return fn(this.#store);
    }
    const temp = new MemoryLogStore(this.#dbPath);
    try {
      return fn(temp);
    } finally {
      temp.close();
    }
  }
}
