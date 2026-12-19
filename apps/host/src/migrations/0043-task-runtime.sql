-- NULL follows the executor. Reviewers always use their own runtime.
ALTER TABLE task ADD COLUMN runtime_override TEXT;
