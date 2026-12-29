-- Task Swarm Mode: one-way execution mode on tasks and immutable swarm_id on worker chats.
-- Worker conversations keep swarm_id with no FK to task so retiring or deleting a task never
-- clears the marker and leaks worker conversations back into ordinary chat lists.
ALTER TABLE task
  ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'single'
  CHECK (execution_mode IN ('single', 'swarm'));

ALTER TABLE conversation
  ADD COLUMN swarm_id TEXT;

CREATE INDEX idx_conversation_swarm
  ON conversation(swarm_id)
  WHERE swarm_id IS NOT NULL;
