-- The Leader chat is the only selector for new clients. Keep the column and
-- the direct-chat trigger from 0039 as a routing index. Explicit assignments
-- made through the compatibility API can still pin a legacy project.
ALTER TABLE project ADD COLUMN follows_home INTEGER NOT NULL DEFAULT 1
  CHECK (follows_home IN (0, 1));
