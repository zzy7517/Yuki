-- A suggestion can be shared by directories. Only a new allocation proves ownership.
ALTER TABLE task ADD COLUMN branch_slug TEXT;
-- A #N base follows the upstream checkout even after a collision or a manual rename.
ALTER TABLE task ADD COLUMN base_task_number INTEGER;
ALTER TABLE task_workspace ADD COLUMN allocated_branch TEXT;
