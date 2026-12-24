-- Immutable dispatch-time selection, independent of the current executor.
ALTER TABLE task ADD COLUMN dispatch TEXT;
