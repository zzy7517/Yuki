import type { DatabaseSync } from "node:sqlite";
import { rebuildSessionIndex } from "./session-index";
import { readColumn, sqlText } from "@yuki/host-core/store";
import { setMeta } from "./values";

const META_L1_NATURAL_MIGRATION = "migration:l1_natural_msg_v1";

export function initializeMemoryLog(db: DatabaseSync): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project_id TEXT,
        project_name TEXT,
        conversation_id TEXT,
        task_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'chat',
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        event_count INTEGER NOT NULL DEFAULT 0,
        history_revision INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS sessions_scope_updated
        ON sessions (scope, archived, deleted, updated_at DESC);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool_name TEXT,
        file_path TEXT,
        is_error INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL,
        source_table TEXT,
        source_id TEXT,
        source_revision INTEGER NOT NULL DEFAULT 0,
        redacted INTEGER NOT NULL DEFAULT 0,
        has_full_text INTEGER NOT NULL DEFAULT 0,
        UNIQUE (session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS events_session_seq
        ON events (session_id, seq);
      CREATE TABLE IF NOT EXISTS event_blobs (
        event_id INTEGER PRIMARY KEY REFERENCES events (id) ON DELETE CASCADE,
        codec TEXT NOT NULL,
        char_length INTEGER NOT NULL,
        payload BLOB NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts_u61
        USING fts5(content, tool_name, tokenize='unicode61');
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts_tri
        USING fts5(content, tool_name, tokenize='trigram');

      CREATE TABLE IF NOT EXISTS session_index (
        session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        summary TEXT NOT NULL,
        keywords TEXT NOT NULL DEFAULT '[]',
        tools_used TEXT NOT NULL DEFAULT '[]',
        start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL,
        event_count INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'auto',
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_index_scope_updated
        ON session_index (scope, updated_at DESC);

      CREATE TABLE IF NOT EXISTS topic_pointers (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        topic TEXT NOT NULL,
        hint TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS topic_pointers_scope_updated
        ON topic_pointers (scope, updated_at DESC);
      DELETE FROM topic_pointers
      WHERE rowid NOT IN (
        SELECT MAX(rowid)
        FROM topic_pointers
        GROUP BY scope, topic, session_id
      );
      CREATE UNIQUE INDEX IF NOT EXISTS topic_pointers_scope_topic_session
        ON topic_pointers (scope, topic, session_id);

      CREATE TABLE IF NOT EXISTS hot_cache (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        value TEXT NOT NULL,
        source_event_ids TEXT NOT NULL DEFAULT '[]',
        hit_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'superseded', 'invalidated')),
        superseded_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS hot_cache_scope_status
        ON hot_cache (scope, status, hit_count DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS hot_cache_scope_key
        ON hot_cache (scope, cache_key, status);
    `);

  const sessionCols = new Set(
    db
      .prepare("PRAGMA table_info(sessions)")
      .all()
      .map((col) => col.name),
  );
  if (!sessionCols.has("project_name")) {
    db.exec("ALTER TABLE sessions ADD COLUMN project_name TEXT");
  }
  if (!sessionCols.has("history_revision")) {
    db.exec(
      "ALTER TABLE sessions ADD COLUMN history_revision INTEGER NOT NULL DEFAULT 0",
    );
  }

  const eventCols = new Set(
    db
      .prepare("PRAGMA table_info(events)")
      .all()
      .map((col) => col.name),
  );
  if (!eventCols.has("file_path")) {
    db.exec("ALTER TABLE events ADD COLUMN file_path TEXT");
  }
  if (!eventCols.has("is_error")) {
    db.exec(
      "ALTER TABLE events ADD COLUMN is_error INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!eventCols.has("has_full_text")) {
    db.exec(
      "ALTER TABLE events ADD COLUMN has_full_text INTEGER NOT NULL DEFAULT 0",
    );
  }
  if (!eventCols.has("source_revision")) {
    db.exec(
      "ALTER TABLE events ADD COLUMN source_revision INTEGER NOT NULL DEFAULT 0",
    );
  }
  db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS events_source_revision_unique
        ON events (source_table, source_id, source_revision)
        WHERE source_table IS NOT NULL AND source_id IS NOT NULL;
      DROP INDEX IF EXISTS events_source_unique;
      CREATE INDEX IF NOT EXISTS events_file_path
        ON events (file_path)
        WHERE file_path IS NOT NULL;
      CREATE INDEX IF NOT EXISTS events_is_error
        ON events (is_error, ts DESC)
        WHERE is_error = 1;
    `);

  const migratedL1 = db
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(META_L1_NATURAL_MIGRATION);
  if (migratedL1?.value !== "1") {
    const autoRows = db
      .prepare(
        `SELECT s.id
           FROM sessions s
           LEFT JOIN session_index i ON i.session_id = s.id
           WHERE s.archived = 0
             AND s.deleted = 0
             AND s.event_count > 0
             AND (i.source IS NULL OR i.source = 'auto')`,
      )
      .all();
    db.exec("BEGIN");
    try {
      for (const row of autoRows) {
        rebuildSessionIndex(db, readColumn(row.id, sqlText));
      }
      setMeta(db, META_L1_NATURAL_MIGRATION, "1");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
