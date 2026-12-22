-- rebuild: foreign keys off
--
-- Support two project modes:
-- - `local`: pinned to one machine (`machine_id NOT NULL`), working in `project_directory`.
-- - `git`: cross-machine Git project (`machine_id IS NULL`), storing sanitized repository
--   definitions in `project_repo`, per-machine local checkouts in `project_repo_checkout`, and
--   per-machine defaults in `project_machine_config`.
--
-- Offline migration: asks nothing of disk or network, keeps every existing project as `local`
-- with all ids, directories, tasks, worktrees, conversations, and triggers preserved.

-- ---------------------------------------------------------------- project table rebuild

CREATE TABLE project_next (
  id TEXT PRIMARY KEY,
  project_mode TEXT NOT NULL DEFAULT 'local' CHECK (project_mode IN ('local', 'git')),
  machine_id TEXT REFERENCES machine (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'project' CHECK (kind IN ('project', 'agent_home')),
  owner_agent_id TEXT REFERENCES agent (id) ON DELETE SET NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  leader_agent_id TEXT REFERENCES agent (id) ON DELETE SET NULL,
  share_reports INTEGER NOT NULL DEFAULT 0 CHECK (share_reports IN (0, 1)),
  follows_home INTEGER NOT NULL DEFAULT 1 CHECK (follows_home IN (0, 1)),
  rust_acceleration TEXT NOT NULL DEFAULT 'inherit'
    CHECK (rust_acceleration IN ('inherit', 'enabled', 'disabled')),
  CHECK (
    (project_mode = 'local' AND machine_id IS NOT NULL)
    OR (project_mode = 'git' AND machine_id IS NULL AND kind = 'project')
  )
);

INSERT INTO project_next (
  id, project_mode, machine_id, name, kind, owner_agent_id, archived, description,
  created_at, updated_at, leader_agent_id, share_reports, follows_home, rust_acceleration
)
SELECT
  id, 'local', machine_id, name, kind, owner_agent_id, archived, description,
  created_at, updated_at, leader_agent_id, share_reports, follows_home, rust_acceleration
FROM project;

DROP TABLE project;

ALTER TABLE project_next RENAME TO project;

CREATE INDEX project_of_machine ON project (machine_id);

-- ---------------------------------------------------------------- directory remote metadata cache

ALTER TABLE directory ADD COLUMN git_remote_url TEXT;
ALTER TABLE directory ADD COLUMN git_canonical_key TEXT;
ALTER TABLE directory ADD COLUMN git_default_branch TEXT;

CREATE INDEX directory_by_canonical ON directory (machine_id, git_canonical_key);

-- ---------------------------------------------------------------- git project repositories

CREATE TABLE project_repo (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  remote_url TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  default_branch TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, canonical_key)
);

CREATE INDEX project_repo_of_project ON project_repo (project_id, position);
CREATE INDEX project_repo_by_canonical ON project_repo (canonical_key);

-- ---------------------------------------------------------------- per-machine checkouts

CREATE TABLE project_repo_checkout (
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL REFERENCES project_repo (id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL REFERENCES machine (id) ON DELETE CASCADE,
  directory_id TEXT NOT NULL REFERENCES directory (id) ON DELETE CASCADE,
  remote_name TEXT NOT NULL DEFAULT 'origin',
  preferred_remote_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, repo_id, machine_id)
);

CREATE INDEX project_repo_checkout_by_machine ON project_repo_checkout (machine_id);
CREATE INDEX project_repo_checkout_by_directory ON project_repo_checkout (directory_id);

-- ---------------------------------------------------------------- per-machine project config

CREATE TABLE project_machine_config (
  project_id TEXT NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL REFERENCES machine (id) ON DELETE CASCADE,
  default_agent_id TEXT REFERENCES agent (id) ON DELETE SET NULL,
  rust_acceleration TEXT NOT NULL DEFAULT 'inherit'
    CHECK (rust_acceleration IN ('inherit', 'enabled', 'disabled')),
  last_used_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, machine_id)
);

-- ---------------------------------------------------------------- task execution machine

ALTER TABLE task ADD COLUMN machine_id TEXT REFERENCES machine (id) ON DELETE SET NULL;

UPDATE task
   SET machine_id = (SELECT p.machine_id FROM project p WHERE p.id = task.project_id)
 WHERE project_id IS NOT NULL;

CREATE INDEX task_of_machine ON task (machine_id);
