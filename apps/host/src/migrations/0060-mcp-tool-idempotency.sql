CREATE TABLE IF NOT EXISTS mcp_tool_idempotency (
  key TEXT PRIMARY KEY,
  response TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_tool_idempotency_created_at
  ON mcp_tool_idempotency (created_at);
