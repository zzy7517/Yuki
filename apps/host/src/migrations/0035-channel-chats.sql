-- A null agent is a legacy, fixed conversation. Keep those rows untouched.
ALTER TABLE channel ADD COLUMN agent_id TEXT;
ALTER TABLE channel ADD COLUMN account_hash TEXT;
CREATE UNIQUE INDEX channel_account ON channel(platform, account_hash) WHERE agent_id IS NOT NULL;
ALTER TABLE channel ADD COLUMN last_reply_at INTEGER;
ALTER TABLE channel ADD COLUMN reply_error TEXT;

CREATE TABLE channel_chat (
  channel_id TEXT NOT NULL REFERENCES channel(id) ON DELETE CASCADE,
  sender_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (channel_id, sender_id)
);

-- Never replay a rejected message after its sender gains access.
CREATE TABLE channel_rejection (
  channel_id TEXT NOT NULL REFERENCES channel(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY (channel_id, fingerprint)
);
