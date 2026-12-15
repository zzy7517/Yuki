-- An event keeps its position for get_task and the inbox. Only message owns the
-- text and attachments. Pre-existing events are read from their original columns.
ALTER TABLE task_activity ADD COLUMN message_id TEXT REFERENCES message(id) ON DELETE SET NULL;
CREATE INDEX task_activity_message ON task_activity(message_id) WHERE message_id IS NOT NULL;
