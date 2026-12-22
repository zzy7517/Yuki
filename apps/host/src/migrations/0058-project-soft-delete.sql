-- Soft-delete archived projects instead of hard-deleting them so historical
-- tasks, conversations, sessions, directories, and worktree metadata stay
-- intact without ON DELETE CASCADE destruction.
ALTER TABLE project ADD COLUMN deleted_at INTEGER;

CREATE INDEX project_not_deleted ON project (machine_id) WHERE deleted_at IS NULL;
