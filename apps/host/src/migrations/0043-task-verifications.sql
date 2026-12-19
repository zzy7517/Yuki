-- Trusted project verification checks configured by the user, and host-captured
-- task verification records with before/after workspace snapshots.

ALTER TABLE project ADD COLUMN verification_checks TEXT NOT NULL DEFAULT '[]';
ALTER TABLE project ADD COLUMN verification_checks_version INTEGER NOT NULL DEFAULT 0;

CREATE TABLE task_verification (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES task (id) ON DELETE CASCADE,
  run_id TEXT,
  project_id TEXT,
  directory_id TEXT,
  machine_id TEXT,
  workspace_path TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('project_check', 'worker_self_report')),
  check_id TEXT,
  check_name TEXT NOT NULL,
  check_command TEXT,
  project_checks_version INTEGER,
  check_config_digest TEXT,
  actor TEXT NOT NULL CHECK (actor IN ('user', 'agent', 'system')),
  actor_agent TEXT,
  outcome TEXT NOT NULL CHECK (
    outcome IN (
      'passed',
      'failed',
      'timed_out',
      'missing_program',
      'too_much_output',
      'error',
      'self_reported'
    )
  ),
  exit_code INTEGER,
  changed_during_run INTEGER NOT NULL DEFAULT 0 CHECK (changed_during_run IN (0, 1)),
  before_snapshot TEXT,
  after_snapshot TEXT,
  summary TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL
);

CREATE INDEX task_verification_task ON task_verification (task_id, started_at DESC);
CREATE INDEX task_verification_batch ON task_verification (batch_id);
