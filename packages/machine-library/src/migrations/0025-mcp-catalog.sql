-- The host's own MCP catalog. Tokens and header values live in `auth` and `headers`;
-- the settings page is given a view that names neither.

CREATE TABLE mcp_server (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  direct INTEGER NOT NULL CHECK (direct IN (0, 1)),
  transport TEXT NOT NULL CHECK (transport IN ('stdio', 'http', 'sse')),
  command TEXT,
  args TEXT NOT NULL,
  env TEXT NOT NULL,
  url TEXT,
  headers TEXT NOT NULL,
  agents TEXT NOT NULL,
  disabled_tools TEXT NOT NULL,
  auth_required INTEGER NOT NULL CHECK (auth_required IN (0, 1)),
  auth TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
