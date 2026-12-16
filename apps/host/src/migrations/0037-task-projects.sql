-- A free chat is a source, never the code project. On a pre-directory database the
-- first workspace still has the code project's id, even after 0036 took the chat's id.
UPDATE task AS t
SET project_id = code.id
FROM task_workspace AS w
JOIN project AS code ON code.id = w.directory_id AND code.kind = 'project'
WHERE w.task_id = t.id AND w.position = 0
  AND t.project_id IN (SELECT id FROM project WHERE kind = 'agent_home');

-- The private home never owns a code checkout. Remove the extra links made by 0036.
DELETE FROM project_directory
WHERE project_id IN (SELECT id FROM project WHERE kind = 'agent_home')
  AND directory_id IN (SELECT id FROM project WHERE kind = 'project');

-- Execution chats of legacy multi-project tasks could belong to B even though
-- their source and task now belong to A. Their actual working directories stay put.
UPDATE conversation AS c SET project_id = t.project_id
FROM task AS t
WHERE t.id = c.task_id AND t.project_id IS NOT NULL AND c.project_id <> t.project_id;

UPDATE conversation_project AS link SET project_id = c.project_id
FROM conversation AS c
WHERE c.id = link.conversation_id AND c.task_id IS NOT NULL AND link.project_id <> c.project_id;
