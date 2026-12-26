-- A task reporting upward should never depend on a host's batch timer surviving.
CREATE TABLE leader_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  leader_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  payload TEXT NOT NULL
);
CREATE INDEX leader_outbox_task ON leader_outbox(task_id);

-- Keep the sliding window across restarts. One delivery may cover many events.
CREATE TABLE leader_delivery (
  message_id TEXT PRIMARY KEY REFERENCES message(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX leader_delivery_by_time ON leader_delivery(conversation_id, at);
