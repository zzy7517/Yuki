/**
 * Channels: a chat-platform account whose direct messages are written into a private chat per sender or a legacy group.
 *
 * `channels` publishes `list`. A channel is one platform account, one binding, the senders
 * it listens to, and an on/off switch. The token stays on the host: a view says only whether one
 * is set (`tokenSet`).
 *
 * Only people on `allowedSenders` are heard. A message from anybody else is dropped and counted.
 * Only a direct chat is read. A message that is let in is written into the conversation as the
 * user, so the steward is woken, and its text names who sent it. A picture or a file comes in as
 * one of that conversation's attachments, or as a line naming it when the bytes cannot be fetched.
 * While `mirror` is on, an agent's reply in that conversation is sent back to the person who wrote
 * the message it answers: split to that platform's limit, in the markup that platform renders, and
 * hung on the incoming message when the platform can do that. A file on the reply goes back when
 * the platform can take one.
 */

export const CHANNEL_PLATFORMS = [
  "telegram",
  "discord",
  "dingtalk",
  "slack",
] as const;
export type ChannelPlatform = (typeof CHANNEL_PLATFORMS)[number];

/**
 * Where a channel stands.
 * - `connecting`: enabled, and has not read from the platform yet.
 * - `connected`: reading.
 * - `needs_reauth`: the platform refused the token. Not retried until `update` brings a new one.
 * - `error`: the last attempt failed; it tries again on its own.
 * - `target_unavailable`: the conversation is missing or archived. Messages wait until it is rebound.
 * - `disabled`: switched off.
 */
export type ChannelStatus =
  | "connecting"
  | "connected"
  | "needs_reauth"
  | "error"
  | "target_unavailable"
  | "disabled";

export interface ChannelView {
  id: string;
  platform: ChannelPlatform;
  name: string;
  /** Empty for agent bindings. Older hosts only have fixed conversations. */
  conversationId: string;
  agentId?: string;
  chats?: { senderId: string; conversationId: string; unavailable: boolean }[];
  pairing?: { code: string; expiresAt: number; senderId?: string };
  lastReplyAt?: number | null;
  replyError?: string | null;
  /** Empty means nobody. */
  allowedSenders: string[];
  /** An agent's reply goes back to the person whose message it answers. */
  mirror: boolean;
  enabled: boolean;
  /** A token is saved. Its value is never in a view. */
  tokenSet: boolean;
  status: ChannelStatus;
  lastMessageAt: number | null;
  /** The last failure, with the token removed; null while there is none. */
  lastError: string | null;
  /** Messages from senders not on the list, dropped since the channel was made. */
  droppedCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ChannelResults {
  pair: { channel: ChannelView };
  rejectPair: { channel: ChannelView };
  confirmPair: { channel: ChannelView };
  add: { channel: ChannelView };
  update: { channel: ChannelView };
  remove: { channelId: string };
  setEnabled: { channel: ChannelView };
}
