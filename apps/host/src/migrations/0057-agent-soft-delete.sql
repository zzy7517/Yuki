-- Soft-delete agents instead of hard-deleting them so historical sessions,
-- session entries, participants, conversations, tasks, and activities stay
-- intact without ON DELETE CASCADE destruction.
ALTER TABLE agent ADD COLUMN deleted_at INTEGER;
