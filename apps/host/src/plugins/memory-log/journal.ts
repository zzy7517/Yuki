import {
  rowOf,
  sqlNumber,
  sqlText,
  optionalRow,
  requiredRow,
} from "@yuki/host-core/store";
import type { DatabaseSync } from "node:sqlite";
import type {
  SessionMetaInput,
  AppendEventInput,
  SessionIndexRow,
} from "./types";
import { redactEventText } from "./redact";
import { normalizeFilePath } from "./event-data";
import { deflateSync } from "node:zlib";
import { rebuildSessionIndex, refineSessionIndex } from "./session-index";

const readEventId = rowOf({ id: sqlNumber });
const readNextSequence = rowOf({ max_seq: sqlNumber });
const readSessionScope = rowOf({ scope: sqlText });

/** Persist raw events and their exact session index revision in the same database. */
export class MemoryJournal {
  readonly #db: DatabaseSync;
  #savepointSeq = 0;

  constructor(db: DatabaseSync) {
    this.#db = db;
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
}
