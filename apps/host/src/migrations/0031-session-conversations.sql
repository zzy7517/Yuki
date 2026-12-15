-- Execution chats own their sessions just like other conversations. Keep ids
-- stable for participant, task_run, session_entry and usage. A task without a
-- chat is adopted when its history is imported, or stays a read-only note.
UPDATE session SET conversation_id = c.id, task_id = NULL, purpose = 'chat'
FROM conversation c
WHERE c.task_id = session.task_id AND session.conversation_id IS NULL;

UPDATE usage SET conversation_id = c.id
FROM conversation c
WHERE c.task_id = usage.task_id AND usage.conversation_id IS NULL;
