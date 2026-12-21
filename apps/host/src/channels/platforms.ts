/**
 * Each platform, by the capabilities it declares. The core asks this table what
 * a platform can do and calls the method that is there; a missing method is the
 * degrade, not a branch in the core.
 *
 * Every method that asks the platform something is given a `signal`, and its request is called
 * off with it: the read loop's own, or (for what else is asked of a channel that is on) one that
 * ends when the channel is stopped.
 */
import type { ChannelPlatform } from "@yuki/client-contracts";
import { PLATFORM } from "./capability";
import { openDingtalk, pullDingtalk, sendDingtalk } from "./dingtalk";
import { openDiscord, pullDiscord, sendDiscord, typeDiscord } from "./discord";
import type { ChannelMark } from "./mark";
import type { Outbound, OutboundFile } from "./outbound";
import type { InboundFile } from "./parse";
import {
  dingtalkMarkdown,
  discordMarkdown,
  slackMrkdwn,
  telegramHtml,
} from "./render";
import {
  clearSlackTyping,
  openSlack,
  pullSlack,
  sendSlack,
  slackSenderName,
  typeSlack,
} from "./slack";
import type { ChannelRecord } from "./store";
import {
  openTelegram,
  pullTelegram,
  sendTelegram,
  typeTelegram,
  type ChannelSession,
} from "./telegram";

export interface Platform {
  capabilities: number;
  limit: number;
  render(markdown: string): string;
  open(
    channel: ChannelRecord,
    signal: AbortSignal,
  ): Promise<ChannelSession> | ChannelSession;
  send(
    channel: ChannelRecord,
    outbound: Outbound,
    signal: AbortSignal,
  ): Promise<void>;
  pull?(
    channel: ChannelRecord,
    file: InboundFile,
    signal: AbortSignal,
  ): Promise<OutboundFile | undefined>;
  senderName?(
    channel: ChannelRecord,
    senderId: string,
    signal: AbortSignal,
  ): Promise<string | undefined>;
  typing?(
    channel: ChannelRecord,
    mark: ChannelMark,
    signal: AbortSignal,
  ): Promise<void>;
  clearTyping?(
    channel: ChannelRecord,
    mark: ChannelMark,
    signal: AbortSignal,
  ): Promise<void>;
}

export const platforms: Record<ChannelPlatform, Platform> = {
  telegram: {
    ...PLATFORM.telegram,
    render: telegramHtml,
    open: openTelegram,
    send: sendTelegram,
    pull: pullTelegram,
    typing: typeTelegram,
  },
  discord: {
    ...PLATFORM.discord,
    render: discordMarkdown,
    open: openDiscord,
    send: sendDiscord,
    pull: pullDiscord,
    typing: typeDiscord,
  },
  dingtalk: {
    ...PLATFORM.dingtalk,
    render: dingtalkMarkdown,
    open: openDingtalk,
    send: sendDingtalk,
    pull: pullDingtalk,
  },
  slack: {
    ...PLATFORM.slack,
    render: slackMrkdwn,
    open: openSlack,
    send: sendSlack,
    pull: pullSlack,
    senderName: slackSenderName,
    typing: typeSlack,
    clearTyping: clearSlackTyping,
  },
};
