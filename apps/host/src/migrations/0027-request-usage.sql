-- Existing rows may contain several calls folded into one assistant message.
ALTER TABLE usage ADD COLUMN usage_source TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE usage ADD COLUMN native_root TEXT;
ALTER TABLE usage ADD COLUMN thread_id TEXT;
ALTER TABLE usage ADD COLUMN parent_thread_id TEXT;
ALTER TABLE usage ADD COLUMN turn_id TEXT;
ALTER TABLE usage ADD COLUMN request_key TEXT;
CREATE UNIQUE INDEX usage_request ON usage(session_id, native_root, thread_id, request_key);
-- Replay can start before the open assistant message but after several charges.
ALTER TABLE session ADD COLUMN usage_seq INTEGER;
CREATE TABLE usage_turn (
  session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  task_run_id TEXT NOT NULL,
  PRIMARY KEY(session_id, thread_id, turn_id)
);
