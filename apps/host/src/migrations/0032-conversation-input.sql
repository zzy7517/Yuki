-- The message owns its text and attachments. A direct chat reserves its reply
-- at send time. An execution chat reserves one when the scheduler admits a run.
CREATE TABLE conversation_input (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  message_id TEXT UNIQUE REFERENCES message(id) ON DELETE CASCADE,
  reply_id TEXT UNIQUE REFERENCES message(id) ON DELETE CASCADE,
  reviewer_id TEXT,
  note TEXT,
  fresh INTEGER NOT NULL DEFAULT 0,
  CHECK ((message_id IS NULL) <> (note IS NULL))
);
CREATE INDEX conversation_input_lane ON conversation_input(conversation_id, reviewer_id, seq);

-- A queued reply can be started, canceled, or delivered as a steer.
CREATE TRIGGER conversation_input_consumed AFTER UPDATE OF status ON message
WHEN OLD.status = 'queued' AND NEW.status <> 'queued'
BEGIN
  DELETE FROM conversation_input WHERE reply_id = NEW.id;
END;
