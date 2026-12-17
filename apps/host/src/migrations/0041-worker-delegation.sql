-- Existing parents summarize a plan and must not start executing when the host restarts.
-- A Worker delegating part of its own task keeps its executor and independent status.
ALTER TABLE task ADD COLUMN runs_with_children INTEGER NOT NULL DEFAULT 0
  CHECK (runs_with_children IN (0, 1));
