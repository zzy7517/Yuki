/**
 * What each platform can do, declared in one place. The core reads the bits and
 * the limit and degrades; it does not grow a branch for a platform that cannot
 * quote, send a file, or show that a reply is being written.
 */
import type { ChannelPlatform } from "@yuki/client-contracts";

export const Cap = {
  /** A reply can be hung on the message that came in. */
  quote: 1 << 0,
  /** A file can be sent back. */
  attachment: 1 << 1,
  /** The other person can be shown that a reply is being written. */
  typing: 1 << 2,
} as const;

export function has(capabilities: number, cap: number): boolean {
  return (capabilities & cap) === cap;
}

export interface PlatformLimits {
  capabilities: number;
  /**
   * The most characters one outbound message may carry, as that platform's
   * documentation states it. Counted the way `String.length` counts (UTF-16),
   * which is how these APIs count a character.
   */
  limit: number;
}

export const PLATFORM: Record<ChannelPlatform, PlatformLimits> = {
  // https://core.telegram.org/bots/api#sendmessage — text is 1–4096 characters.
  telegram: {
    capabilities: Cap.quote | Cap.attachment | Cap.typing,
    limit: 4096,
  },
  // https://discord.com/developers/docs/resources/message — content is up to 2000.
  discord: {
    capabilities: Cap.quote | Cap.attachment | Cap.typing,
    limit: 2000,
  },
  // https://open.dingtalk.com/document/orgapp/message-type — markdown text is at
  // most 5000 characters. The session webhook cannot quote, send a file, or
  // show typing.
  dingtalk: { capabilities: 0, limit: 5000 },
  // https://api.slack.com/methods/chat.postMessage — text is at most 40,000.
  slack: {
    capabilities: Cap.quote | Cap.attachment | Cap.typing,
    limit: 40_000,
  },
};
