ALTER TABLE task_bug_review ADD COLUMN review_task_id TEXT REFERENCES task(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX task_bug_review_subtask ON task_bug_review(review_task_id) WHERE review_task_id IS NOT NULL;
