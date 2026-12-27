/**
 * What a message a channel wrote carries in `data.channel`. The reply that answers it is sent
 * back to `replyTo`, which is the platform's address for that direct chat.
 */
import type { ChannelPlatform } from "@yuki/client-contracts";

export interface ChannelMark {
  channelId: string;
  platform: ChannelPlatform;
  senderId: string;
  senderName: string;
  replyTo: string;
  /** The platform's id for the message, when a reply can hang on it. */
  messageId?: string | undefined;
}

export function channelMark(data: unknown): ChannelMark | undefined {
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  const mark = (data as { channel?: unknown }).channel;
  if (typeof mark !== "object" || mark === null) {
    return undefined;
  }
  const row = mark as Partial<ChannelMark>;
  if (
    typeof row.channelId !== "string" ||
    typeof row.platform !== "string" ||
    typeof row.senderId !== "string" ||
    typeof row.senderName !== "string" ||
    typeof row.replyTo !== "string"
  ) {
    return undefined;
  }
  const found = row as ChannelMark;
  if (typeof found.messageId !== "string" || found.messageId === "") {
    delete found.messageId;
  }
  return found;
}

/** The line the conversation shows: who wrote it, then their words, each quoted. */
export function inboundText(mark: ChannelMark, text: string): string {
  const header = `[${mark.platform}] ${mark.senderName} (${mark.senderId})`;
  if (text.trim() === "") {
    return header;
  }
  const body = text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return `${header}\n${body}`;
}

/**
 * Strip the `[platform] sender (id)` header and `> ` quote prefix produced by `inboundText`,
 * returning the user's own words. Co-located with `inboundText` so format and parsing stay in sync.
 */
export function stripChannelMark(text: string): string {
  const nl = text.indexOf("\n");
  if (nl === -1) {
    return "";
  }
  return text
    .slice(nl + 1)
    .split("\n")
    .map((line) => line.replace(/^> ?/u, ""))
    .join("\n");
}
