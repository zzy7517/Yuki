-- A checkout has at most one delivery. Deleting it removes the grant with it.
ALTER TABLE task_workspace ADD COLUMN delivery TEXT
  CHECK (delivery IS NULL OR json_valid(delivery));

-- The task clock looks only at outstanding deliveries, including after restart.
CREATE INDEX task_workspace_delivery ON task_workspace(delivery->>'runId')
  WHERE delivery->>'phase' = 'checking';

-- Revocation is part of the same transaction, including archive and restore.
CREATE TRIGGER pause_workspace_delivery AFTER UPDATE OF status, archived_at, assignee_agent ON task
WHEN NEW.archived_at IS NOT NULL OR NEW.status NOT IN ('in_progress','in_review')
  OR NEW.assignee_agent IS NOT OLD.assignee_agent
BEGIN
  UPDATE task_workspace
     SET delivery = json_set(delivery, '$.phase', 'paused', '$.reason', 'changed')
   WHERE task_id = NEW.id AND delivery->>'phase' = 'checking';
END;

-- A replacement checkout must not inherit the old one's grant.
CREATE TRIGGER clear_workspace_delivery AFTER UPDATE OF path, branch ON task_workspace
WHEN OLD.delivery IS NOT NULL AND (NEW.path IS NOT OLD.path OR NEW.branch IS NOT OLD.branch)
BEGIN
  UPDATE task_workspace SET delivery = NULL
   WHERE task_id = NEW.task_id AND directory_id = NEW.directory_id;
END;
