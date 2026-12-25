ALTER TABLE task_run ADD COLUMN role TEXT NOT NULL DEFAULT 'executor'
  CHECK (role IN ('executor', 'reviewer', 'bug_review'));
UPDATE task_run SET role = 'reviewer' WHERE agent_id IS NOT NULL;

-- Keep conversation.task_id unique to execution chats.
ALTER TABLE conversation ADD COLUMN bug_review_task_id TEXT REFERENCES task(id) ON DELETE CASCADE;
CREATE INDEX conversation_bug_review ON conversation(bug_review_task_id) WHERE bug_review_task_id IS NOT NULL;
CREATE TABLE task_bug_review (
  task_id TEXT PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
  spec_json TEXT NOT NULL,
  resolved_agent_id TEXT NOT NULL,
  conversation_id TEXT UNIQUE REFERENCES conversation(id) ON DELETE SET NULL,
  phase TEXT NOT NULL DEFAULT 'idle' CHECK (phase IN ('idle','reviewing','waiting_fix','passed','escalated','cancelled')),
  round INTEGER NOT NULL DEFAULT 0 CHECK (round BETWEEN 0 AND max_rounds),
  max_rounds INTEGER NOT NULL DEFAULT 2 CHECK (max_rounds BETWEEN 1 AND 2),
  submission TEXT,
  snapshot_json TEXT,
  previous_json TEXT,
  last_verdict TEXT,
  last_summary TEXT,
  last_findings_json TEXT NOT NULL DEFAULT '[]',
  fixed_count INTEGER NOT NULL DEFAULT 0,
  warning TEXT,
  updated_at INTEGER NOT NULL
);
