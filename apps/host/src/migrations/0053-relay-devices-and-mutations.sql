CREATE TABLE IF NOT EXISTS paired_device (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pub_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS mutation_dedup (
  id TEXT PRIMARY KEY,
  op TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mutation_dedup_expires
  ON mutation_dedup(expires_at);
