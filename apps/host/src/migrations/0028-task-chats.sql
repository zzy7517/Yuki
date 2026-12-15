-- The execution conversation belongs to the task. task.origin_conversation_id
-- still points the other way, to the chat that receives the result.
ALTER TABLE conversation ADD COLUMN task_id TEXT REFERENCES task(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX conversation_task ON conversation(task_id) WHERE task_id IS NOT NULL;
