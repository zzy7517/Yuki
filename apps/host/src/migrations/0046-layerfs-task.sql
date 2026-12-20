-- Only the host's installation action supplies this immutable target.
ALTER TABLE task ADD COLUMN layerfs_machine_id TEXT;
CREATE INDEX layerfs_tasks ON task(layerfs_machine_id) WHERE layerfs_machine_id IS NOT NULL;
