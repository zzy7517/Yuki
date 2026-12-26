-- The timeline can rewind while the log index is paused. Track destructive changes in
-- the same transaction, independently of timestamps and the reusable SQLite rowid.
ALTER TABLE conversation ADD COLUMN history_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE message ADD COLUMN text_revision INTEGER NOT NULL DEFAULT 0;

-- A different conversation can receive the freed tail rowids. Mark the recipient
-- on reuse instead of assuming all replacements belong to the rewound chat.
CREATE TABLE message_history_watermark (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  deleted_through INTEGER NOT NULL,
  revision INTEGER NOT NULL
);
INSERT INTO message_history_watermark VALUES (1, 0, 0);

CREATE TRIGGER message_history_deleted AFTER DELETE ON message
BEGIN
  UPDATE message_history_watermark
  SET deleted_through = MAX(deleted_through, OLD.rowid), revision = revision + 1;
END;

-- All inserts into the same gap share a revision. After the first backfill
-- the reader already follows new rowids from the shortened tail.
CREATE TRIGGER message_history_reused AFTER INSERT ON message
WHEN NEW.rowid <= (SELECT deleted_through FROM message_history_watermark)
BEGIN
  UPDATE conversation SET history_revision = (SELECT revision FROM message_history_watermark)
  WHERE id = NEW.conversation_id AND history_revision < (SELECT revision FROM message_history_watermark);
END;

-- Finishing a queued reply and changing message metadata are not edits to published text.
CREATE TRIGGER message_history_edited AFTER UPDATE OF text ON message
WHEN OLD.status = 'done' AND OLD.text <> NEW.text
BEGIN
  UPDATE message_history_watermark SET revision = revision + 1;
  UPDATE message SET text_revision = text_revision + 1 WHERE id = NEW.id;
  UPDATE conversation SET history_revision = (SELECT revision FROM message_history_watermark)
  WHERE id = NEW.conversation_id;
END;
