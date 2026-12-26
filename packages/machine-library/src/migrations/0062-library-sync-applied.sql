-- Ownership tracking for native cross-runtime MCP and Skills syncing (aligned with Magpie's Applied).
-- Yuki only removes entries/links recorded here; user-owned native entries and originals are never deleted.

CREATE TABLE IF NOT EXISTS mcp_applied (
  runtime TEXT NOT NULL,
  server_name TEXT NOT NULL,
  server_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (runtime, server_name)
);

CREATE TABLE IF NOT EXISTS skill_applied (
  source_path TEXT NOT NULL,
  skill_name TEXT NOT NULL,
  runtime TEXT NOT NULL,
  target_path TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('link', 'copy')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (runtime, target_path)
);
