-- A chat is named from what is said in it, unless a person named it. `name_source` says where the
-- name it has came from: the agent the chat is (what it was called until now), the first message
-- (`derived`), a model that tidied that title (`model`), or the user. A name the user typed is
-- never written over, so `user` is what every automatic write asks about.
ALTER TABLE conversation ADD COLUMN name_source TEXT NOT NULL DEFAULT 'agent'
  CHECK (name_source IN ('agent', 'derived', 'model', 'user'));

-- When a model was last asked to tidy the title, whatever it answered; 0 is never asked. One
-- attempt per chat, so a cheap model that answers nothing is not asked again on every message.
ALTER TABLE conversation ADD COLUMN name_generated_at INTEGER NOT NULL DEFAULT 0;
