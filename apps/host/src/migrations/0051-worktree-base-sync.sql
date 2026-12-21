-- Record each worktree's resolved starting ref, commit, and upstream sync outcome
-- on first creation so task details, diff comparisons, and cleanup stay aligned.
ALTER TABLE task_workspace ADD COLUMN base_ref TEXT;
ALTER TABLE task_workspace ADD COLUMN base_commit TEXT;
ALTER TABLE task_workspace ADD COLUMN base_sync TEXT;
