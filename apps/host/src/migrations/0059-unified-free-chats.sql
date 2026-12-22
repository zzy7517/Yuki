-- Unify all non-task conversations under explicit `scope` and `workspace_directory_id`,
-- drop the single-chat-per-(project, agent) unique index, include task-workspace free chats
-- in unified archive retention, and keep task-workspace free chats out of `conversation_directory`
-- so `projects.removeDirectory` is never falsely blocked.

ALTER TABLE conversation ADD COLUMN scope TEXT NOT NULL DEFAULT 'project'
  CHECK (scope IN ('task', 'project', 'free'));
ALTER TABLE conversation ADD COLUMN workspace_directory_id TEXT REFERENCES directory(id) ON DELETE SET NULL;

-- Backfill explicit scope for every existing conversation.
UPDATE conversation
   SET scope = CASE
     WHEN task_id IS NOT NULL THEN 'task'
     WHEN workspace_task_id IS NOT NULL
       OR project_id IN (SELECT id FROM project WHERE kind = 'agent_home') THEN 'free'
     ELSE 'project'
   END;

-- Backfill workspace_directory_id for existing task-workspace free chats before removing
-- their rows from conversation_directory.
UPDATE conversation
   SET workspace_directory_id = COALESCE(
         (SELECT cd.directory_id
            FROM conversation_directory cd
           WHERE cd.conversation_id = conversation.id
           ORDER BY cd.position
           LIMIT 1),
         (SELECT tw.directory_id
            FROM task_workspace tw
           WHERE tw.task_id = conversation.workspace_task_id
           ORDER BY tw.position
           LIMIT 1)
       )
 WHERE workspace_task_id IS NOT NULL
   AND workspace_directory_id IS NULL;

-- Task-workspace free chats bind to their task workspace directory via `workspace_directory_id`
-- instead of `conversation_directory`, preventing `projects.usesOf` from mis-blocking removeDirectory.
DELETE FROM conversation_directory
 WHERE conversation_id IN (
   SELECT id FROM conversation WHERE workspace_task_id IS NOT NULL
 );

DROP VIEW IF EXISTS effective_conversation_directory;
CREATE VIEW effective_conversation_directory AS
  SELECT conversation_id, directory_id, position FROM conversation_directory
  UNION ALL
  SELECT c.id, d.directory_id, d.position
    FROM conversation c JOIN project_directory d ON d.project_id = c.project_id
   WHERE c.direct_agent_id IS NOT NULL
  UNION ALL
  SELECT c.id, c.workspace_directory_id, 0
    FROM conversation c
   WHERE c.workspace_task_id IS NOT NULL
     AND c.workspace_directory_id IS NOT NULL;

-- Abolish the single-chat-per-(project, agent) unique constraint so project chats are always
-- independent conversations and archived chats are never revived by creating a new chat.
DROP INDEX IF EXISTS project_agent_chat;

-- Re-attach legacy shared project-context sessions back to their owning project conversation
-- so upgraded chats resume their existing runtime session without losing context.
UPDATE session
   SET conversation_id = (
         SELECT ss.conversation_id
           FROM session_seen ss
           JOIN conversation c ON c.id = ss.conversation_id
          WHERE ss.session_id = session.id
            AND c.scope = 'project'
            AND c.deleted_at IS NULL
          ORDER BY ss.last_seq DESC, c.updated_at DESC, ss.conversation_id
          LIMIT 1
       ),
       project_id = NULL
 WHERE purpose = 'chat'
   AND retired = 0
   AND conversation_id IS NULL
   AND project_id IS NOT NULL
   AND EXISTS (
     SELECT 1
       FROM session_seen ss
       JOIN conversation c ON c.id = ss.conversation_id
      WHERE ss.session_id = session.id
        AND c.scope = 'project'
        AND c.deleted_at IS NULL
   );

DELETE FROM agent_context
 WHERE session_id IN (SELECT id FROM session WHERE project_id IS NULL);

UPDATE participant
   SET session_id = (
         SELECT s.id
           FROM session s
           LEFT JOIN session_seen ss
             ON ss.session_id = s.id AND ss.conversation_id = participant.conversation_id
          WHERE s.conversation_id = participant.conversation_id
            AND s.agent_id = participant.agent_id
            AND s.purpose = 'chat'
            AND s.retired = 0
          ORDER BY COALESCE(ss.last_seq, 0) DESC, s.updated_at DESC, s.id
          LIMIT 1
       ),
       last_seq = COALESCE((
         SELECT COALESCE(ss.last_seq, participant.last_seq)
           FROM session s
           LEFT JOIN session_seen ss
             ON ss.session_id = s.id AND ss.conversation_id = participant.conversation_id
          WHERE s.conversation_id = participant.conversation_id
            AND s.agent_id = participant.agent_id
            AND s.purpose = 'chat'
            AND s.retired = 0
          ORDER BY COALESCE(ss.last_seq, 0) DESC, s.updated_at DESC, s.id
          LIMIT 1
       ), 0)
 WHERE conversation_id IN (
   SELECT id FROM conversation WHERE scope = 'project'
 )
   AND (
     session_id IS NULL
     AND EXISTS (
       SELECT 1
         FROM session s
        WHERE s.conversation_id = participant.conversation_id
          AND s.agent_id = participant.agent_id
          AND s.purpose = 'chat'
          AND s.retired = 0
     )
     OR (
       session_id IS NOT NULL
       AND session_id NOT IN (
         SELECT s.id
           FROM session s
          WHERE s.conversation_id = participant.conversation_id
            AND s.agent_id = participant.agent_id
            AND s.retired = 0
       )
     )
   );

UPDATE conversation
   SET own_context = 1
 WHERE scope = 'project'
   AND direct_agent_id IS NOT NULL
   AND own_context = 0;

-- Archive historical 0-message task-workspace ghost rows from #210 so they do not pollute
-- the active unified free-chat list while preserving all rows that carry messages.
UPDATE conversation
   SET archived = 1,
       archived_at = COALESCE(archived_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
 WHERE workspace_task_id IS NOT NULL
   AND last_seq = 0
   AND archived = 0
   AND deleted_at IS NULL;

-- Backfill archived_at for any archived non-task conversation (including task-workspace chats)
-- that predates unified archive retention.
UPDATE conversation
   SET archived_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
 WHERE archived = 1
   AND archived_at IS NULL
   AND scope != 'task';

DROP INDEX IF EXISTS chat_archive_age;
CREATE INDEX chat_archive_age ON conversation(archived_at)
  WHERE archived = 1 AND deleted_at IS NULL AND scope != 'task';

CREATE INDEX conversation_scope ON conversation(scope, archived, deleted_at);
