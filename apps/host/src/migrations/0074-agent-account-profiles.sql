CREATE TABLE runtime_profile (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  label TEXT NOT NULL,
  shared_host_assets INTEGER NOT NULL DEFAULT 0,
  deleting_at INTEGER,
  cleanup_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);

CREATE INDEX idx_runtime_profile_machine_runtime
  ON runtime_profile (machine_id, runtime)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX idx_runtime_profile_unique_label
  ON runtime_profile (machine_id, runtime, lower(label))
  WHERE deleted_at IS NULL;

ALTER TABLE agent ADD COLUMN profile_id TEXT;
