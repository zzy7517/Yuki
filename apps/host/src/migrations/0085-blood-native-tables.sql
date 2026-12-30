-- Normalized, indexed tables for structured Blood-native runtime records previously stored as
-- JSON blobs in `setting`. True scalar user/host preferences remain in `setting`.
-- All timestamps are epoch milliseconds. Requires SQLite >= 3.38.0 (JSON1 built-in).

-- ============================================================================
-- 1. Transactional Execution Dispatch Ledger (replaces `execution.dispatch.*`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS execution_dispatch (
  dispatch_key TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('reply', 'task', 'schedule')),
  source_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  runtime_id TEXT NOT NULL,
  profile_id TEXT,
  model TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  config_version INTEGER NOT NULL DEFAULT 0,
  phase TEXT NOT NULL CHECK (phase IN ('pending', 'claimed', 'delivered', 'committed', 'cancelled', 'failed')),
  host_epoch INTEGER NOT NULL DEFAULT 0,
  turn_gen INTEGER NOT NULL DEFAULT 0,
  run_token TEXT NOT NULL DEFAULT '',
  conn_gen INTEGER NOT NULL DEFAULT 0,
  native_id TEXT,
  committed_remote_seq INTEGER,
  committed_entry_seq INTEGER NOT NULL DEFAULT 0,
  ack_json TEXT,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_execution_dispatch_phase_session
  ON execution_dispatch (phase, session_id);
CREATE INDEX IF NOT EXISTS idx_execution_dispatch_session_turn
  ON execution_dispatch (session_id, turn_id);
CREATE INDEX IF NOT EXISTS idx_execution_dispatch_machine_phase
  ON execution_dispatch (machine_id, phase);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'execution.dispatch.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO execution_dispatch (
  dispatch_key, session_id, source_kind, source_id, turn_id,
  machine_id, agent_id, runtime_id, profile_id, model, role, config_version,
  phase, host_epoch, turn_gen, run_token, conn_gen,
  native_id, committed_remote_seq, committed_entry_seq, ack_json,
  delivery_attempts, updated_at
)
SELECT
  COALESCE(NULLIF(json_extract(value, '$.dispatchKey'), ''), substr(key, 20)),
  json_extract(value, '$.runRef.sessionId'),
  json_extract(value, '$.runRef.sourceKind'),
  json_extract(value, '$.runRef.sourceId'),
  json_extract(value, '$.runRef.turnId'),
  json_extract(value, '$.configRef.machineId'),
  json_extract(value, '$.configRef.agentId'),
  json_extract(value, '$.configRef.runtimeId'),
  json_extract(value, '$.configRef.profileId'),
  COALESCE(json_extract(value, '$.configRef.model'), ''),
  COALESCE(json_extract(value, '$.configRef.role'), ''),
  COALESCE(json_extract(value, '$.configRef.configVersion'), 0),
  json_extract(value, '$.phase'),
  COALESCE(json_extract(value, '$.hostEpoch'), 0),
  COALESCE(json_extract(value, '$.turnGen'), 0),
  COALESCE(json_extract(value, '$.runToken'), ''),
  COALESCE(json_extract(value, '$.connGen'), 0),
  json_extract(value, '$.nativeId'),
  json_extract(value, '$.committedRemoteSeq'),
  COALESCE(json_extract(value, '$.committedEntrySeq'), 0),
  json_extract(value, '$.ackJson'),
  COALESCE(json_extract(value, '$.deliveryAttempts'), 0),
  COALESCE(json_extract(value, '$.updatedAt'), updated_at)
FROM valid_rows
WHERE COALESCE(NULLIF(json_extract(value, '$.dispatchKey'), ''), substr(key, 20)) <> ''
  AND json_extract(value, '$.runRef.sessionId') IS NOT NULL
  AND json_extract(value, '$.runRef.sourceKind') IN ('reply', 'task', 'schedule')
  AND json_extract(value, '$.runRef.sourceId') IS NOT NULL
  AND json_extract(value, '$.runRef.turnId') IS NOT NULL
  AND json_extract(value, '$.configRef.machineId') IS NOT NULL
  AND json_extract(value, '$.configRef.agentId') IS NOT NULL
  AND json_extract(value, '$.configRef.runtimeId') IS NOT NULL
  AND json_extract(value, '$.phase') IN ('pending', 'claimed', 'delivered', 'committed', 'cancelled', 'failed');

DELETE FROM setting WHERE key LIKE 'execution.dispatch.%';

-- ============================================================================
-- 2. Task Swarm State, Fence, Members & Board Posts
--    (replaces `swarm.state.*`, `swarm.fence.*`, `swarm.task.*`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS swarm (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL DEFAULT '',
  task_run_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT 'Swarm',
  project_cwd TEXT NOT NULL DEFAULT '',
  task_cwd TEXT NOT NULL DEFAULT '',
  paused INTEGER NOT NULL DEFAULT 0,
  retired INTEGER NOT NULL DEFAULT 0,
  done_seq INTEGER,
  next_seq INTEGER NOT NULL DEFAULT 1,
  stop_epoch INTEGER NOT NULL DEFAULT 0,
  stop_board_tail INTEGER NOT NULL DEFAULT 0,
  is_current_for_task INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  machine_id TEXT NOT NULL DEFAULT '',
  coordinator_skill_injected INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER,
  done_summary TEXT,
  channels_json TEXT NOT NULL DEFAULT '[{"name":"main"}]',
  plan_json TEXT,
  monitor_alerts INTEGER NOT NULL DEFAULT 0,
  monitor_last_alert_at INTEGER,
  monitor_quiet_since INTEGER,
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_swarm_updated
  ON swarm (updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_swarm_task_current
  ON swarm (task_id)
  WHERE task_id <> '' AND retired = 0 AND is_current_for_task = 1;

CREATE TABLE IF NOT EXISTS swarm_member (
  swarm_id TEXT NOT NULL REFERENCES swarm (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('coordinator', 'worker')),
  conversation_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL DEFAULT '',
  session_id TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  workdir TEXT,
  group_name TEXT,
  parent_name TEXT,
  dir_dev INTEGER,
  dir_ino INTEGER,
  lost_dir_reason TEXT,
  subtask_result TEXT,
  killed INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  running INTEGER NOT NULL DEFAULT 0,
  last_read_seq INTEGER NOT NULL DEFAULT 0,
  woke_at INTEGER NOT NULL DEFAULT 0,
  nudged_at INTEGER NOT NULL DEFAULT 0,
  has_intro INTEGER NOT NULL DEFAULT 0,
  intro_through INTEGER NOT NULL DEFAULT 0,
  ordinal INTEGER NOT NULL DEFAULT 0,
  runtime TEXT NOT NULL DEFAULT 'acp',
  model TEXT,
  channels_json TEXT NOT NULL DEFAULT '["main"]',
  brief_seq INTEGER,
  intro_text TEXT,
  branch TEXT,
  joined_at INTEGER NOT NULL DEFAULT 0,
  answered_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (swarm_id, name)
);

CREATE INDEX IF NOT EXISTS idx_swarm_member_conversation
  ON swarm_member (conversation_id)
  WHERE conversation_id <> '';

CREATE TABLE IF NOT EXISTS swarm_post (
  swarm_id TEXT NOT NULL REFERENCES swarm (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  agent TEXT NOT NULL,
  text TEXT NOT NULL,
  to_json TEXT NOT NULL DEFAULT '[]',
  kind TEXT NOT NULL DEFAULT '',
  time_ms INTEGER NOT NULL DEFAULT 0,
  all_flag INTEGER NOT NULL DEFAULT 0,
  channel TEXT,
  PRIMARY KEY (swarm_id, seq)
);

WITH valid_states AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'swarm.state.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO swarm (
  id, task_id, task_run_id, title, project_cwd, task_cwd,
  paused, retired, done_seq, next_seq, stop_epoch, stop_board_tail,
  is_current_for_task, updated_at
)
SELECT
  COALESCE(NULLIF(json_extract(s.value, '$.id'), ''), substr(s.key, 13)),
  COALESCE(json_extract(s.value, '$.taskId'), ''),
  COALESCE(json_extract(s.value, '$.taskRunId'), ''),
  COALESCE(json_extract(s.value, '$.title'), 'Swarm'),
  COALESCE(json_extract(s.value, '$.projectCwd'), ''),
  COALESCE(json_extract(s.value, '$.taskCwd'), ''),
  CASE WHEN json_extract(s.value, '$.paused') THEN 1 ELSE 0 END,
  CASE WHEN json_extract(s.value, '$.retired') THEN 1 ELSE 0 END,
  json_extract(s.value, '$.doneSeq'),
  COALESCE(json_extract(s.value, '$.nextSeq'), 1),
  COALESCE(json_extract(s.value, '$.stopEpoch'), 0),
  COALESCE(json_extract(s.value, '$.stopBoardTail'), 0),
  0,
  s.updated_at
FROM valid_states AS s
WHERE COALESCE(NULLIF(json_extract(s.value, '$.id'), ''), substr(s.key, 13)) <> '';

-- Merge any newer fence records from `swarm.fence.<id>` (also supports fence-only rows).
WITH valid_fences AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'swarm.fence.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO swarm (
  id, task_id, paused, retired, stop_epoch, stop_board_tail, updated_at
)
SELECT
  COALESCE(NULLIF(json_extract(f.value, '$.swarmId'), ''), substr(f.key, 13)),
  COALESCE(json_extract(f.value, '$.taskId'), ''),
  CASE WHEN json_extract(f.value, '$.paused') THEN 1 ELSE 0 END,
  CASE WHEN json_extract(f.value, '$.retired') THEN 1 ELSE 0 END,
  COALESCE(json_extract(f.value, '$.stopEpoch'), 0),
  COALESCE(json_extract(f.value, '$.boardTail'), 0),
  COALESCE(json_extract(f.value, '$.updatedAt'), f.updated_at)
FROM valid_fences AS f
WHERE COALESCE(NULLIF(json_extract(f.value, '$.swarmId'), ''), substr(f.key, 13)) <> '';

UPDATE swarm
SET
  stop_epoch = MAX(
    stop_epoch,
    COALESCE((
      SELECT CASE WHEN json_valid(f.value) AND json_type(f.value) = 'object' THEN json_extract(f.value, '$.stopEpoch') END
      FROM setting f
      WHERE f.key = 'swarm.fence.' || swarm.id
    ), stop_epoch)
  ),
  stop_board_tail = MAX(
    stop_board_tail,
    COALESCE((
      SELECT CASE WHEN json_valid(f.value) AND json_type(f.value) = 'object' THEN json_extract(f.value, '$.boardTail') END
      FROM setting f
      WHERE f.key = 'swarm.fence.' || swarm.id
    ), stop_board_tail)
  ),
  paused = COALESCE((
    SELECT CASE
      WHEN json_valid(f.value) AND json_type(f.value) = 'object' AND json_extract(f.value, '$.paused') IS NOT NULL
        THEN CASE WHEN json_extract(f.value, '$.paused') THEN 1 ELSE 0 END
    END
    FROM setting f
    WHERE f.key = 'swarm.fence.' || swarm.id
  ), paused),
  retired = COALESCE((
    SELECT CASE
      WHEN json_valid(f.value) AND json_type(f.value) = 'object' AND json_extract(f.value, '$.retired') IS NOT NULL
        THEN CASE WHEN json_extract(f.value, '$.retired') THEN 1 ELSE 0 END
    END
    FROM setting f
    WHERE f.key = 'swarm.fence.' || swarm.id
  ), retired)
WHERE EXISTS (
  SELECT 1 FROM setting f
  WHERE f.key = 'swarm.fence.' || swarm.id
    AND CASE WHEN json_valid(f.value) THEN json_type(f.value) END = 'object'
);

UPDATE swarm
SET is_current_for_task = 1
WHERE task_id <> ''
  AND retired = 0
  AND EXISTS (
    SELECT 1 FROM setting t
    WHERE t.key = 'swarm.task.' || swarm.task_id
      AND trim(t.value) = swarm.id
  );

WITH valid_states AS MATERIALIZED (
  SELECT
    COALESCE(NULLIF(json_extract(value, '$.id'), ''), substr(key, 13)) AS swarm_id,
    value
  FROM setting
  WHERE key LIKE 'swarm.state.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO swarm_member (
  swarm_id, name, role, conversation_id, agent_id, session_id, cwd, workdir,
  group_name, parent_name, dir_dev, dir_ino, lost_dir_reason, subtask_result,
  killed, done, running, last_read_seq, woke_at, nudged_at, has_intro, intro_through, ordinal
)
SELECT
  s.swarm_id,
  json_extract(m.value, '$.name'),
  CASE WHEN json_extract(m.value, '$.role') = 'coordinator' THEN 'coordinator' ELSE 'worker' END,
  COALESCE(json_extract(m.value, '$.conversationId'), ''),
  COALESCE(json_extract(m.value, '$.agentId'), ''),
  COALESCE(json_extract(m.value, '$.sessionId'), ''),
  COALESCE(json_extract(m.value, '$.cwd'), ''),
  json_extract(m.value, '$.workdir'),
  json_extract(m.value, '$.group'),
  json_extract(m.value, '$.parent'),
  json_extract(m.value, '$.dirDev'),
  json_extract(m.value, '$.dirIno'),
  json_extract(m.value, '$.lostDirReason'),
  json_extract(m.value, '$.subtaskResult'),
  CASE WHEN json_extract(m.value, '$.killed') THEN 1 ELSE 0 END,
  CASE WHEN json_extract(m.value, '$.done') THEN 1 ELSE 0 END,
  CASE WHEN json_extract(m.value, '$.running') THEN 1 ELSE 0 END,
  COALESCE(json_extract(m.value, '$.lastReadSeq'), 0),
  COALESCE(json_extract(m.value, '$.wokeAt'), 0),
  COALESCE(json_extract(m.value, '$.nudgedAt'), 0),
  CASE WHEN json_extract(m.value, '$.hasIntro') THEN 1 ELSE 0 END,
  COALESCE(json_extract(m.value, '$.introThrough'), 0),
  CAST(m.key AS INTEGER)
FROM valid_states AS s,
  json_each(CASE WHEN json_type(s.value, '$.members') = 'array' THEN json_extract(s.value, '$.members') ELSE '[]' END) AS m
WHERE m.type = 'object'
  AND COALESCE(json_extract(m.value, '$.name'), '') <> ''
  AND EXISTS (SELECT 1 FROM swarm sw WHERE sw.id = s.swarm_id);

WITH valid_states AS MATERIALIZED (
  SELECT
    COALESCE(NULLIF(json_extract(value, '$.id'), ''), substr(key, 13)) AS swarm_id,
    value
  FROM setting
  WHERE key LIKE 'swarm.state.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO swarm_post (swarm_id, seq, agent, text, to_json, kind)
SELECT
  s.swarm_id,
  COALESCE(json_extract(p.value, '$.seq'), 0),
  COALESCE(json_extract(p.value, '$.agent'), ''),
  COALESCE(json_extract(p.value, '$.text'), ''),
  CASE WHEN json_type(p.value, '$.to') = 'array' THEN json_extract(p.value, '$.to') ELSE '[]' END,
  COALESCE(json_extract(p.value, '$.kind'), '')
FROM valid_states AS s,
  json_each(CASE WHEN json_type(s.value, '$.posts') = 'array' THEN json_extract(s.value, '$.posts') ELSE '[]' END) AS p
WHERE p.type = 'object'
  AND EXISTS (SELECT 1 FROM swarm sw WHERE sw.id = s.swarm_id);

DELETE FROM setting
WHERE key LIKE 'swarm.state.%'
   OR key LIKE 'swarm.fence.%'
   OR key LIKE 'swarm.task.%';

-- ============================================================================
-- 3. Unified Device Store Metadata & Pairing Invites
--    (replaces `paired_device.meta.*`, `pairing.invite.*`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS paired_device_meta (
  device_id TEXT PRIMARY KEY REFERENCES paired_device (id) ON DELETE CASCADE,
  scopes_json TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('relay', 'devbox', 'bearer', 'relay+devbox', 'local')),
  token_hash TEXT,
  expires_at INTEGER,
  invite_id TEXT,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_paired_device_meta_token_hash
  ON paired_device_meta (token_hash)
  WHERE token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_paired_device_meta_invite
  ON paired_device_meta (invite_id)
  WHERE invite_id IS NOT NULL;

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'paired_device.meta.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO paired_device_meta (
  device_id, scopes_json, transport, token_hash, expires_at, invite_id, updated_at
)
SELECT
  substr(s.key, 20),
  CASE WHEN json_type(s.value, '$.scopes') = 'array' THEN json_extract(s.value, '$.scopes') ELSE '[]' END,
  CASE
    WHEN json_extract(s.value, '$.transport') IN ('relay', 'devbox', 'bearer', 'relay+devbox', 'local')
      THEN json_extract(s.value, '$.transport')
    ELSE 'relay'
  END,
  json_extract(s.value, '$.tokenHash'),
  json_extract(s.value, '$.expiresAt'),
  json_extract(s.value, '$.inviteId'),
  s.updated_at
FROM valid_rows AS s
WHERE EXISTS (SELECT 1 FROM paired_device pd WHERE pd.id = substr(s.key, 20));

DELETE FROM setting WHERE key LIKE 'paired_device.meta.%';

CREATE TABLE IF NOT EXISTS pairing_invite (
  invite_id TEXT PRIMARY KEY,
  invite_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  scopes_json TEXT NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses_left INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  redeemed_at INTEGER,
  redeemed_device_id TEXT REFERENCES paired_device (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pairing_invite_created
  ON pairing_invite (created_at DESC, invite_id ASC);
CREATE INDEX IF NOT EXISTS idx_pairing_invite_expires
  ON pairing_invite (expires_at);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'pairing.invite.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO pairing_invite (
  invite_id, invite_hash, label, scopes_json, max_uses, uses_left,
  expires_at, revoked_at, redeemed_at, redeemed_device_id, created_at, updated_at
)
SELECT
  COALESCE(NULLIF(json_extract(s.value, '$.inviteId'), ''), substr(s.key, 16)),
  json_extract(s.value, '$.inviteHash'),
  COALESCE(json_extract(s.value, '$.label'), ''),
  CASE WHEN json_type(s.value, '$.scopes') = 'array' THEN json_extract(s.value, '$.scopes') ELSE '[]' END,
  COALESCE(json_extract(s.value, '$.maxUses'), 1),
  COALESCE(json_extract(s.value, '$.usesLeft'), 0),
  COALESCE(json_extract(s.value, '$.expiresAt'), 0),
  json_extract(s.value, '$.revokedAt'),
  json_extract(s.value, '$.redeemedAt'),
  CASE
    WHEN json_extract(s.value, '$.redeemedDeviceId') IS NOT NULL
     AND EXISTS (SELECT 1 FROM paired_device pd WHERE pd.id = json_extract(s.value, '$.redeemedDeviceId'))
      THEN json_extract(s.value, '$.redeemedDeviceId')
    ELSE NULL
  END,
  COALESCE(json_extract(s.value, '$.createdAt'), s.updated_at),
  s.updated_at
FROM valid_rows AS s
WHERE COALESCE(NULLIF(json_extract(s.value, '$.inviteId'), ''), substr(s.key, 16)) <> ''
  AND COALESCE(json_extract(s.value, '$.inviteHash'), '') <> '';

DELETE FROM setting WHERE key LIKE 'pairing.invite.%';

-- ============================================================================
-- 4. Relay Control Plane & Devbox Tables
--    (replaces `relay.live_state`, `relay.pending_invite.*`,
--     `relay.pending_revoke.*`, `devbox.autosetup.*`, `devbox.ticket.*`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS relay_live_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  connected INTEGER NOT NULL DEFAULT 0,
  url TEXT NOT NULL DEFAULT '',
  relay_epoch INTEGER NOT NULL DEFAULT 1,
  relay_host_id TEXT NOT NULL DEFAULT '',
  connected_device_ids_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

WITH valid_rows AS MATERIALIZED (
  SELECT value, updated_at
  FROM setting
  WHERE key = 'relay.live_state'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO relay_live_state (
  id, connected, url, relay_epoch, relay_host_id, connected_device_ids_json, updated_at
)
SELECT
  1,
  CASE WHEN json_extract(value, '$.connected') THEN 1 ELSE 0 END,
  COALESCE(json_extract(value, '$.url'), ''),
  CASE
    WHEN typeof(json_extract(value, '$.relayEpoch')) = 'integer'
     AND json_extract(value, '$.relayEpoch') > 0
      THEN json_extract(value, '$.relayEpoch')
    ELSE 1
  END,
  COALESCE(json_extract(value, '$.relayHostId'), ''),
  CASE WHEN json_type(value, '$.connectedDeviceIds') = 'array' THEN json_extract(value, '$.connectedDeviceIds') ELSE '[]' END,
  COALESCE(json_extract(value, '$.updatedAt'), updated_at)
FROM valid_rows;

DELETE FROM setting WHERE key = 'relay.live_state';

CREATE TABLE IF NOT EXISTS relay_pending_invite (
  req_id TEXT PRIMARY KEY,
  invite_hash TEXT NOT NULL,
  pair_nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  registered INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_relay_pending_invite_expires
  ON relay_pending_invite (expires_at);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'relay.pending_invite.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO relay_pending_invite (
  req_id, invite_hash, pair_nonce, expires_at, max_uses, scopes_json, registered, updated_at
)
SELECT
  COALESCE(NULLIF(json_extract(value, '$.reqId'), ''), substr(key, 22)),
  json_extract(value, '$.inviteHash'),
  json_extract(value, '$.pairNonce'),
  COALESCE(json_extract(value, '$.expiresAt'), 0),
  COALESCE(json_extract(value, '$.maxUses'), 1),
  CASE WHEN json_type(value, '$.scopes') = 'array' THEN json_extract(value, '$.scopes') ELSE '[]' END,
  CASE WHEN json_extract(value, '$.registered') THEN 1 ELSE 0 END,
  updated_at
FROM valid_rows
WHERE COALESCE(NULLIF(json_extract(value, '$.reqId'), ''), substr(key, 22)) <> ''
  AND COALESCE(json_extract(value, '$.inviteHash'), '') <> ''
  AND COALESCE(json_extract(value, '$.pairNonce'), '') <> '';

DELETE FROM setting WHERE key LIKE 'relay.pending_invite.%';

CREATE TABLE IF NOT EXISTS relay_pending_revoke (
  device_id TEXT PRIMARY KEY,
  req_id TEXT NOT NULL,
  revoked_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'relay.pending_revoke.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO relay_pending_revoke (device_id, req_id, revoked_at, updated_at)
SELECT
  COALESCE(NULLIF(json_extract(value, '$.deviceId'), ''), substr(key, 22)),
  json_extract(value, '$.reqId'),
  COALESCE(json_extract(value, '$.revokedAt'), updated_at),
  updated_at
FROM valid_rows
WHERE COALESCE(NULLIF(json_extract(value, '$.deviceId'), ''), substr(key, 22)) <> ''
  AND COALESCE(json_extract(value, '$.reqId'), '') <> '';

DELETE FROM setting WHERE key LIKE 'relay.pending_revoke.%';

CREATE TABLE IF NOT EXISTS devbox_autosetup (
  host_id TEXT PRIMARY KEY REFERENCES ssh_host (id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL,
  ssh_host_updated_at INTEGER NOT NULL,
  relay_url TEXT NOT NULL,
  relay_epoch INTEGER NOT NULL,
  devbox_data_dir TEXT NOT NULL,
  socket_path TEXT NOT NULL,
  launch_args_json TEXT NOT NULL,
  mac_owner_host_id TEXT NOT NULL,
  preserve_mac_ssh_runs INTEGER NOT NULL DEFAULT 1,
  preserved_mac_run_ids_json TEXT NOT NULL DEFAULT '[]',
  planned_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'devbox.autosetup.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO devbox_autosetup (
  host_id, machine_id, ssh_host_updated_at, relay_url, relay_epoch,
  devbox_data_dir, socket_path, launch_args_json, mac_owner_host_id,
  preserve_mac_ssh_runs, preserved_mac_run_ids_json, planned_at, updated_at
)
SELECT
  COALESCE(NULLIF(json_extract(s.value, '$.hostId'), ''), substr(s.key, 18)),
  COALESCE(json_extract(s.value, '$.machineId'), ''),
  COALESCE(json_extract(s.value, '$.sshHostUpdatedAt'), 0),
  COALESCE(json_extract(s.value, '$.relayUrl'), ''),
  COALESCE(json_extract(s.value, '$.relayEpoch'), 1),
  COALESCE(json_extract(s.value, '$.devboxDataDir'), ''),
  COALESCE(json_extract(s.value, '$.socketPath'), ''),
  CASE WHEN json_type(s.value, '$.launchArgs') = 'array' THEN json_extract(s.value, '$.launchArgs') ELSE '[]' END,
  COALESCE(json_extract(s.value, '$.macOwnerHostId'), ''),
  CASE WHEN json_extract(s.value, '$.preserveMacSshRuns') = 0 THEN 0 ELSE 1 END,
  CASE WHEN json_type(s.value, '$.preservedMacRunIds') = 'array' THEN json_extract(s.value, '$.preservedMacRunIds') ELSE '[]' END,
  COALESCE(json_extract(s.value, '$.plannedAt'), s.updated_at),
  s.updated_at
FROM valid_rows AS s
WHERE EXISTS (
  SELECT 1 FROM ssh_host sh
  WHERE sh.id = COALESCE(NULLIF(json_extract(s.value, '$.hostId'), ''), substr(s.key, 18))
);

DELETE FROM setting WHERE key LIKE 'devbox.autosetup.%';

CREATE TABLE IF NOT EXISTS devbox_ticket (
  token_hash TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  paired_host_id TEXT NOT NULL,
  fallback INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devbox_ticket_host
  ON devbox_ticket (host_id, created_at DESC);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'devbox.ticket.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO devbox_ticket (token_hash, host_id, paired_host_id, fallback, created_at, updated_at)
SELECT
  substr(key, 15),
  COALESCE(json_extract(value, '$.hostId'), ''),
  COALESCE(json_extract(value, '$.pairedHostId'), ''),
  CASE WHEN json_extract(value, '$.fallback') THEN 1 ELSE 0 END,
  COALESCE(json_extract(value, '$.createdAt'), updated_at),
  updated_at
FROM valid_rows
WHERE substr(key, 15) <> '';

DELETE FROM setting WHERE key LIKE 'devbox.ticket.%';

-- ============================================================================
-- 5. SSH Host Runtime State & Credential Prompts
--    (replaces `ssh.gen.*`, `ssh.log.*`, `ssh.remote.*`, `ssh.deploy.*`,
--     `ssh.pending_dispatch.*`, `ssh.dispatch_state.*`, `ssh.prompt`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ssh_host_runtime (
  host_id TEXT PRIMARY KEY REFERENCES ssh_host (id) ON DELETE CASCADE,
  conn_gen INTEGER NOT NULL DEFAULT 0,
  log_text TEXT NOT NULL DEFAULT '',
  remote_meta_json TEXT,
  deploy_meta_json TEXT,
  pending_dispatch_json TEXT,
  dispatch_state_json TEXT,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO ssh_host_runtime (
  host_id, conn_gen, log_text, remote_meta_json, deploy_meta_json,
  pending_dispatch_json, dispatch_state_json, updated_at
)
WITH host_ids(host_id) AS (
  SELECT substr(key, 9) FROM setting WHERE key LIKE 'ssh.gen.%'
  UNION
  SELECT substr(key, 9) FROM setting WHERE key LIKE 'ssh.log.%'
  UNION
  SELECT substr(key, 12) FROM setting WHERE key LIKE 'ssh.remote.%'
  UNION
  SELECT substr(key, 12) FROM setting WHERE key LIKE 'ssh.deploy.%'
  UNION
  SELECT substr(key, 22) FROM setting WHERE key LIKE 'ssh.pending_dispatch.%'
  UNION
  SELECT substr(key, 20) FROM setting WHERE key LIKE 'ssh.dispatch_state.%'
)
SELECT
  h.host_id,
  MAX(0, COALESCE((SELECT CAST(trim(value) AS INTEGER) FROM setting WHERE key = 'ssh.gen.' || h.host_id), 0)),
  COALESCE((SELECT value FROM setting WHERE key = 'ssh.log.' || h.host_id), ''),
  (SELECT value FROM setting WHERE key = 'ssh.remote.' || h.host_id),
  (SELECT value FROM setting WHERE key = 'ssh.deploy.' || h.host_id),
  (SELECT value FROM setting WHERE key = 'ssh.pending_dispatch.' || h.host_id),
  (SELECT value FROM setting WHERE key = 'ssh.dispatch_state.' || h.host_id),
  COALESCE((
    SELECT MAX(updated_at) FROM setting
    WHERE key IN (
      'ssh.gen.' || h.host_id,
      'ssh.log.' || h.host_id,
      'ssh.remote.' || h.host_id,
      'ssh.deploy.' || h.host_id,
      'ssh.pending_dispatch.' || h.host_id,
      'ssh.dispatch_state.' || h.host_id
    )
  ), 0)
FROM host_ids h
WHERE EXISTS (SELECT 1 FROM ssh_host sh WHERE sh.id = h.host_id);

DELETE FROM setting
WHERE key LIKE 'ssh.gen.%'
   OR key LIKE 'ssh.log.%'
   OR key LIKE 'ssh.remote.%'
   OR key LIKE 'ssh.deploy.%'
   OR key LIKE 'ssh.pending_dispatch.%'
   OR key LIKE 'ssh.dispatch_state.%';

CREATE TABLE IF NOT EXISTS ssh_credential_prompt (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES ssh_host (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ssh_credential_prompt_host
  ON ssh_credential_prompt (host_id);
CREATE INDEX IF NOT EXISTS idx_ssh_credential_prompt_expires
  ON ssh_credential_prompt (expires_at);

WITH valid_rows AS MATERIALIZED (
  SELECT value, updated_at
  FROM setting
  WHERE key = 'ssh.prompt'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO ssh_credential_prompt (id, host_id, kind, detail, expires_at, updated_at)
SELECT
  json_extract(s.value, '$.id'),
  json_extract(s.value, '$.hostId'),
  json_extract(s.value, '$.kind'),
  COALESCE(json_extract(s.value, '$.detail'), ''),
  COALESCE(json_extract(s.value, '$.expiresAt'), 0),
  s.updated_at
FROM valid_rows AS s
WHERE COALESCE(json_extract(s.value, '$.id'), '') <> ''
  AND COALESCE(json_extract(s.value, '$.kind'), '') <> ''
  AND EXISTS (SELECT 1 FROM ssh_host sh WHERE sh.id = json_extract(s.value, '$.hostId'));

DELETE FROM setting WHERE key = 'ssh.prompt';

-- ============================================================================
-- 6. Managed CLI Config, Single-Flight Jobs & Runtime Profile Probes
--    (replaces `managedCli.config.*`, `managedCli.job.*`, `managedCli.jobId.*`,
--     `managedCli.activeJob.*`, `runtimeProfile.selected.*`, `runtimeProfile.probe.*`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS managed_cli_config (
  machine_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  explicit_cli_path TEXT,
  reuse_local_cli INTEGER NOT NULL DEFAULT 0,
  auto_install INTEGER NOT NULL DEFAULT 1,
  pinned_version TEXT,
  custom_acp_command TEXT,
  custom_acp_args_json TEXT NOT NULL DEFAULT '[]',
  registry_base_url TEXT,
  source_override_json TEXT,
  selected_profile_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (machine_id, runtime)
);

-- Split `managedCli.config.<machine_id>.<runtime>` at the first dot after prefix.
-- (Machine IDs never contain `.` in production; Blood startup hook handles any custom dot-bearing ID.)
WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'managedCli.config.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
    AND instr(substr(key, 19), '.') > 1
)
INSERT OR IGNORE INTO managed_cli_config (
  machine_id, runtime, explicit_cli_path, reuse_local_cli, auto_install,
  pinned_version, custom_acp_command, custom_acp_args_json,
  registry_base_url, source_override_json, selected_profile_id, updated_at
)
SELECT
  substr(substr(key, 19), 1, instr(substr(key, 19), '.') - 1),
  substr(substr(key, 19), instr(substr(key, 19), '.') + 1),
  json_extract(value, '$.explicitCliPath'),
  CASE WHEN json_extract(value, '$.reuseLocalCli') THEN 1 ELSE 0 END,
  CASE WHEN json_extract(value, '$.autoInstall') = 0 THEN 0 ELSE 1 END,
  json_extract(value, '$.pinnedVersion'),
  json_extract(value, '$.customAcpCommand'),
  CASE WHEN json_type(value, '$.customAcpArgs') = 'array' THEN json_extract(value, '$.customAcpArgs') ELSE '[]' END,
  json_extract(value, '$.registryBaseUrl'),
  CASE WHEN json_type(value, '$.sourceOverride') = 'object' THEN json_extract(value, '$.sourceOverride') ELSE NULL END,
  NULL,
  updated_at
FROM valid_rows
WHERE substr(substr(key, 19), instr(substr(key, 19), '.') + 1) <> '';

INSERT INTO managed_cli_config (machine_id, runtime, selected_profile_id, updated_at)
SELECT
  substr(substr(key, 25), 1, instr(substr(key, 25), '.') - 1),
  substr(substr(key, 25), instr(substr(key, 25), '.') + 1),
  NULLIF(trim(value), ''),
  updated_at
FROM setting
WHERE key LIKE 'runtimeProfile.selected.%'
  AND instr(substr(key, 25), '.') > 1
  AND substr(substr(key, 25), instr(substr(key, 25), '.') + 1) <> ''
ON CONFLICT (machine_id, runtime) DO UPDATE SET
  selected_profile_id = excluded.selected_profile_id,
  updated_at = MAX(managed_cli_config.updated_at, excluded.updated_at);

DELETE FROM setting
WHERE key LIKE 'managedCli.config.%'
   OR key LIKE 'runtimeProfile.selected.%';

CREATE TABLE IF NOT EXISTS managed_cli_job (
  flight_key TEXT PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE,
  machine_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  platform TEXT NOT NULL,
  arch TEXT NOT NULL,
  version TEXT NOT NULL,
  binary_name TEXT NOT NULL,
  url TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  state TEXT NOT NULL,
  phase TEXT NOT NULL,
  owner_pid INTEGER NOT NULL DEFAULT 0,
  raw_fd INTEGER NOT NULL DEFAULT -1,
  stage_dir TEXT NOT NULL DEFAULT '',
  stage_part TEXT NOT NULL DEFAULT '',
  headers_done INTEGER NOT NULL DEFAULT 0,
  status_code INTEGER NOT NULL DEFAULT 0,
  chunked INTEGER NOT NULL DEFAULT 0,
  chunk_remaining INTEGER NOT NULL DEFAULT 0,
  chunk_done INTEGER NOT NULL DEFAULT 0,
  pending_hex TEXT NOT NULL DEFAULT '',
  content_length INTEGER,
  bytes_received INTEGER NOT NULL DEFAULT 0,
  waiters_json TEXT NOT NULL DEFAULT '[]',
  error_code TEXT,
  error_message TEXT,
  binary_path TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_managed_cli_job_machine_runtime
  ON managed_cli_job (machine_id, runtime, updated_at DESC);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'managedCli.job.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO managed_cli_job (
  flight_key, job_id, machine_id, runtime, platform, arch, version, binary_name,
  url, expected_sha256, state, phase, owner_pid, raw_fd, stage_dir, stage_part,
  headers_done, status_code, chunked, chunk_remaining, chunk_done, pending_hex,
  content_length, bytes_received, waiters_json, error_code, error_message,
  binary_path, started_at, updated_at
)
SELECT
  COALESCE(NULLIF(json_extract(value, '$.flightKey'), ''), substr(key, 16)),
  json_extract(value, '$.jobId'),
  COALESCE(json_extract(value, '$.machineId'), 'primary'),
  COALESCE(json_extract(value, '$.runtime'), ''),
  COALESCE(json_extract(value, '$.platform'), ''),
  COALESCE(json_extract(value, '$.arch'), ''),
  COALESCE(json_extract(value, '$.version'), ''),
  COALESCE(json_extract(value, '$.binaryName'), ''),
  COALESCE(json_extract(value, '$.url'), ''),
  COALESCE(json_extract(value, '$.expectedSha256'), ''),
  COALESCE(json_extract(value, '$.state'), 'failed'),
  COALESCE(json_extract(value, '$.phase'), 'failed'),
  COALESCE(json_extract(value, '$.ownerPid'), 0),
  COALESCE(json_extract(value, '$.rawFd'), -1),
  COALESCE(json_extract(value, '$.stageDir'), ''),
  COALESCE(json_extract(value, '$.stagePart'), ''),
  CASE WHEN json_extract(value, '$.headersDone') THEN 1 ELSE 0 END,
  COALESCE(json_extract(value, '$.statusCode'), 0),
  CASE WHEN json_extract(value, '$.chunked') THEN 1 ELSE 0 END,
  COALESCE(json_extract(value, '$.chunkRemaining'), 0),
  CASE WHEN json_extract(value, '$.chunkDone') THEN 1 ELSE 0 END,
  COALESCE(json_extract(value, '$.pendingHex'), ''),
  json_extract(value, '$.contentLength'),
  COALESCE(json_extract(value, '$.bytesReceived'), 0),
  CASE WHEN json_type(value, '$.waiters') = 'array' THEN json_extract(value, '$.waiters') ELSE '[]' END,
  json_extract(value, '$.errorCode'),
  json_extract(value, '$.errorMessage'),
  json_extract(value, '$.binaryPath'),
  COALESCE(json_extract(value, '$.startedAt'), updated_at),
  COALESCE(json_extract(value, '$.updatedAt'), updated_at)
FROM valid_rows
WHERE COALESCE(NULLIF(json_extract(value, '$.flightKey'), ''), substr(key, 16)) <> ''
  AND COALESCE(json_extract(value, '$.jobId'), '') <> '';

DELETE FROM setting
WHERE key LIKE 'managedCli.job.%'
   OR key LIKE 'managedCli.jobId.%'
   OR key LIKE 'managedCli.activeJob.%';

CREATE TABLE IF NOT EXISTS runtime_profile_probe (
  machine_id TEXT NOT NULL,
  runtime TEXT NOT NULL,
  profile_key TEXT NOT NULL,
  state TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  account_hint TEXT,
  detail TEXT,
  error_code TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (machine_id, runtime, profile_key)
);

WITH parts AS MATERIALIZED (
  SELECT
    substr(key, 22) AS rest,
    value,
    updated_at
  FROM setting
  WHERE key LIKE 'runtimeProfile.probe.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
),
split1 AS (
  SELECT
    substr(rest, 1, instr(rest, '.') - 1) AS machine_id,
    substr(rest, instr(rest, '.') + 1) AS tail1,
    value,
    updated_at
  FROM parts
  WHERE instr(rest, '.') > 1
)
INSERT OR IGNORE INTO runtime_profile_probe (
  machine_id, runtime, profile_key, state, checked_at,
  account_hint, detail, error_code, updated_at
)
SELECT
  machine_id,
  substr(tail1, 1, instr(tail1, '.') - 1),
  substr(tail1, instr(tail1, '.') + 1),
  json_extract(value, '$.state'),
  COALESCE(json_extract(value, '$.checkedAt'), 0),
  json_extract(value, '$.accountHint'),
  json_extract(value, '$.detail'),
  json_extract(value, '$.errorCode'),
  updated_at
FROM split1
WHERE instr(tail1, '.') > 1
  AND substr(tail1, instr(tail1, '.') + 1) <> ''
  AND COALESCE(json_extract(value, '$.state'), '') <> '';

DELETE FROM setting WHERE key LIKE 'runtimeProfile.probe.%';

-- ============================================================================
-- 7. Domain Deduplication, OAuth, Session Goals, Subscriptions & Places Clones
--    (replaces `channel.outbound.*`, `collab.inbound.*`, `mcp.oauth.pending.*`,
--     `session.goal.*`, `subscription.cache.*`, `places.clones`, `places.clone_pids`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS channel_outbound_dedup (
  channel_id TEXT NOT NULL REFERENCES channel (id) ON DELETE CASCADE,
  reply_message_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  delivery_key TEXT NOT NULL UNIQUE,
  delivered_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, reply_message_id)
);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'channel.outbound.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO channel_outbound_dedup (
  channel_id, reply_message_id, conversation_id, delivery_key, delivered_at
)
SELECT
  json_extract(s.value, '$.channelId'),
  json_extract(s.value, '$.replyMessageId'),
  COALESCE(json_extract(s.value, '$.conversationId'), ''),
  s.key,
  COALESCE(json_extract(s.value, '$.deliveredAt'), s.updated_at)
FROM valid_rows AS s
WHERE COALESCE(json_extract(s.value, '$.replyMessageId'), '') <> ''
  AND EXISTS (SELECT 1 FROM channel c WHERE c.id = json_extract(s.value, '$.channelId'));

DELETE FROM setting WHERE key LIKE 'channel.outbound.%';

CREATE TABLE IF NOT EXISTS collab_inbound_dedup (
  dedup_hash TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES agent_request (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO collab_inbound_dedup (dedup_hash, request_id, created_at)
SELECT
  substr(key, 16),
  trim(value),
  updated_at
FROM setting
WHERE key LIKE 'collab.inbound.%'
  AND substr(key, 16) <> ''
  AND trim(value) <> ''
  AND EXISTS (SELECT 1 FROM agent_request ar WHERE ar.id = trim(setting.value));

DELETE FROM setting WHERE key LIKE 'collab.inbound.%';

CREATE TABLE IF NOT EXISTS mcp_oauth_pending (
  server_id TEXT PRIMARY KEY REFERENCES mcp_server (id) ON DELETE CASCADE,
  pending_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  verifier TEXT NOT NULL,
  challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  token_endpoint TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mcp_oauth_pending_expires
  ON mcp_oauth_pending (expires_at);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'mcp.oauth.pending.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO mcp_oauth_pending (
  server_id, pending_id, state, verifier, challenge, resource,
  token_endpoint, redirect_uri, client_id, created_at, expires_at
)
SELECT
  COALESCE(NULLIF(json_extract(s.value, '$.serverId'), ''), substr(s.key, 19)),
  json_extract(s.value, '$.pendingId'),
  json_extract(s.value, '$.state'),
  COALESCE(json_extract(s.value, '$.verifier'), ''),
  COALESCE(json_extract(s.value, '$.challenge'), ''),
  COALESCE(json_extract(s.value, '$.resource'), ''),
  COALESCE(json_extract(s.value, '$.tokenEndpoint'), ''),
  COALESCE(json_extract(s.value, '$.redirectUri'), ''),
  COALESCE(json_extract(s.value, '$.clientId'), ''),
  COALESCE(json_extract(s.value, '$.createdAt'), s.updated_at),
  COALESCE(json_extract(s.value, '$.expiresAt'), 0)
FROM valid_rows AS s
WHERE COALESCE(json_extract(s.value, '$.pendingId'), '') <> ''
  AND COALESCE(json_extract(s.value, '$.state'), '') <> ''
  AND EXISTS (
    SELECT 1 FROM mcp_server m
    WHERE m.id = COALESCE(NULLIF(json_extract(s.value, '$.serverId'), ''), substr(s.key, 19))
  );

DELETE FROM setting WHERE key LIKE 'mcp.oauth.pending.%';

CREATE TABLE IF NOT EXISTS session_goal (
  session_id TEXT PRIMARY KEY REFERENCES session (id) ON DELETE CASCADE,
  objective TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  token_budget INTEGER,
  updated_at INTEGER NOT NULL
);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'session.goal.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO session_goal (session_id, objective, status, token_budget, updated_at)
SELECT
  substr(s.key, 14),
  json_extract(s.value, '$.objective'),
  COALESCE(json_extract(s.value, '$.status'), 'active'),
  json_extract(s.value, '$.tokenBudget'),
  s.updated_at
FROM valid_rows AS s
WHERE COALESCE(json_extract(s.value, '$.objective'), '') <> ''
  AND EXISTS (SELECT 1 FROM session se WHERE se.id = substr(s.key, 14));

DELETE FROM setting WHERE key LIKE 'session.goal.%';

CREATE TABLE IF NOT EXISTS subscription_machine_cache (
  machine_id TEXT PRIMARY KEY,
  magpie_detected INTEGER NOT NULL DEFAULT 0,
  magpie_unread INTEGER NOT NULL DEFAULT 0,
  readings_json TEXT NOT NULL DEFAULT '[]',
  magpie_accounts_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

WITH valid_rows AS MATERIALIZED (
  SELECT key, value, updated_at
  FROM setting
  WHERE key LIKE 'subscription.cache.%'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'object'
)
INSERT OR IGNORE INTO subscription_machine_cache (
  machine_id, magpie_detected, magpie_unread, readings_json, magpie_accounts_json, updated_at
)
SELECT
  substr(key, 20),
  CASE WHEN json_extract(value, '$.magpieDetected') THEN 1 ELSE 0 END,
  CASE WHEN json_extract(value, '$.magpieUnread') THEN 1 ELSE 0 END,
  CASE WHEN json_type(value, '$.readings') = 'array' THEN json_extract(value, '$.readings') ELSE '[]' END,
  CASE WHEN json_type(value, '$.magpieAccounts') = 'array' THEN json_extract(value, '$.magpieAccounts') ELSE '[]' END,
  updated_at
FROM valid_rows
WHERE substr(key, 20) <> '';

DELETE FROM setting WHERE key LIKE 'subscription.cache.%';

CREATE TABLE IF NOT EXISTS places_clone (
  id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  target_path TEXT NOT NULL,
  target_display TEXT NOT NULL,
  status TEXT NOT NULL,
  failure_code TEXT,
  failure_detail TEXT,
  pid INTEGER,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_places_clone_status
  ON places_clone (status, ended_at);

WITH valid_clones AS MATERIALIZED (
  SELECT value, updated_at
  FROM setting
  WHERE key = 'places.clones'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'array'
)
INSERT OR IGNORE INTO places_clone (
  id, machine_id, repo, target_path, target_display, status,
  failure_code, failure_detail, pid, started_at, ended_at, updated_at
)
SELECT
  json_extract(c.value, '$.id'),
  COALESCE(json_extract(c.value, '$.machineId'), 'primary'),
  COALESCE(json_extract(c.value, '$.repo'), ''),
  COALESCE(json_extract(c.value, '$.target.path'), ''),
  COALESCE(json_extract(c.value, '$.target.display'), COALESCE(json_extract(c.value, '$.target.path'), '')),
  COALESCE(json_extract(c.value, '$.status'), 'running'),
  json_extract(c.value, '$.failure.code'),
  json_extract(c.value, '$.failure.detail'),
  NULL,
  COALESCE(json_extract(c.value, '$.startedAt'), s.updated_at),
  json_extract(c.value, '$.endedAt'),
  s.updated_at
FROM valid_clones AS s, json_each(s.value) AS c
WHERE c.type = 'object'
  AND COALESCE(json_extract(c.value, '$.id'), '') <> '';

UPDATE places_clone
SET pid = (
  WITH valid_pids AS MATERIALIZED (
    SELECT value
    FROM setting
    WHERE key = 'places.clone_pids'
      AND CASE WHEN json_valid(value) THEN json_type(value) END = 'array'
  )
  SELECT json_extract(p.value, '$.pid')
  FROM valid_pids AS s, json_each(s.value) AS p
  WHERE p.type = 'object'
    AND json_extract(p.value, '$.cloneId') = places_clone.id
  LIMIT 1
)
WHERE EXISTS (
  SELECT 1 FROM setting
  WHERE key = 'places.clone_pids'
    AND CASE WHEN json_valid(value) THEN json_type(value) END = 'array'
);

DELETE FROM setting WHERE key IN ('places.clones', 'places.clone_pids');
