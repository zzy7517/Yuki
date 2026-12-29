-- Written in the same transaction as the system message and queued reply.
CREATE TABLE swarm_delivery (
  swarm_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  woke_at INTEGER NOT NULL,
  nudged_at INTEGER NOT NULL,
  PRIMARY KEY (swarm_id, conversation_id)
);

-- Before 0083 workers had no marker. Only workers receive intro/revive system
-- messages. A wake alone also occurs in an ordinary legacy coordinator chat.
UPDATE conversation AS c
SET swarm_id = json_extract(m.data, '$.swarmId')
FROM message AS m
WHERE c.id = m.conversation_id AND c.swarm_id IS NULL
  AND c.task_id IS NULL AND c.own_context = 1
  AND m.kind = 'system' AND m.author = 'system'
  AND CASE WHEN json_valid(m.data) THEN
    json_extract(m.data, '$.event') = 'swarm_delivery'
    AND json_extract(m.data, '$.deliveryKind') IN ('intro', 'revive')
    AND json_extract(m.data, '$.swarmId') GLOB 'sw_??????????'
  END;
