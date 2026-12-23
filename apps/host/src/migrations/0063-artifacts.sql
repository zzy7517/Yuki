-- Persistent Artifact storage: first-class deliverables (markdown, html, mermaid, svg, image, file)
-- with immutable version snapshots on disk (`<dataDir>/artifacts/<id>/v<N>/<filename>`) and SQLite
-- metadata index. Deleting a project, task, or conversation preserves artifacts (`ON DELETE SET NULL`).
-- All times are epoch milliseconds.

CREATE TABLE artifact (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (
    kind IN ('markdown', 'html', 'mermaid', 'svg', 'image', 'file')
  ),
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  project_id TEXT REFERENCES project (id) ON DELETE SET NULL,
  task_id TEXT REFERENCES task (id) ON DELETE SET NULL,
  conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  origin_message_id TEXT,
  created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('user', 'agent', 'system')),
  created_by_agent TEXT,
  source_machine_id TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  kv_bytes INTEGER NOT NULL DEFAULT 0 CHECK (kv_bytes >= 0),
  archived_at INTEGER,
  deleted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX artifact_updated ON artifact (updated_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX artifact_task ON artifact (task_id, updated_at DESC) WHERE task_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX artifact_project ON artifact (project_id, updated_at DESC) WHERE project_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX artifact_conversation ON artifact (conversation_id, updated_at DESC) WHERE conversation_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX artifact_kind ON artifact (kind, updated_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE artifact_version (
  artifact_id TEXT NOT NULL REFERENCES artifact (id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  sha256 TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  created_by_kind TEXT NOT NULL CHECK (created_by_kind IN ('user', 'agent', 'system')),
  created_by_agent TEXT,
  conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  message_id TEXT,
  run_id TEXT,
  source_path TEXT,
  source_commit TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, version)
);

CREATE INDEX artifact_version_created ON artifact_version (artifact_id, created_at DESC);
