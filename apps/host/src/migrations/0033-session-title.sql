-- Widen the source constraint without rebuilding the conversation or its references.
ALTER TABLE conversation RENAME COLUMN name_source TO old_name_source;
ALTER TABLE conversation ADD COLUMN name_source TEXT NOT NULL DEFAULT 'agent'
  CHECK (name_source IN ('agent', 'derived', 'session', 'model', 'user'));
UPDATE conversation SET name_source = old_name_source;
ALTER TABLE conversation DROP COLUMN old_name_source;
