-- rebuild: foreign keys off
--
-- A project is a piece of work, and a directory is a place on a machine: this migration pulls the
-- two apart. Until now one row of `project` was one directory, so a project could not work in
-- several of them, and no two projects could work in the same one (`UNIQUE (machine_id, path)`).
--
-- What it makes:
--
-- - `directory`: a directory on a machine, with an identity of its own, unique by machine and
--   path. It carries what a place has: where it is, and whether git knows it.
-- - `project_directory`: which directories a project works in, in order. Row 0 is the primary
--   one: where its conversations start and where a task made from the project's own page works.
--   A directory may be listed by several projects; a project may list several directories, and
--   may list none for a while.
-- - `conversation_directory`: the directories one conversation works in, in order (the first is
--   where its members' sessions start). `conversation_project` stays, with one row a
--   conversation: the project it belongs to, which is what `conversation.project_id` already
--   says.
-- - `task_workspace` with `directory_id` instead of `project_id`: where a task's runs work, one
--   row a directory. A task still belongs to one project (`task.project_id`), counted once.
--
-- Every row that exists keeps its identity: the directory an old project was becomes a
-- `directory` with the same id, and that project lists it as its primary one. So an old client's
-- `projectId` still names something real, and it names both the project and its directory.
--
-- The ambiguity this migration resolves, and how:
--
-- - A conversation in several projects belongs to the first of them, and works in the primary
--   directory of each, in the order it had. Those directories are also linked to the first
--   project (positions after its own), so the conversation's own selection stays a selection of
--   its project's directories. No project is merged into another, and no conversation's default
--   scope grows: a conversation's own list is untouched, and a new one starts in the primary
--   directory alone.
-- - A task belongs to the project of the conversation it came from (its own, or its parent's one
--   step up, which is where a subtask got its project in the first place); a task with neither
--   keeps the project it had. Its directories are the ones it had, kept in their order, and are
--   linked to that project for the same reason as a conversation's.
-- - A task's `worktree_path` and `worktree_branch` already mirror its first workspace row, and are
--   left as they are: the first row's directory is the same directory, by id.
--
-- What this migration never does: it asks nothing of the disk and nothing of the network (no git,
-- no SSH), it deletes no row of `task`, `conversation`, `message`, `session` or `attachment`, and
-- no path or branch a worktree is on leaves the database. A host that starts on a database this
-- ran on has the same work in the same places.
--
-- All times are epoch milliseconds.

-- ---------------------------------------------------------------- directories

CREATE TABLE directory (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machine (id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  -- Inside a git work tree; NULL until git has been asked.
  git INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- One directory at one path on one machine. The old table could say this; it is what lets two
  -- projects work in one directory.
  UNIQUE (machine_id, path)
);

-- The directory each project was, under the project's own id: an old `projectId` names it still.
INSERT INTO directory (id, machine_id, path, git, created_at, updated_at)
  SELECT id, machine_id, path, git, created_at, updated_at FROM project;

-- ---------------------------------------------------------------- projects and directories

CREATE TABLE project_directory (
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  directory_id TEXT NOT NULL REFERENCES directory (id) ON DELETE CASCADE,
  -- 0 is the primary directory: where its conversations start.
  position INTEGER NOT NULL,
  PRIMARY KEY (project_id, directory_id)
);

CREATE INDEX project_directory_of_directory ON project_directory (directory_id);

-- Every project works in the directory it was, first.
INSERT INTO project_directory (project_id, directory_id, position)
  SELECT id, id, 0 FROM project;

-- A conversation keeps the scope it had: the primary directory of each of its projects, in its
-- own order, and those directories join the project it belongs to so the selection stays one of
-- that project's own.
INSERT OR IGNORE INTO project_directory (project_id, directory_id, position)
  SELECT conversation.project_id, link.project_id, 1000 + link.position
  FROM conversation
  JOIN conversation_project link ON link.conversation_id = conversation.id;

CREATE TABLE conversation_directory (
  conversation_id TEXT NOT NULL REFERENCES conversation (id) ON DELETE CASCADE,
  directory_id TEXT NOT NULL REFERENCES directory (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, directory_id)
);

CREATE INDEX conversation_directory_of_directory ON conversation_directory (directory_id);

INSERT INTO conversation_directory (conversation_id, directory_id, position)
  SELECT conversation_id, project_id, position FROM conversation_project;

-- A conversation belongs to one project: its own column already named it, and the other rows of
-- the link table said where it also worked, which is now `conversation_directory`.
DELETE FROM conversation_project WHERE position > 0;

-- ---------------------------------------------------------------- tasks

-- The project a task belongs to. A task of a conversation belongs to that conversation's project;
-- one under a parent takes the parent's (which is where it got its own in the first place); a task
-- of neither keeps the project it had.
UPDATE task SET project_id = COALESCE(
    (SELECT conversation.project_id FROM conversation WHERE conversation.id = task.conversation_id),
    (
      SELECT COALESCE(
        (SELECT above_conversation.project_id
           FROM conversation above_conversation
          WHERE above_conversation.id = above.conversation_id),
        above.project_id
      )
      FROM task above
      WHERE above.id = task.parent_id
    ),
    project_id
  )
  WHERE project_id IS NOT NULL OR conversation_id IS NOT NULL OR parent_id IS NOT NULL;

-- Where a task worked, one row a directory: the directory each of its projects was, by id.
CREATE TABLE task_workspace_next (
  task_id TEXT NOT NULL REFERENCES task (id) ON DELETE CASCADE,
  directory_id TEXT NOT NULL REFERENCES directory (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  path TEXT,
  branch TEXT,
  PRIMARY KEY (task_id, directory_id)
);

INSERT INTO task_workspace_next (task_id, directory_id, position, path, branch)
  SELECT task_id, project_id, position, path, branch FROM task_workspace;

DROP TABLE task_workspace;

ALTER TABLE task_workspace_next RENAME TO task_workspace;

CREATE INDEX task_workspace_of_directory ON task_workspace (directory_id);

-- Those directories join the project the task belongs to, after its own.
INSERT OR IGNORE INTO project_directory (project_id, directory_id, position)
  SELECT task.project_id, workspace.directory_id, 1000 + workspace.position
  FROM task JOIN task_workspace workspace ON workspace.task_id = task.id
  WHERE task.project_id IS NOT NULL;

-- A task with no project works nowhere, and has no row: what the old table said of one too.
DELETE FROM task_workspace WHERE task_id IN (SELECT id FROM task WHERE project_id IS NULL);

-- ---------------------------------------------------------------- project rows

-- The project is a piece of work now: its own name, description and state. Where it works is
-- `project_directory`; the machine stays here, since every directory of a project is on one
-- machine even while the project has none.
CREATE TABLE project_next (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL REFERENCES machine (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'project' CHECK (kind IN ('project', 'agent_home')),
  owner_agent_id TEXT REFERENCES agent (id) ON DELETE SET NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO project_next (id, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at)
  SELECT id, machine_id, name, kind, owner_agent_id, archived, description, created_at, updated_at FROM project;

DROP TABLE project;

ALTER TABLE project_next RENAME TO project;

CREATE INDEX project_of_machine ON project (machine_id);

-- One order per project, 0 first, with no ties: the linking above wrote positions that only had to
-- be after the primary one.
CREATE TEMP TABLE project_directory_order AS
  SELECT rowid AS rid,
         ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY position, rowid) - 1 AS place
  FROM project_directory;

UPDATE project_directory SET position = (
  SELECT place FROM project_directory_order WHERE project_directory_order.rid = project_directory.rowid
);

DROP TABLE project_directory_order;
