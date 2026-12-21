-- An older archive has no reliable start date. Give it a full retention period on upgrade.
ALTER TABLE conversation ADD COLUMN archived_at INTEGER;
ALTER TABLE conversation ADD COLUMN deleted_at INTEGER;
UPDATE conversation SET archived_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
 WHERE archived = 1 AND task_id IS NULL AND workspace_task_id IS NULL;

CREATE INDEX chat_archive_age ON conversation(archived_at)
 WHERE archived = 1 AND deleted_at IS NULL AND task_id IS NULL AND workspace_task_id IS NULL;

-- Keep the original agent and history on a hidden chat. Only visible entries can be reopened.
DROP INDEX project_agent_chat;
CREATE UNIQUE INDEX project_agent_chat ON conversation (project_id, direct_agent_id)
 WHERE direct_agent_id IS NOT NULL AND deleted_at IS NULL;
