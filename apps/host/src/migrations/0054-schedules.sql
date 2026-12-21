-- User-configured schedules: recurring independent sessions landing in the Inbox (never on the task board).
CREATE TABLE schedule (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  project_id TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  agent_id TEXT,
  runtime_id TEXT,
  model TEXT,
  thinking_level TEXT,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  isolation TEXT NOT NULL DEFAULT 'local',
  archive_on_finish INTEGER NOT NULL DEFAULT 1,
  max_runs INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  next_run_at INTEGER,
  last_run_at INTEGER,
  paused_at INTEGER,
  last_error TEXT,
  remote_synced_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX schedule_machine_status ON schedule (machine_id, status);

CREATE TABLE schedule_run (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedule(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL DEFAULT 'schedule',
  scheduled_for INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,
  conversation_id TEXT,
  agent_id TEXT,
  runtime_id TEXT,
  cwd TEXT,
  output TEXT,
  error TEXT,
  synced_from_remote INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX schedule_run_by_schedule ON schedule_run (schedule_id, started_at DESC);
