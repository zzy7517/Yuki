-- Priority triage: manual pin flag on tasks, decoupled from status / next action.
ALTER TABLE task ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
