/**
 * The channel rows. The token and the app key stay here: a view never carries them.
 */
import {
  type ChannelPlatform,
  type ChannelStatus,
  type ChannelView,
  CHANNEL_PLATFORMS,
} from "@yuki/client-contracts";

import {
  newId,
  type Store,
  sqlText,
  sqlNullableText,
  sqlNullableNumber,
  sqlNumber,
  rowOf,
} from "@yuki/host-core/store";

export interface ChannelRecord {
  id: string;
  platform: ChannelPlatform;
  name: string;
  conversationId: string;
  agentId?: string;
  lastReplyAt?: number | null;
  replyError?: string | null;
  allowedSenders: string[];
  enabled: boolean;
  token: string;
  appKey: string | null;
  cursor: string | null;
  mirror: boolean;
  status: ChannelStatus;
  lastError: string | null;
  lastMessageAt: number | null;
  droppedCount: number;
  createdAt: number;
  updatedAt: number;
}

const readChannelRow = rowOf({
  id: sqlText,
  platform: sqlText,
  name: sqlText,
  conversation_id: sqlText,
  agent_id: sqlNullableText,
  last_reply_at: sqlNullableNumber,
  reply_error: sqlNullableText,
  allowed_senders: sqlText,
  enabled: sqlNumber,
  token: sqlText,
  app_key: sqlNullableText,
  cursor: sqlNullableText,
  mirror: sqlNumber,
  status: sqlText,
  last_error: sqlNullableText,
  last_message_at: sqlNullableNumber,
  dropped_count: sqlNumber,
  created_at: sqlNumber,
  updated_at: sqlNumber,
});
type ChannelRow = ReturnType<typeof readChannelRow>;

const STATUSES = new Set<ChannelStatus>([
  "connecting",
  "connected",
  "needs_reauth",
  "error",
  "target_unavailable",
  "disabled",
]);

export function isPlatform(value: string): value is ChannelPlatform {
  return (CHANNEL_PLATFORMS as readonly string[]).includes(value);
}

function recordOf(row: ChannelRow): ChannelRecord {
  const senders = JSON.parse(row.allowed_senders) as unknown;
  return {
    id: row.id,
    platform: row.platform as ChannelPlatform,
    name: row.name,
    conversationId: row.conversation_id,
    ...(row.agent_id !== null && row.agent_id !== ""
      ? { agentId: row.agent_id }
      : {}),
    lastReplyAt: row.last_reply_at,
    replyError: row.reply_error,
    allowedSenders: Array.isArray(senders)
      ? senders.filter((item) => typeof item === "string")
      : [],
    enabled: row.enabled === 1,
    token: row.token,
    appKey: row.app_key,
    cursor: row.cursor,
    mirror: row.mirror === 1,
    status: STATUSES.has(row.status as ChannelStatus)
      ? (row.status as ChannelStatus)
      : "disabled",
    lastError: row.last_error,
    lastMessageAt: row.last_message_at,
    droppedCount: row.dropped_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function viewOf(record: ChannelRecord): ChannelView {
  return {
    id: record.id,
    platform: record.platform,
    name: record.name,
    conversationId: record.conversationId,
    ...(record.agentId !== undefined && record.agentId !== ""
      ? { agentId: record.agentId }
      : {}),
    lastReplyAt: record.lastReplyAt ?? null,
    replyError: record.replyError ?? null,
    allowedSenders: record.allowedSenders,
    mirror: record.mirror,
    enabled: record.enabled,
    tokenSet: record.token !== "",
    status: record.status,
    lastMessageAt: record.lastMessageAt,
    lastError: record.lastError,
    droppedCount: record.droppedCount,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** Senders as the user typed them: trimmed, unique, blanks dropped. */
export function sendersOf(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const sender = value.trim();
    if (sender === "" || seen.has(sender)) {
      continue;
    }
    seen.add(sender);
    out.push(sender);
  }
  return out;
}

export class ChannelsStore {
  constructor(
    private readonly store: Store,
    private readonly now: () => number,
  ) {}

  list(): ChannelRecord[] {
    return this.store
      .readAll(readChannelRow, "SELECT * FROM channel ORDER BY created_at")
      .map(recordOf);
  }

  get(id: string): ChannelRecord | undefined {
    const row = this.store.readOne(
      readChannelRow,
      "SELECT * FROM channel WHERE id = ?",
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  add(input: {
    platform: ChannelPlatform;
    name: string;
    conversationId: string;
    agentId?: string | undefined;
    allowedSenders: string[];
    enabled: boolean;
    token: string;
    appKey: string | null;
    mirror: boolean;
    status: ChannelStatus;
  }): ChannelRecord {
    const id = newId();
    const now = this.now();
    this.store.run(
      `INSERT INTO channel (
         id, platform, name, conversation_id, agent_id, allowed_senders, enabled, token, app_key,
         mirror, status, dropped_count, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      id,
      input.platform,
      input.name,
      input.conversationId,
      input.agentId ?? null,
      JSON.stringify(input.allowedSenders),
      input.enabled ? 1 : 0,
      input.token,
      input.appKey,
      input.mirror ? 1 : 0,
      input.status,
      now,
      now,
    );
    return this.get(id)!;
  }

  update(
    id: string,
    patch: {
      name?: string;
      conversationId?: string;
      allowedSenders?: string[];
      enabled?: boolean;
      token?: string;
      appKey?: string | null;
      mirror?: boolean;
      status?: ChannelStatus;
      lastError?: string | null;
      cursor?: string | null;
    },
  ): void {
    const current = this.get(id);
    if (current === undefined) {
      return;
    }
    this.store.run(
      `UPDATE channel SET
         name = ?, conversation_id = ?, allowed_senders = ?, enabled = ?, token = ?,
         app_key = ?, mirror = ?, status = ?, last_error = ?, cursor = ?, updated_at = ?
       WHERE id = ?`,
      patch.name ?? current.name,
      patch.conversationId ?? current.conversationId,
      JSON.stringify(patch.allowedSenders ?? current.allowedSenders),
      (patch.enabled ?? current.enabled) ? 1 : 0,
      patch.token ?? current.token,
      patch.appKey === undefined ? current.appKey : patch.appKey,
      (patch.mirror ?? current.mirror) ? 1 : 0,
      patch.status ?? current.status,
      patch.lastError === undefined ? current.lastError : patch.lastError,
      patch.cursor === undefined ? current.cursor : patch.cursor,
      this.now(),
      id,
    );
  }

  /** Pin a verified bot independently of credential rotation. Never expose its key. */
  verify(id: string, hash: string): boolean {
    return (
      this.store.run(
        "UPDATE OR IGNORE channel SET account_hash = ? WHERE id = ? AND (account_hash IS NULL OR account_hash = ?)",
        hash,
        id,
        hash,
      ).changes === 1
    );
  }

  chat(id: string, sender: string): string | undefined {
    return this.store.readValue(
      sqlText,
      "SELECT conversation_id FROM channel_chat WHERE channel_id = ? AND sender_id = ?",
      id,
      sender,
    );
  }

  chats(id: string): { senderId: string; conversationId: string }[] {
    return this.store.readAll(
      rowOf({ senderId: sqlText, conversationId: sqlText }),
      "SELECT sender_id AS senderId, conversation_id AS conversationId FROM channel_chat WHERE channel_id = ?",
      id,
    );
  }

  bind(id: string, sender: string, chat: string): void {
    this.store.run(
      "INSERT INTO channel_chat VALUES (?, ?, ?)",
      id,
      sender,
      chat,
    );
  }

  repair(id: string, agentId: string, invalid: string[]): void {
    this.store.transaction(() => {
      this.store.run(
        "UPDATE channel SET agent_id = ? WHERE id = ?",
        agentId,
        id,
      );
      for (const chat of invalid) {
        this.store.run(
          "DELETE FROM channel_chat WHERE channel_id = ? AND conversation_id = ?",
          id,
          chat,
        );
      }
    });
  }

  delivery(id: string, error: string | null): void {
    this.store.run(
      "UPDATE channel SET last_reply_at = coalesce(?, last_reply_at), reply_error = ? WHERE id = ?",
      error === null ? this.now() : null,
      error,
      id,
    );
  }

  rejected(id: string, key: string): boolean {
    return !!this.store.value(
      "SELECT 1 FROM channel_rejection WHERE channel_id = ? AND fingerprint = ?",
      id,
      key,
    );
  }

  remove(id: string): void {
    this.store.run("DELETE FROM channel WHERE id = ?", id);
  }

  setCursor(id: string, cursor: string): void {
    this.store.run(
      "UPDATE channel SET cursor = ?, updated_at = ? WHERE id = ?",
      cursor,
      this.now(),
      id,
    );
  }

  heard(id: string): void {
    const now = this.now();
    this.store.run(
      "UPDATE channel SET last_message_at = ?, updated_at = ? WHERE id = ?",
      now,
      now,
      id,
    );
  }

  dropped(id: string, key: string, pairing = false): void {
    this.store.run(
      "INSERT OR IGNORE INTO channel_rejection VALUES (?, ?)",
      id,
      key,
    );
    if (pairing) {
      return;
    }
    this.store.run(
      "UPDATE channel SET dropped_count = dropped_count + 1, updated_at = ? WHERE id = ?",
      this.now(),
      id,
    );
  }
}
