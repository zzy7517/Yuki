-- A project has one Leader, a project's chats share what an agent learned in them, and agents
-- ask one another for things. This migration adds what those need; it changes no row of
-- `conversation`, `message`, `session`, `attachment` or `task`, asks nothing of the disk and
-- nothing of the network (no git, no SSH), and leaves every id, path and branch where it is.
--
-- What it makes:
--
-- - `project.leader_agent_id`: who a message that names nobody goes to, in every chat of the
--   project. Taken from the old per-chat stewards only where they say one thing: exactly one
--   agent that is still there and still runs on the project's machine. Where they disagree, or
--   none is left, the project has no Leader until someone chooses one; nothing is guessed, no
--   agent is made, and nothing keeps the host from starting.
-- - `conversation.main`: the project's main chat, the one a click on the project opens. No old
--   chat is made one: the old chats stay the topics they were, and the main chat is made when
--   the project is first written to.
-- - `conversation.own_context`: a chat forked from a reply, whose agent keeps a context of its
--   own. No old chat is one.
-- - The context an agent has in a project (`agent_context`), the sessions that are its
--   instances (`session.project_id`), and how far each instance was shown each chat
--   (`session_seen`).
-- - Requests between agents (`agent_request`) and where each agent got to in the task reports
--   shared with it (`report_cursor`).
--
-- How old sessions become instances. An agent that took part in several chats of one project
-- had a session for each, and no two of them heard the same thing. Each one that is not retired
-- becomes an instance of the agent's context in that project, keeping its own conversation's
-- mark as the mark it has on that chat and none on the others. One of them is the current one:
-- a session whose chat has work under way or waiting comes first, then one whose chat has a
-- question waiting, then the one whose chat was last written to. Nothing is merged, nothing is
-- replayed into another session, and every one of them is kept: a later turn in a chat that
-- starts where another instance did goes back to that instance with its own mark.
--
-- All times are epoch milliseconds.

-- ---------------------------------------------------------------- projects

ALTER TABLE project ADD COLUMN leader_agent_id TEXT REFERENCES agent (id) ON DELETE SET NULL;

ALTER TABLE project ADD COLUMN share_reports INTEGER NOT NULL DEFAULT 0
  CHECK (share_reports IN (0, 1));

-- The agents that ran, and run, on the project's machine: one that names no machine runs on
-- this host's own, which is the machine there is one of.
UPDATE project
   SET leader_agent_id = (
     SELECT chosen.agent
       FROM (
         SELECT DISTINCT c.steward_id AS agent
           FROM conversation c
           JOIN agent a ON a.id = c.steward_id
          WHERE c.project_id = project.id
            AND c.task_id IS NULL
            AND COALESCE(
                  a.machine_id,
                  (SELECT id FROM machine WHERE kind = 'primary')
                ) = project.machine_id
       ) chosen
   )
 WHERE kind = 'project'
   AND (
     SELECT COUNT(DISTINCT c.steward_id)
       FROM conversation c
       JOIN agent a ON a.id = c.steward_id
      WHERE c.project_id = project.id
        AND c.task_id IS NULL
        AND COALESCE(
              a.machine_id,
              (SELECT id FROM machine WHERE kind = 'primary')
            ) = project.machine_id
   ) = 1;

-- ---------------------------------------------------------------- chats

ALTER TABLE conversation ADD COLUMN main INTEGER NOT NULL DEFAULT 0
  CHECK (main IN (0, 1));

ALTER TABLE conversation ADD COLUMN own_context INTEGER NOT NULL DEFAULT 0
  CHECK (own_context IN (0, 1));

-- One main chat a project. (An execution chat is never one; the partial index keeps a chat of
-- no project out, which `project_id` being NOT NULL already does.)
CREATE UNIQUE INDEX conversation_main
  ON conversation (project_id)
  WHERE main = 1 AND task_id IS NULL;

-- ---------------------------------------------------------------- contexts

ALTER TABLE session ADD COLUMN project_id TEXT REFERENCES project (id) ON DELETE CASCADE;

-- Every side of an ordinary chat of a project that is still current is an instance of the
-- agent's context in that project: it belongs to the project and the agent now, to no one chat.
UPDATE session
   SET project_id = (
         SELECT c.project_id FROM conversation c WHERE c.id = session.conversation_id
       ),
       conversation_id = NULL
 WHERE purpose = 'chat'
   AND retired = 0
   AND conversation_id IN (
     SELECT c.id
       FROM conversation c
       JOIN project p ON p.id = c.project_id
      WHERE c.task_id IS NULL
        AND p.kind = 'project'
   );

-- The context of an agent in a project, and the instance that is current in it.
CREATE TABLE agent_context (
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agent (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES session (id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, agent_id)
);

-- How far one instance was shown a chat. A chat's `participant` row says the same of the
-- instance that is current; this keeps it for the others too, for when one of them is current again.
CREATE TABLE session_seen (
  session_id TEXT NOT NULL REFERENCES session (id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  last_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, conversation_id)
);

-- An instance was shown its own chat as far as its member's mark said.
INSERT INTO session_seen (session_id, conversation_id, last_seq)
  SELECT p.session_id, p.conversation_id, p.last_seq
    FROM participant p
    JOIN session s ON s.id = p.session_id
   WHERE s.project_id IS NOT NULL;

-- Which instance is current for each (project, agent) that has one.
INSERT INTO agent_context (project_id, agent_id, session_id)
  SELECT ones.project_id, ones.agent_id, (
    SELECT s.id
      FROM session s
      JOIN session_seen own ON own.session_id = s.id
     WHERE s.project_id = ones.project_id
       AND s.agent_id = ones.agent_id
       AND s.retired = 0
     ORDER BY
       -- Work under way, or accepted and waiting, in the chat it was last in.
       (EXISTS (
          SELECT 1 FROM message m
           WHERE m.conversation_id = own.conversation_id
             AND m.agent_id = s.agent_id
             AND m.status IN ('queued', 'working', 'waiting_for_input', 'stopping')
        ) OR EXISTS (
          SELECT 1 FROM conversation_input q
            JOIN message r ON r.id = q.reply_id
           WHERE q.conversation_id = own.conversation_id
             AND r.status = 'queued'
             AND r.agent_id = s.agent_id
        )) DESC,
       -- A question of the person's still waiting there.
       (EXISTS (
          SELECT 1 FROM message m
           WHERE m.conversation_id = own.conversation_id
             AND m.agent_id = s.agent_id
             AND m.status = 'waiting_for_input'
        )) DESC,
       -- Then the chat written to last.
       (SELECT c.updated_at FROM conversation c WHERE c.id = own.conversation_id) DESC,
       s.created_at,
       s.id
     LIMIT 1
  )
  FROM (
    SELECT DISTINCT s.project_id, s.agent_id
      FROM session s
      JOIN session_seen own ON own.session_id = s.id
     WHERE s.project_id IS NOT NULL
       AND s.retired = 0
  ) ones;

-- Every member's row of an ordinary chat of a project points at the current instance of the
-- agent's context there, with the mark that instance has on that chat (0, if it was never shown
-- it). An agent with no instance has none, and keeps the mark it had: it is how far the agent
-- was shown that chat, and the instance made for its next turn is told that much as background.
UPDATE participant
   SET session_id = (
         SELECT x.session_id
           FROM agent_context x
          WHERE x.project_id = (
                  SELECT c.project_id FROM conversation c WHERE c.id = participant.conversation_id
                )
            AND x.agent_id = participant.agent_id
       ),
       last_seq = CASE
         WHEN EXISTS (
           SELECT 1
             FROM agent_context x
            WHERE x.project_id = (
                    SELECT c.project_id FROM conversation c WHERE c.id = participant.conversation_id
                  )
              AND x.agent_id = participant.agent_id
         ) THEN COALESCE((
           SELECT seen.last_seq
             FROM session_seen seen
            WHERE seen.conversation_id = participant.conversation_id
              AND seen.session_id = (
                    SELECT x.session_id
                      FROM agent_context x
                     WHERE x.project_id = (
                             SELECT c.project_id FROM conversation c WHERE c.id = participant.conversation_id
                           )
                       AND x.agent_id = participant.agent_id
                  )
         ), 0)
         ELSE participant.last_seq
       END
 WHERE conversation_id IN (
   SELECT c.id
     FROM conversation c
     JOIN project p ON p.id = c.project_id
    WHERE c.task_id IS NULL
      AND p.kind = 'project'
 );

-- ---------------------------------------------------------------- requests between agents

-- What one agent asked another, and what came of it. Who asked and who is asked are the host's
-- to write, from the turn each one speaks in; a model's own words are not read for them. No
-- foreign key on `*_reply_id`: the row a request was made in may be gone, and the request stays.
CREATE TABLE agent_request (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('consult', 'delegate')),
  status TEXT NOT NULL CHECK (
    status IN ('queued', 'working', 'answered', 'failed', 'cancelled')
  ),
  text TEXT NOT NULL,
  result TEXT,
  detail TEXT,
  -- How many answers this request stands in a chain of: an answer wakes the one who asked, whose
  -- reply may ask again. A chain is cut at the third.
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0),
  from_agent_id TEXT NOT NULL,
  from_project_id TEXT REFERENCES project (id) ON DELETE CASCADE,
  -- The chat the asking turn spoke in: where the answer is delivered.
  from_conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  -- What counts how often the asking turn has asked: its reply row, or — for a turn that answers
  -- a request, which writes no reply in any chat — the request it answers.
  from_reply_id TEXT,
  to_agent_id TEXT NOT NULL,
  to_project_id TEXT REFERENCES project (id) ON DELETE CASCADE,
  -- The chat the answering turn speaks in when it speaks as one; null while it speaks as none.
  to_conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  -- The task the request named, or the one a delegation made.
  task_id TEXT REFERENCES task (id) ON DELETE SET NULL,
  task_number INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- When how it ended was brought to the one who asked, as a turn of theirs in the chat they
  -- asked from. A host that stopped after the request ended and before that was done brings it
  -- when it starts again. Null until then; set at once where there is nothing to bring (a request
  -- refused because the one asked was busy, and one the asker took back themselves).
  brought_at INTEGER
);

CREATE INDEX agent_request_recent ON agent_request (created_at);
CREATE INDEX agent_request_of_project ON agent_request (to_project_id, created_at);
CREATE INDEX agent_request_open ON agent_request (status) WHERE status IN ('queued', 'working');

-- ---------------------------------------------------------------- shared task reports

-- How far an agent got in the task reports its project shares with it: nothing older than
-- (`seen_at`, `seen_id`) is told to it again. The mark moves only once the runtime took the
-- words it went with.
CREATE TABLE report_cursor (
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agent (id) ON DELETE CASCADE,
  seen_at INTEGER NOT NULL DEFAULT 0,
  seen_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (project_id, agent_id)
);
