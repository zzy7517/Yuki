-- A direct conversation belongs to a person and an agent. Keep the agent's id
-- even after deletion so a stale link can never route a message to a successor.
ALTER TABLE conversation ADD COLUMN direct_agent_id TEXT;
CREATE UNIQUE INDEX project_agent_chat ON conversation (project_id, direct_agent_id)
  WHERE direct_agent_id IS NOT NULL;

-- Only reuse a former main chat if its entire history fits its current Leader.
-- Old topics, forks and multi-agent timelines retain their ids and their history.
UPDATE conversation AS c
   SET direct_agent_id = p.leader_agent_id
  FROM project AS p
 WHERE c.project_id = p.id AND c.main = 1 AND c.task_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM channel WHERE conversation_id = c.id)
   AND NOT EXISTS (SELECT 1 FROM channel_chat WHERE conversation_id = c.id)
   AND p.kind = 'project' AND p.leader_agent_id IS NOT NULL AND c.own_context = 0
   AND NOT EXISTS (
     SELECT 1 FROM participant t
      WHERE t.conversation_id = c.id AND t.agent_id <> p.leader_agent_id
   )
   AND NOT EXISTS (
     SELECT 1 FROM message m
      WHERE m.conversation_id = c.id AND m.author = 'agent'
        AND m.agent_id IS NOT p.leader_agent_id
   );
UPDATE conversation SET main = 0 WHERE main = 1 AND direct_agent_id IS NULL;

-- Clear the old marker first to satisfy the existing unique main-chat index.
-- A new Leader with no chat yet gets one only when first written to.
CREATE TRIGGER project_direct_leader AFTER UPDATE OF leader_agent_id ON project
WHEN NEW.leader_agent_id IS NOT OLD.leader_agent_id
BEGIN
  UPDATE conversation SET main = 0 WHERE project_id = NEW.id AND main = 1;
  UPDATE conversation SET main = 1
   WHERE project_id = NEW.id AND direct_agent_id = NEW.leader_agent_id;
END;

-- Where no direct chat was recovered, reuse an unambiguous single-agent
-- topic. Never guess between two histories, or repurpose a channel binding.
WITH candidates AS (
  SELECT c.id, c.project_id, t.agent_id,
         count(*) OVER (PARTITION BY c.project_id, t.agent_id) AS choices
    FROM conversation c
    JOIN participant t ON t.conversation_id = c.id
    JOIN project p ON p.id = c.project_id
    JOIN agent a ON a.id = t.agent_id
   WHERE p.kind = 'project' AND c.task_id IS NULL AND c.kind = 'group'
     AND c.direct_agent_id IS NULL AND c.own_context = 0 AND c.archived = 0
     AND a.system_role IS NULL
     AND coalesce(a.machine_id, (SELECT id FROM machine WHERE kind = 'primary')) = p.machine_id
     AND (c.steward_id IS NULL OR c.steward_id = t.agent_id)
     AND NOT EXISTS (SELECT 1 FROM channel WHERE conversation_id = c.id)
     AND NOT EXISTS (SELECT 1 FROM channel_chat WHERE conversation_id = c.id)
     AND NOT EXISTS (SELECT 1 FROM participant other
                      WHERE other.conversation_id = c.id AND other.agent_id <> t.agent_id)
     AND NOT EXISTS (SELECT 1 FROM message m
                      WHERE m.conversation_id = c.id AND m.author = 'agent' AND m.agent_id IS NOT t.agent_id)
     AND NOT EXISTS (SELECT 1 FROM conversation d
                      WHERE d.project_id = c.project_id AND d.direct_agent_id = t.agent_id)
)
UPDATE conversation AS c
   SET direct_agent_id = t.agent_id,
       main = (t.agent_id IS (SELECT leader_agent_id FROM project WHERE id = c.project_id))
  FROM candidates t
 WHERE t.choices = 1 AND t.id = c.id;

-- A direct chat follows the project's live directory list. Only historical
-- topics, free chats and task conversations pin a selection of their own.
DELETE FROM conversation_directory
 WHERE conversation_id IN (SELECT id FROM conversation WHERE direct_agent_id IS NOT NULL);
CREATE VIEW effective_conversation_directory AS
  SELECT conversation_id, directory_id, position FROM conversation_directory
  UNION ALL
  SELECT c.id, d.directory_id, d.position
    FROM conversation c JOIN project_directory d ON d.project_id = c.project_id
   WHERE c.direct_agent_id IS NOT NULL;
