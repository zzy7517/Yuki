-- Temporary multi-turn sessions bound to a task's working directory.
-- Kept distinct from `task_id` (the unique execution conversation of a task)
-- so they never appear in the sidebar list, never interfere with the task's
-- state machine or execution chat, and cascade away if the task is deleted.
ALTER TABLE conversation ADD COLUMN workspace_task_id TEXT REFERENCES task(id) ON DELETE CASCADE;
CREATE INDEX conversation_workspace_task
  ON conversation (workspace_task_id, created_at)
  WHERE workspace_task_id IS NOT NULL;
