CREATE TABLE prompt_shortcut (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT,
  prompt TEXT NOT NULL,
  project_id TEXT,
  machine_id TEXT,
  runtime TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
