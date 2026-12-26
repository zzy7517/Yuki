-- Per-Leader-conversation read cursor for bounded `<project_facts_delta>` turn-start summaries.
-- Each row tracks the latest settled state of one task already surfaced to (or read by) that
-- Leader conversation, so tasks deferred by character or Top-K budgets keep their prior cursor
-- and are caught up on a subsequent turn.
CREATE TABLE leader_task_cursor (
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES task (id) ON DELETE CASCADE,
  seen_status TEXT NOT NULL DEFAULT '',
  seen_archived INTEGER NOT NULL DEFAULT 0 CHECK (seen_archived IN (0, 1)),
  seen_message_seq INTEGER NOT NULL DEFAULT 0,
  seen_activity_at INTEGER NOT NULL DEFAULT 0,
  seen_activity_id TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, task_id)
);

CREATE INDEX leader_task_cursor_conversation ON leader_task_cursor (conversation_id);
