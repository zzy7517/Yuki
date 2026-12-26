-- Only the receiver can confirm delivery. One user message may address several
-- agents in a legacy topic, each at a different point in the handoff.
CREATE TABLE steer_intent (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  reply_id TEXT NOT NULL REFERENCES message(id) ON DELETE CASCADE,
  -- Each attempt has its own OAR UUID, independent of client-chosen message IDs.
  input_id TEXT UNIQUE,
  seen INTEGER,
  request_id TEXT,
  outcome TEXT CHECK (outcome IN ('accepted', 'rejected')),
  CHECK ((input_id IS NULL) = (seen IS NULL)),
  CHECK ((request_id IS NULL) = (outcome IS NULL)),
  UNIQUE(message_id, agent_id)
);
CREATE INDEX steer_by_reply ON steer_intent(reply_id);

-- Task input has no reserved reply and remains unique per user message.
-- Ordinary chat fallback needs one durable queue slot per recipient's reply.
CREATE TABLE next_input (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES message(id) ON DELETE CASCADE,
  reply_id TEXT UNIQUE REFERENCES message(id) ON DELETE CASCADE,
  reviewer_id TEXT,
  note TEXT,
  fresh INTEGER NOT NULL DEFAULT 0,
  CHECK ((message_id IS NULL) <> (note IS NULL))
);
INSERT INTO next_input SELECT seq,conversation_id,message_id,reply_id,reviewer_id,note,fresh FROM conversation_input;
UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name='conversation_input'),0))
  WHERE name='next_input';
DROP TRIGGER conversation_input_consumed;
DROP TABLE conversation_input;
ALTER TABLE next_input RENAME TO conversation_input;
CREATE UNIQUE INDEX conversation_input_message ON conversation_input(message_id) WHERE reply_id IS NULL;
CREATE INDEX conversation_input_lane ON conversation_input(conversation_id, reviewer_id, seq);
CREATE TRIGGER conversation_input_consumed AFTER UPDATE OF status ON message
WHEN OLD.status = 'queued' AND NEW.status <> 'queued'
BEGIN
  DELETE FROM conversation_input WHERE reply_id = NEW.id;
END;
