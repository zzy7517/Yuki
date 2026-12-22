CREATE TABLE IF NOT EXISTS session_manual_child (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  runtime TEXT NOT NULL,
  task TEXT NOT NULL,
  state TEXT NOT NULL,
  report_json TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_session_manual_child_session
  ON session_manual_child (session_id, updated_at);
