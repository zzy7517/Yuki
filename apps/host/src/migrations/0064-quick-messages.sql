-- User-configured quick messages (canned prompts) shared across desktop, web and mobile clients.
-- Ordered explicitly by `position` (0-based, kept contiguous on delete and reorder).
-- All times are epoch milliseconds.

CREATE TABLE quick_message (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX quick_message_position ON quick_message (position ASC, created_at ASC);
