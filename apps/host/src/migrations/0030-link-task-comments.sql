-- Early execution chats copied comments onto the timeline before task_activity
-- had message_id. Match only those copies, never the request, a runtime reply,
-- a report in the source conversation or a message already owned by an event.
-- Equal comments in the same millisecond retain their original order. If the
-- counts or attachment lists disagree, leave the inline history intact.
CREATE TEMP TABLE task_comment_links (
  activity_id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE
);

INSERT INTO task_comment_links (activity_id, message_id)
WITH comments AS (
  SELECT a.id, a.task_id, a.actor, a.actor_agent, a.created_at, a.body,
         COALESCE(json_extract(a.data, '$.attachments'), '[]') AS files,
         row_number() OVER (copies ORDER BY a.rowid) AS position,
         count(*) OVER copies AS copies
  FROM task_activity a
  WHERE a.kind = 'comment' AND a.message_id IS NULL AND a.body IS NOT NULL
    AND CASE WHEN json_valid(a.data) THEN json_type(a.data) = 'object' END
    AND EXISTS (SELECT 1 FROM conversation c WHERE c.task_id = a.task_id)
  WINDOW copies AS (PARTITION BY a.task_id, a.actor, a.actor_agent, a.created_at, a.body)
), messages AS (
  SELECT m.id, c.task_id, m.author, m.agent_id, m.created_at, m.text,
         json_extract(m.data, '$.attachments') AS files,
         row_number() OVER (copies ORDER BY m.seq) AS position,
         count(*) OVER copies AS copies
  FROM conversation c JOIN message m ON m.conversation_id = c.id
  WHERE c.task_id IS NOT NULL AND m.seq > 1 AND m.kind = 'message'
    AND CASE WHEN json_valid(m.data) THEN json_type(m.data, '$.attachments') = 'array' END
    AND NOT EXISTS (SELECT 1 FROM task_activity a WHERE a.message_id = m.id)
  WINDOW copies AS (PARTITION BY c.task_id, m.author, m.agent_id, m.created_at, m.text)
)
SELECT a.id, m.id FROM comments a JOIN messages m
  ON m.task_id = a.task_id AND m.author = a.actor AND m.agent_id IS a.actor_agent
  AND m.created_at = a.created_at AND m.text = a.body
  AND m.position = a.position AND m.copies = a.copies AND m.files = a.files;

-- Preserve the chat's blocks and joined markers as well as old delivery details.
UPDATE message SET data = json_patch(message.data, a.data), revision = revision + 1
FROM task_comment_links l JOIN task_activity a ON a.id = l.activity_id
WHERE message.id = l.message_id;

UPDATE task_activity SET message_id = l.message_id, body = NULL, data = '{}'
FROM task_comment_links l WHERE task_activity.id = l.activity_id;

DROP TABLE task_comment_links;
