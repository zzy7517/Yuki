-- rebuild: foreign keys off
--
-- Allow `later` in `task.status` so the user can park any task to revisit later
-- without interrupting an active run or turning off its workspace.
-- Preserves every existing column, index, foreign key, and the AUTOINCREMENT sequence high-water mark.

CREATE TEMP TABLE _task_seq_0070 AS
SELECT seq FROM sqlite_sequence WHERE name = 'task';

CREATE TABLE task_next (
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (
    status IN ('backlog', 'todo', 'in_progress', 'in_review', 'later', 'done', 'blocked', 'cancelled')
  ),
  created_by_agent TEXT,
  assignee_agent TEXT,
  conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  origin_conversation_id TEXT REFERENCES conversation (id) ON DELETE SET NULL,
  project_id TEXT REFERENCES project (id) ON DELETE SET NULL,
  workspace_mode TEXT NOT NULL DEFAULT 'local' CHECK (workspace_mode IN ('worktree', 'local')),
  base_branch TEXT,
  worktree_path TEXT,
  worktree_branch TEXT,
  parent_id TEXT REFERENCES task (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  archived_by TEXT,
  description_attachments TEXT NOT NULL DEFAULT '[]',
  runs_with_children INTEGER NOT NULL DEFAULT 0 CHECK (runs_with_children IN (0, 1)),
  model_override TEXT,
  layerfs_machine_id TEXT,
  machine_id TEXT REFERENCES machine (id) ON DELETE SET NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  dispatch TEXT
);

INSERT INTO task_next (
  number, id, title, description, status, created_by_agent, assignee_agent,
  conversation_id, origin_conversation_id, project_id, workspace_mode,
  base_branch, worktree_path, worktree_branch, parent_id, created_at, updated_at,
  archived_at, archived_by, description_attachments, runs_with_children,
  model_override, layerfs_machine_id, machine_id, pinned, dispatch
)
SELECT
  number, id, title, description, status, created_by_agent, assignee_agent,
  conversation_id, origin_conversation_id, project_id, workspace_mode,
  base_branch, worktree_path, worktree_branch, parent_id, created_at, updated_at,
  archived_at, archived_by, description_attachments, runs_with_children,
  model_override, layerfs_machine_id, machine_id, pinned, dispatch
FROM task;

DROP TABLE task;

ALTER TABLE task_next RENAME TO task;

UPDATE sqlite_sequence
   SET seq = MAX(seq, COALESCE((SELECT MAX(seq) FROM _task_seq_0070), 0))
 WHERE name = 'task';

INSERT INTO sqlite_sequence (name, seq)
SELECT 'task', seq FROM _task_seq_0070
 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'task');

DROP TABLE _task_seq_0070;

CREATE INDEX task_updated ON task (updated_at);
CREATE INDEX task_conversation ON task (conversation_id);
CREATE INDEX task_parent ON task (parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX task_archived ON task (archived_at);
CREATE INDEX task_project ON task (project_id);
CREATE INDEX layerfs_tasks ON task(layerfs_machine_id) WHERE layerfs_machine_id IS NOT NULL;
CREATE INDEX task_of_machine ON task (machine_id);
