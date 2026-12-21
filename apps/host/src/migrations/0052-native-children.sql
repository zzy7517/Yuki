-- Bounded public snapshots of runtime-native subagents owned by a parent session.
-- Cascades automatically when the parent session (or its conversation/task) is deleted.
CREATE TABLE session_native_child (
  session_id TEXT NOT NULL REFERENCES session (id) ON DELETE CASCADE,
  child_key TEXT NOT NULL,
  parent_key TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  background INTEGER,
  model TEXT,
  runtime TEXT,
  capability TEXT NOT NULL DEFAULT 'live_stream',
  no_terminal_event INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  output TEXT,
  rounds INTEGER NOT NULL DEFAULT 1,
  step_count INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  source_seq INTEGER NOT NULL DEFAULT -1,
  truncated INTEGER NOT NULL DEFAULT 0,
  truncation_reasons TEXT NOT NULL DEFAULT '[]',
  steps_json TEXT NOT NULL DEFAULT '[]',
  address TEXT NOT NULL DEFAULT '',
  call_address TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, child_key)
);

CREATE INDEX session_native_child_session ON session_native_child (session_id, started_at, updated_at);
