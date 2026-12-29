import {
  rowOf,
  sqlText,
  sqlNumber,
  sqlNullableText,
  optionalRow,
  requiredRow,
} from "@yuki/host-core/store";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { HotCache } from "./hot-cache";
import type {
  TopicPointerRow,
  SessionIndexRow,
  PromptNoteOptions,
} from "./types";
import { randomUUID } from "node:crypto";
import { parseJsonStringArray, formatIsoDate } from "./values";
import type { MemoryCacheEntry } from "@yuki/client-contracts";
import { type PrecheckOptions, runPrecheck } from "./precheck";
import type { PrecheckResult } from "./precheck-rules";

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
const MAX_PROMPT_CACHE_ITEMS = 12;
const MAX_PROMPT_INDEX_ITEMS = 8;
const MAX_PROMPT_NOTE_CHARS = 4000;

/** Project the scoped directory and hot cache for prompts, inspection and search. */
export class MemoryDirectory {
  readonly #db: DatabaseSync;
  readonly #cache: HotCache;
  readonly #closed: () => boolean;
  constructor(db: DatabaseSync, cache: HotCache, closed: () => boolean) {
    this.#db = db;
    this.#cache = cache;
    this.#closed = closed;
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
      const view: TopicPointerRow = {
        id: row.id,
        scope: row.scope,
        topic: row.topic,
        hint: row.hint,
        sessionId: row.session_id,
        startSeq: row.start_seq,
        endSeq: row.end_seq,
        updatedAt: row.updated_at,
      };
      if (projectName !== undefined && projectName !== "") {
        view.projectName = projectName;
      }
      return view;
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
      const view: SessionIndexRow = {
        sessionId: row.session_id,
        scope: row.scope,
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
      if (projectName !== undefined && projectName !== "") {
        view.projectName = projectName;
      }
      return view;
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
      hotCache: this.#cache.listHotCache(scopes).slice(0, 20),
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
    if (this.#closed()) {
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
      const hot = this.#cache
        .listHotCache(scopes)
        .slice(0, MAX_PROMPT_CACHE_ITEMS);
      const rawIndex = this.listSessionIndex(
        scopes,
        MAX_PROMPT_INDEX_ITEMS * 4,
        options?.excludeSessionId,
      );
      const excludedTaskId =
        options?.excludeSessionId !== undefined &&
        options.excludeSessionId !== null &&
        options.excludeSessionId !== "" &&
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

        directoryNote = fitDirectory(mainHeader, sections);
      }
    }

    let precheckText = "";
    const precheckInput = options?.precheck;
    if (precheckInput && precheckInput.query.trim()) {
      try {
        const currentSessionId =
          precheckInput.currentSessionId !== undefined
            ? precheckInput.currentSessionId
            : options.excludeSessionId;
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
    const hot = page === 1 ? this.#cache.listHotCache(scopes).slice(0, 20) : [];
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
}

/** Keep complete lines and omit a section header if its first item cannot fit. */
function fitDirectory(
  mainHeader: string,
  sections: readonly { header: string; items: readonly string[] }[],
): string {
  const keptLines: string[] = [mainHeader];
  let usedChars = mainHeader.length;
  let budgetExhausted = false;
  for (const section of sections) {
    const firstItem = section.items[0];
    if (firstItem === undefined || firstItem === "") {
      continue;
    }
    const neededForFirst = 1 + section.header.length + 1 + firstItem.length;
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
  return keptLines.length > 1 ? keptLines.join("\n") : "";
}
