-- Once the checkout changes branch, its current name no longer proves ownership.
ALTER TABLE task_workspace ADD COLUMN branch_changed INTEGER NOT NULL DEFAULT 0;
