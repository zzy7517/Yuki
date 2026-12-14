-- A session is one turn's worth of the host's own doing or a chat's side of a conversation. The
-- one that tidies a chat's title is neither: it belongs to no chat a reader can open, and it is
-- over as soon as it answered. `purpose` keeps it out of what looks a chat's session up by its
-- conversation (`sessions.of`, and the reset that clears a chat's context), while its usage is
-- still the chat's, since it reports spending like any other.
ALTER TABLE session ADD COLUMN purpose TEXT NOT NULL DEFAULT 'chat'
  CHECK (purpose IN ('chat', 'task', 'naming'));

-- What a task's run works in was never a chat's side, whatever the default says.
UPDATE session SET purpose = 'task' WHERE task_id IS NOT NULL;
