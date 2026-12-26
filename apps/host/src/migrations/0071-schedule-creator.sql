-- Track whether each schedule was created manually by a user or autonomously by an agent.
ALTER TABLE schedule ADD COLUMN created_by_kind TEXT NOT NULL DEFAULT 'user';
ALTER TABLE schedule ADD COLUMN created_by_agent_id TEXT;
ALTER TABLE schedule ADD COLUMN created_by_conversation_id TEXT;
