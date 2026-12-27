import {
  sqlNumber,
  rowOf,
  optionalRow,
  requiredRow,
  sqlText,
  sqlNullableText,
} from "@yuki/host-core/store";
import { DatabaseSync, type SQLInputValue, constants } from "node:sqlite";
import { MemoryLogHistory } from "./history";
import { HostLogSync } from "./host-sync";
import { HotCache, type HotCacheInput } from "./hot-cache";
import { initializeMemoryLog } from "./schema";
import type {
  SessionMetaInput,
  AppendEventInput,
  SessionIndexRow,
  HostSyncResolvers,
  TopicPointerRow,
  PromptNoteOptions,
} from "./types";
import { redactEventText } from "./redact";
import { normalizeFilePath } from "./event-data";
import { deflateSync, inflateSync } from "node:zlib";
import { rebuildSessionIndex, refineSessionIndex } from "./session-index";
import type { MemoryLogSource } from "../../memory/log-source";
import type { MemoryCacheEntry } from "@yuki/client-contracts";
import { randomUUID } from "node:crypto";
import { parseJsonStringArray, formatIsoDate } from "./values";
import {
  type PrecheckOptions,
  type PrecheckResult,
  runPrecheck,
} from "./precheck";
import { isBlankOrCommentTail } from "./readonly-query";

const readEventId = rowOf({ id: sqlNumber });
const readNextSequence = rowOf({ max_seq: sqlNumber });
const readSessionScope = rowOf({ scope: sqlText });
const readSessionId = rowOf({ id: sqlText });
const readTopic = rowOf({
  id: sqlText,
  scope: sqlText,
  topic: sqlText,
  hint: sqlText,
  session_id: sqlText,
  start_seq: sqlNumber,
  end_seq: sqlNumber,
  updated_at: sqlNumber,
});
const readTopicInfo = rowOf({
  id: sqlText,
  scope: sqlText,
  project_name: sqlNullableText,
  topic: sqlText,
  hint: sqlText,
  session_id: sqlText,
  start_seq: sqlNumber,
  end_seq: sqlNumber,
  updated_at: sqlNumber,
});
const readSessionIndex = rowOf({
  session_id: sqlText,
  scope: sqlText,
  project_name: sqlNullableText,
  task_id: sqlNullableText,
  summary: sqlText,
  keywords: sqlText,
  tools_used: sqlText,
  start_seq: sqlNumber,
  end_seq: sqlNumber,
  event_count: sqlNumber,
  source: sqlText,
  updated_at: sqlNumber,
});
const readOverview = rowOf({ sessions: sqlNumber, events: sqlNumber });
const readExcludedSession = rowOf({ task_id: sqlNullableText });

export type * from "./types";
const MAX_PROMPT_CACHE_ITEMS = 12;
const MAX_PROMPT_INDEX_ITEMS = 8;
const MAX_PROMPT_NOTE_CHARS = 4000;

/**
 * Dedicated SQLite store for Yuki's three-tier memory log plugin:
 * - L2: immutable raw event log (`sessions`, `events`) with dual FTS5 (`unicode61` + `trigram`)
 * - L1: high-scent session directory and topic pointers (`session_index`, `topic_pointers`)
 * - L0: zero-hop hot cache with source event traceability and superseding history (`hot_cache`)
 */
export class MemoryLogStore {
  readonly #path: string;
  readonly #db: DatabaseSync;
  readonly history: MemoryLogHistory;
  readonly #sync: HostLogSync;
  readonly #cache: HotCache;
  #closed = false;
  #savepointSeq = 0;

  constructor(path: string) {
    this.#path = path;
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    initializeMemoryLog(this.#db);
    this.history = new MemoryLogHistory(this.#db, this.#path);
    this.#sync = new HostLogSync(this.#db, this);
    this.#cache = new HotCache(this.#db);
  }

  get path(): string {
    return this.#path;
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#db.close();
  }

  upsertSession(input: SessionMetaInput): void {
    const updatedAt = input.updatedAt ?? input.startedAt;
    const name = input.projectName?.trim() ?? "";
    const projectName = input.scope === "personal" || name === "" ? null : name;
    this.#db
      .prepare(
        `INSERT INTO sessions (
          id, scope, project_id, project_name, conversation_id, task_id, title, kind,
          started_at, updated_at, archived, deleted
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          scope = excluded.scope,
          project_id = excluded.project_id,
          project_name = CASE
            WHEN excluded.scope = 'personal' THEN NULL
            WHEN excluded.project_name IS NOT NULL AND excluded.project_name <> ''
            THEN excluded.project_name
            WHEN excluded.project_id IS NULL THEN NULL
            ELSE sessions.project_name
          END,
          conversation_id = excluded.conversation_id,
          task_id = excluded.task_id,
          title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE sessions.title END,
          updated_at = MAX(sessions.updated_at, excluded.updated_at),
          archived = excluded.archived,
          deleted = excluded.deleted`,
      )
      .run(
        input.id,
        input.scope,
        input.projectId ?? null,
        projectName,
        input.conversationId ?? null,
        input.taskId ?? null,
        input.title ?? "",
        input.kind ?? "chat",
        input.startedAt,
        updatedAt,
        input.archived === true ? 1 : 0,
        input.deleted === true ? 1 : 0,
      );
  }

  appendEvent(input: AppendEventInput): number | null {
    const { text, redacted, fullText } = redactEventText(input.content);
    if (!text.trim()) {
      return null;
    }

    if (
      input.sourceTable !== undefined &&
      input.sourceTable !== null &&
      input.sourceTable !== "" &&
      input.sourceId !== undefined &&
      input.sourceId !== null &&
      input.sourceId !== ""
    ) {
      const existing = optionalRow(
        this.#db
          .prepare(
            "SELECT id FROM events WHERE source_table = ? AND source_id = ? AND source_revision = ?",
          )
          .get(input.sourceTable, input.sourceId, input.sourceRevision ?? 0),
        readEventId,
      );
      if (existing) {
        return existing.id;
      }
    }

    const filePath = normalizeFilePath(input.filePath);
    const isError = input.isError === true ? 1 : 0;
    const hasFullText = fullText !== undefined ? 1 : 0;

    const savepoint = `sp_append_${(this.#savepointSeq += 1)}`;
    this.#db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const seq =
        input.seq ??
        requiredRow(
          this.#db
            .prepare(
              "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events WHERE session_id = ?",
            )
            .get(input.sessionId),
          readNextSequence,
        ).max_seq + 1;

      const inserted = this.#db
        .prepare(
          `INSERT INTO events (
            session_id, seq, ts, role, kind, tool_name, file_path, is_error,
            content, source_table, source_id, source_revision, redacted, has_full_text
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.sessionId,
          seq,
          input.ts,
          input.role,
          input.kind,
          input.toolName ?? null,
          filePath,
          isError,
          text,
          input.sourceTable ?? null,
          input.sourceId ?? null,
          input.sourceRevision ?? 0,
          redacted ? 1 : 0,
          hasFullText,
        );
      const eventId = Number(inserted.lastInsertRowid);
      if (fullText !== undefined) {
        const compressed = deflateSync(Buffer.from(fullText, "utf8"));
        this.#db
          .prepare(
            "INSERT INTO event_blobs (event_id, codec, char_length, payload) VALUES (?, 'deflate', ?, ?)",
          )
          .run(eventId, fullText.length, compressed);
      }
      this.#db
        .prepare(
          "INSERT INTO events_fts_u61 (rowid, content, tool_name) VALUES (?, ?, ?)",
        )
        .run(eventId, text, input.toolName ?? "");
      this.#db
        .prepare(
          "INSERT INTO events_fts_tri (rowid, content, tool_name) VALUES (?, ?, ?)",
        )
        .run(eventId, text, input.toolName ?? "");
      this.#db
        .prepare(
          `UPDATE sessions
           SET event_count = event_count + 1,
               updated_at = MAX(updated_at, ?)
           WHERE id = ?`,
        )
        .run(input.ts, input.sessionId);
      this.#db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return eventId;
    } catch (error) {
      this.#db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      this.#db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    }
  }

  /**
   * Deterministically build or refresh L1 directory entry (`session_index`) for one session.
   * Preserves exact `[start_seq, end_seq]` pointers into L2 without requiring any LLM call.
   */
  rebuildSessionIndex(sessionId: string): SessionIndexRow | null {
    return rebuildSessionIndex(this.#db, sessionId);
  }
  getSessionScope(sessionId: string): string | null {
    const row = optionalRow(
      this.#db
        .prepare(
          "SELECT scope FROM sessions WHERE id = ? AND archived = 0 AND deleted = 0",
        )
        .get(sessionId),
      readSessionScope,
    );
    return row ? row.scope : null;
  }

  /** Replace an L1 session summary with an LLM-refined directory summary while preserving seq bounds. */
  refineSessionIndex(
    sessionId: string,
    summary: string,
    keywords?: readonly string[],
    expectedEndSeq?: number,
  ): boolean {
    return refineSessionIndex(
      this.#db,
      sessionId,
      summary,
      keywords,
      expectedEndSeq,
    );
  }
  repairPending(): boolean {
    return this.#sync.repairPending();
  }
  /**
   * Incrementally sync Yuki's host database (`message`, `session_entry`, `task_activity`) into L2
   * using rowid cursors persisted in `meta`, and refresh L1 indexes for touched sessions.
   */
  syncFromHost(
    source: MemoryLogSource,
    resolvers: HostSyncResolvers,
  ): {
    syncedEvents: number;
    touchedSessions: string[];
  } {
    return this.#sync.syncFromHost(source, resolvers);
  }
  listHotCache(
    scopes: readonly string[],
    options?: { includeInactive?: boolean; now?: number },
  ): MemoryCacheEntry[] {
    return this.#cache.listHotCache(scopes, options);
  }

  setHotCache(scope: string, input: HotCacheInput): MemoryCacheEntry {
    return this.#cache.setHotCache(scope, input);
  }

  invalidateHotCache(scopes: readonly string[], id: string): boolean {
    return this.#cache.invalidateHotCache(scopes, id);
  }

  restoreHotCache(
    scopes: readonly string[],
    id: string,
    options?: { now?: number },
  ): MemoryCacheEntry | null {
    return this.#cache.restoreHotCache(scopes, id, options);
  }

  recordHotCacheHits(ids: readonly string[]): void {
    this.#cache.recordHotCacheHits(ids);
  }

  upsertTopicPointer(
    scope: string,
    input: {
      topic: string;
      hint: string;
      sessionId: string;
      startSeq: number;
      endSeq: number;
    },
    allowedScopes?: readonly string[],
  ): TopicPointerRow {
    const topic = input.topic.trim().slice(0, 120);
    const hint = input.hint.trim().slice(0, 300);
    if (!topic || !hint) {
      throw new Error("Topic and hint are required");
    }
    if (
      !Number.isFinite(input.startSeq) ||
      !Number.isFinite(input.endSeq) ||
      Math.floor(input.startSeq) < 1 ||
      Math.floor(input.endSeq) < Math.floor(input.startSeq)
    ) {
      throw new Error(
        `Invalid seq range: startSeq (${input.startSeq}) must be >= 1 and endSeq (${input.endSeq}) must be >= startSeq`,
      );
    }
    const startSeq = Math.floor(input.startSeq);
    const endSeq = Math.floor(input.endSeq);
    const scopesToCheck =
      allowedScopes && allowedScopes.length > 0 ? allowedScopes : [scope];
    const placeholders = scopesToCheck.map(() => "?").join(", ");
    const session = optionalRow(
      this.#db
        .prepare(
          `SELECT id FROM sessions
         WHERE id = ? AND scope IN (${placeholders}) AND archived = 0 AND deleted = 0`,
        )
        .get(input.sessionId, ...scopesToCheck),
      readSessionId,
    );
    if (!session) {
      throw new Error(
        `Session not found or outside authorized scope: ${input.sessionId}`,
      );
    }

    const id = `tp_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    this.#db
      .prepare(
        `INSERT INTO topic_pointers (id, scope, topic, hint, session_id, start_seq, end_seq, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, topic, session_id) DO UPDATE SET
           hint = excluded.hint,
           start_seq = excluded.start_seq,
           end_seq = excluded.end_seq,
           updated_at = excluded.updated_at`,
      )
      .run(id, scope, topic, hint, input.sessionId, startSeq, endSeq, now);
    const saved = requiredRow(
      this.#db
        .prepare(
          `SELECT id, scope, topic, hint, session_id, start_seq, end_seq, updated_at
         FROM topic_pointers
         WHERE scope = ? AND topic = ? AND session_id = ?`,
        )
        .get(scope, topic, input.sessionId),
      readTopic,
    );
    return {
      id: saved.id,
      scope: saved.scope,
      topic: saved.topic,
      hint: saved.hint,
      sessionId: saved.session_id,
      startSeq: saved.start_seq,
      endSeq: saved.end_seq,
      updatedAt: saved.updated_at,
    };
  }

  listTopicPointers(scopes: readonly string[], limit = 20): TopicPointerRow[] {
    if (scopes.length === 0) {
      return [];
    }
    const placeholders = scopes.map(() => "?").join(", ");
    const rows = this.#db
      .prepare(
        `SELECT p.id, p.scope, s.project_name, p.topic, p.hint, p.session_id, p.start_seq, p.end_seq, p.updated_at
         FROM topic_pointers p
         JOIN sessions s ON s.id = p.session_id
         WHERE p.scope IN (${placeholders}) AND s.archived = 0 AND s.deleted = 0
         ORDER BY p.updated_at DESC
         LIMIT ?`,
      )
      .all(...scopes, limit)
      .map((row) => readTopicInfo(row));
    return rows.map((row) => {
      const projectName =
        row.scope !== "personal" ? row.project_name?.trim() : undefined;
      return {
        id: row.id,
        scope: row.scope,
        ...(projectName !== undefined && projectName !== ""
          ? { projectName }
          : {}),
        topic: row.topic,
        hint: row.hint,
        sessionId: row.session_id,
        startSeq: row.start_seq,
        endSeq: row.end_seq,
        updatedAt: row.updated_at,
      };
    });
  }

  listSessionIndex(
    scopes: readonly string[],
    limit = 20,
    excludeSessionId?: string | null,
  ): SessionIndexRow[] {
    if (scopes.length === 0) {
      return [];
    }
    const placeholders = scopes.map(() => "?").join(", ");
    const hasExclude =
      excludeSessionId !== undefined &&
      excludeSessionId !== null &&
      excludeSessionId !== "";
    const excludeClause = hasExclude ? " AND i.session_id != ?" : "";
    const params: SQLInputValue[] = hasExclude
      ? [...scopes, excludeSessionId, limit]
      : [...scopes, limit];
    const rows = this.#db
      .prepare(
        `SELECT i.session_id, i.scope, s.project_name, s.task_id, i.summary, i.keywords, i.tools_used,
                i.start_seq, i.end_seq, i.event_count, i.source, i.updated_at
         FROM session_index i
         JOIN sessions s ON s.id = i.session_id
         WHERE i.scope IN (${placeholders}) AND s.archived = 0 AND s.deleted = 0${excludeClause}
         ORDER BY i.updated_at DESC
         LIMIT ?`,
      )
      .all(...params)
      .map((row) => readSessionIndex(row));
    return rows.map((row) => {
      const projectName =
        row.scope !== "personal" ? row.project_name?.trim() : undefined;
      return {
        sessionId: row.session_id,
        scope: row.scope,
        ...(projectName !== undefined && projectName !== ""
          ? { projectName }
          : {}),
        taskId: row.task_id,
        summary: row.summary,
        keywords: parseJsonStringArray(row.keywords),
        toolsUsed: parseJsonStringArray(row.tools_used),
        startSeq: row.start_seq,
        endSeq: row.end_seq,
        eventCount: row.event_count,
        source: row.source === "llm" ? "llm" : "auto",
        updatedAt: row.updated_at,
      };
    });
  }

  overview(scopes: readonly string[]): {
    hotCache: MemoryCacheEntry[];
    sessionIndex: SessionIndexRow[];
    topicPointers: TopicPointerRow[];
    stats: { sessions: number; events: number };
  } {
    if (scopes.length === 0) {
      return {
        hotCache: [],
        sessionIndex: [],
        topicPointers: [],
        stats: { sessions: 0, events: 0 },
      };
    }
    const placeholders = scopes.map(() => "?").join(", ");
    const statsRow = requiredRow(
      this.#db
        .prepare(
          `SELECT COUNT(*) AS sessions, COALESCE(SUM(event_count), 0) AS events
         FROM sessions
         WHERE scope IN (${placeholders}) AND archived = 0 AND deleted = 0 AND event_count > 0`,
        )
        .get(...scopes),
      readOverview,
    );
    return {
      hotCache: this.listHotCache(scopes).slice(0, 20),
      sessionIndex: this.listSessionIndex(scopes, 15),
      topicPointers: this.listTopicPointers(scopes, 15),
      stats: {
        sessions: statsRow.sessions,
        events: statsRow.events,
      },
    };
  }

  /** Run local 0-token rare-word precheck over FTS5 indexes within authorized scopes. */
  precheck(
    scopes: readonly string[],
    query: string,
    options?: Omit<PrecheckOptions, "scopes" | "query">,
  ): PrecheckResult {
    if (this.#closed) {
      return {
        clues: [],
        text: "",
        estimatedTokens: 0,
        recallCueDetected: false,
      };
    }
    return runPrecheck(this.#db, {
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
  }

  formatPromptNote(
    scopes: readonly string[],
    options?: PromptNoteOptions,
  ): string {
    let directoryNote = "";
    if (options?.includeDirectory !== false) {
      const hot = this.listHotCache(scopes).slice(0, MAX_PROMPT_CACHE_ITEMS);
      const rawIndex = this.listSessionIndex(
        scopes,
        MAX_PROMPT_INDEX_ITEMS * 4,
        options?.excludeSessionId,
      );
      const excludedTaskId =
        options?.excludeSessionId !== undefined &&
        options?.excludeSessionId !== null &&
        options?.excludeSessionId !== "" &&
        options.excludeSessionId.trim()
          ? (optionalRow(
              this.#db
                .prepare("SELECT task_id FROM sessions WHERE id = ?")
                .get(options.excludeSessionId),
              readExcludedSession,
            )?.task_id?.trim() ?? "")
          : "";

      interface MergedPromptIndexItem {
        primary: SessionIndexRow;
        extraTask?: SessionIndexRow;
        latestTs: number;
      }

      const mergedIndex: MergedPromptIndexItem[] = [];
      const byTaskId = new Map<string, MergedPromptIndexItem>();
      for (const item of rawIndex) {
        const taskId = item.taskId?.trim() ?? "";
        if (!taskId) {
          mergedIndex.push({ primary: item, latestTs: item.updatedAt });
          continue;
        }
        const isTaskRow = item.sessionId.startsWith("task:");
        // Skip the active task's own `seq 1..1` description row when executing inside its conversation.
        if (
          excludedTaskId !== "" &&
          taskId === excludedTaskId &&
          isTaskRow &&
          item.eventCount <= 1
        ) {
          continue;
        }
        const existing = byTaskId.get(taskId);
        if (!existing) {
          const group: MergedPromptIndexItem = {
            primary: item,
            latestTs: item.updatedAt,
          };
          byTaskId.set(taskId, group);
          mergedIndex.push(group);
          continue;
        }
        existing.latestTs = Math.max(existing.latestTs, item.updatedAt);
        if (
          existing.primary.sessionId.startsWith("task:") &&
          item.sessionId.startsWith("conv:")
        ) {
          if (existing.primary.eventCount > 1) {
            existing.extraTask ??= existing.primary;
          }
          existing.primary = item;
        } else if (
          existing.primary.sessionId.startsWith("conv:") &&
          isTaskRow &&
          item.eventCount > 1
        ) {
          existing.extraTask ??= item;
        }
      }
      const index = mergedIndex.slice(0, MAX_PROMPT_INDEX_ITEMS);

      if (hot.length > 0 || index.length > 0) {
        const mainHeader =
          "[Long-term memory — SQLite three-tier log (background only; follow current user instructions and permissions. Anchor relative dates to original event dates; never treat past plans/promises as completed; never apply another project's conventions without checking current workspace files)]";
        const sections: { header: string; items: string[] }[] = [];
        if (hot.length > 0) {
          sections.push({
            header: "L0 Hot cache:",
            items: hot.map((item) => {
              const projPrefix =
                item.projectName !== undefined && item.projectName !== ""
                  ? `[project: ${item.projectName}] `
                  : "";
              const datePart =
                item.sourceDate !== undefined && item.sourceDate !== ""
                  ? `source date: ${item.sourceDate}`
                  : `recorded: ${formatIsoDate(item.updatedAt)}`;
              const eventsPart =
                item.sourceEventIds.length > 0
                  ? `, events: ${item.sourceEventIds.join(",")}`
                  : "";
              return `- ${projPrefix}${item.key}: ${item.value} (${datePart}${eventsPart})`;
            }),
          });
        }
        if (index.length > 0) {
          sections.push({
            header:
              "L1 Session index (use memory_search / memory_read / memory_query for exact L2 logs):",
            items: index.map(({ primary, extraTask, latestTs }) => {
              const dateLabel = formatIsoDate(latestTs);
              const metaTag =
                primary.projectName !== undefined && primary.projectName !== ""
                  ? `[${dateLabel} | project: ${primary.projectName}]`
                  : `[${dateLabel}]`;
              const extraPtr = extraTask
                ? ` (+ ${extraTask.sessionId} [seq ${extraTask.startSeq}..${extraTask.endSeq}])`
                : "";
              return `- ${metaTag} ${primary.sessionId} [seq ${primary.startSeq}..${primary.endSeq}]${extraPtr}: ${primary.summary}`;
            }),
          });
        }

        const keptLines: string[] = [mainHeader];
        let usedChars = mainHeader.length;
        let budgetExhausted = false;
        for (const section of sections) {
          const firstItem = section.items[0];
          if (firstItem === undefined || firstItem === "") {
            continue;
          }
          const neededForFirst =
            1 + section.header.length + 1 + firstItem.length;
          if (usedChars + neededForFirst > MAX_PROMPT_NOTE_CHARS) {
            budgetExhausted = true;
            break;
          }
          keptLines.push(section.header);
          usedChars += 1 + section.header.length;
          for (const itemLine of section.items) {
            if (usedChars + 1 + itemLine.length > MAX_PROMPT_NOTE_CHARS) {
              budgetExhausted = true;
              break;
            }
            keptLines.push(itemLine);
            usedChars += 1 + itemLine.length;
          }
          if (budgetExhausted) {
            break;
          }
        }
        directoryNote = keptLines.length > 1 ? keptLines.join("\n") : "";
      }
    }

    let precheckText = "";
    const precheckInput = options?.precheck;
    if (precheckInput && precheckInput.query.trim()) {
      try {
        const currentSessionId =
          precheckInput.currentSessionId !== undefined
            ? precheckInput.currentSessionId
            : options?.excludeSessionId;
        precheckText = this.precheck(scopes, precheckInput.query, {
          ...(currentSessionId !== undefined ? { currentSessionId } : {}),
          ...(precheckInput.excludeMessageId !== undefined
            ? { excludeMessageId: precheckInput.excludeMessageId }
            : {}),
          ...(precheckInput.excludeRecent !== undefined
            ? { excludeRecent: precheckInput.excludeRecent }
            : {}),
          ...(precheckInput.maxClues !== undefined
            ? { maxClues: precheckInput.maxClues }
            : {}),
          ...(precheckInput.maxTokens !== undefined
            ? { maxTokens: precheckInput.maxTokens }
            : {}),
        }).text;
      } catch {
        precheckText = "";
      }
    }

    if (!precheckText) {
      return directoryNote;
    }
    return directoryNote ? `${directoryNote}\n${precheckText}` : precheckText;
  }

  formatInspect(
    scopes: readonly string[],
    page = 1,
  ): { text: string; hasMore: boolean } {
    const pageSize = 10;
    const hot = page === 1 ? this.listHotCache(scopes).slice(0, 20) : [];
    const allIndex = this.listSessionIndex(scopes, page * pageSize + 1);
    const slice = allIndex.slice((page - 1) * pageSize, page * pageSize);
    const hasMore = allIndex.length > page * pageSize;
    if (hot.length === 0 && slice.length === 0) {
      return { text: "", hasMore: false };
    }
    const sections: string[] = [];
    if (hot.length > 0) {
      sections.push(
        [
          "L0 Hot Cache",
          ...hot.map((item) => {
            const ref =
              item.sourceEventIds.length > 0
                ? ` [events ${item.sourceEventIds.join(",")}]`
                : "";
            return `• ${item.key}: ${item.value}${ref}`;
          }),
        ].join("\n"),
      );
    }
    if (slice.length > 0) {
      sections.push(
        [
          "L1 Session Directory (L2 Raw Log Index)",
          ...slice.map(
            (item) =>
              `• ${item.sessionId} [seq ${item.startSeq}..${item.endSeq}, ${item.eventCount} events]: ${item.summary}`,
          ),
        ].join("\n"),
      );
    }
    return { text: sections.join("\n\n"), hasMore };
  }

  /**
   * Verify FTS5 (`unicode61` + `trigram`) insert/update/delete, read-only SQL authorizer,
   * `sourceSQL` multi-statement detection, and deflate blob round-trip via a clean `SAVEPOINT` probe.
   */
  selfTest(): boolean {
    const probe = new DatabaseSync(":memory:");
    try {
      probe.exec(
        "CREATE VIRTUAL TABLE t_u61 USING fts5(content, tokenize='unicode61')",
      );
      probe.exec(
        "CREATE VIRTUAL TABLE t_tri USING fts5(content, tokenize='trigram')",
      );
      probe.exec("SAVEPOINT sp_selftest");
      probe
        .prepare("INSERT INTO t_u61(rowid, content) VALUES (1, ?)")
        .run("cargo test --release");
      probe
        .prepare("INSERT INTO t_tri(rowid, content) VALUES (1, ?)")
        .run("内存泄漏复现命令");
      const h1 = probe
        .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
        .all('"cargo"');
      const h2 = probe
        .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
        .all('"内存泄漏"');
      probe
        .prepare("UPDATE t_u61 SET content = ? WHERE rowid = 1")
        .run("vitest run --silent");
      probe
        .prepare("UPDATE t_tri SET content = ? WHERE rowid = 1")
        .run("死锁排查手册");
      const u1Old = probe
        .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
        .all('"cargo"');
      const u1New = probe
        .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
        .all('"vitest"');
      const u2Old = probe
        .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
        .all('"内存泄漏"');
      const u2New = probe
        .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
        .all('"死锁排查"');
      probe.prepare("DELETE FROM t_u61 WHERE rowid = 1").run();
      probe.prepare("DELETE FROM t_tri WHERE rowid = 1").run();
      const d1 = probe
        .prepare("SELECT content FROM t_u61 WHERE t_u61 MATCH ?")
        .all('"vitest"');
      const d2 = probe
        .prepare("SELECT content FROM t_tri WHERE t_tri MATCH ?")
        .all('"死锁排查"');
      probe.exec("ROLLBACK TO SAVEPOINT sp_selftest");
      probe.exec("RELEASE SAVEPOINT sp_selftest");

      // Verify authorizer blocks direct table writes and sourceSQL detects a trailing statement.
      probe.exec("CREATE TABLE t_guard (id INTEGER PRIMARY KEY)");
      probe.setAuthorizer((action) =>
        action === constants.SQLITE_SELECT
          ? constants.SQLITE_OK
          : constants.SQLITE_DENY,
      );
      let writeBlocked = false;
      try {
        probe.prepare("INSERT INTO t_guard VALUES (1)");
      } catch {
        writeBlocked = true;
      }
      const multiSql = "SELECT 1; SELECT 2";
      const singleStmt = probe.prepare(multiSql);
      const multiDetected =
        typeof singleStmt.sourceSQL === "string" &&
        !isBlankOrCommentTail(multiSql.slice(singleStmt.sourceSQL.length));

      const sample = "yuki-memory-log-selftest-payload";
      const blobOk =
        inflateSync(deflateSync(Buffer.from(sample, "utf8"))).toString(
          "utf8",
        ) === sample;

      return (
        h1.length === 1 &&
        h2.length === 1 &&
        u1Old.length === 0 &&
        u1New.length === 1 &&
        u2Old.length === 0 &&
        u2New.length === 1 &&
        d1.length === 0 &&
        d2.length === 0 &&
        writeBlocked &&
        multiDetected &&
        blobOk
      );
    } finally {
      probe.close();
    }
  }
}
