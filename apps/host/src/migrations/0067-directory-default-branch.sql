-- A checkout may be shared by several local projects with different release branches.
ALTER TABLE project_directory ADD COLUMN default_branch TEXT;
