-- Richer usage accounting: 1h cache writes, authoritative provider cost, direct task/run attribution,
-- persisted session cumulative usage baseline, and host-side custom model price overrides.
ALTER TABLE usage ADD COLUMN cache_write_1h INTEGER;
ALTER TABLE usage ADD COLUMN provider_cost REAL;
ALTER TABLE usage ADD COLUMN task_id TEXT;
ALTER TABLE usage ADD COLUMN task_run_id TEXT;

CREATE INDEX usage_task ON usage (task_id);
CREATE INDEX usage_task_run ON usage (task_run_id);

-- JSON-encoded cumulative usage baseline (`{ root?, total? }`) so a reopened or resumed session
-- does not double-count historical tokens after an idle release or host restart.
ALTER TABLE session ADD COLUMN charged_usage TEXT;

-- Host-persisted custom per-model pricing overrides (USD per 1,000,000 tokens).
-- Empty `provider` applies to any provider serving `model`; non-empty `provider` overrides that pair.
CREATE TABLE usage_custom_price (
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL,
  input REAL NOT NULL,
  output REAL NOT NULL,
  cache_read REAL NOT NULL DEFAULT 0,
  cache_write REAL NOT NULL DEFAULT 0,
  cache_write_1h REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, model)
);
