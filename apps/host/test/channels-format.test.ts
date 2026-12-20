/**
 * A long reply is cut on the platform's real limit, and each platform is handed
 * the markup it renders. The senders are given a fake fetch, so nothing leaves
 * the test.
 */
import { Cap, has, PLATFORM } from "../src/channels/capability";
import { sendDingtalk } from "../src/channels/dingtalk";
import { sendDiscord, typeDiscord } from "../src/channels/discord";
import type { Outbound } from "../src/channels/outbound";
import { platforms } from "../src/channels/platforms";
import {
  discordMarkdown,
  slackMrkdwn,
  telegramHtml,
} from "../src/channels/render";
import { sendSlack, slackSenderName, typeSlack } from "../src/channels/slack";
import { splitMarkdown } from "../src/channels/split";
import type { ChannelRecord } from "../src/channels/store";
import { sendTelegram, typeTelegram } from "../src/channels/telegram";
import { afterEach, describe, expect, it, vi } from "vitest";

/** Of a channel nobody stops while this runs: nothing here is called off (`channel-stop.test.ts`). */
const live = new AbortController().signal;

function channel(platform: ChannelRecord["platform"]): ChannelRecord {
  return {
    id: "c1",
    platform,
    name: "Desk",
    conversationId: "g1",
    allowedSenders: ["9"],
    enabled: true,
    token: "token-secret",
    appKey: platform === "slack" || platform === "dingtalk" ? "app-key" : null,
    cursor: null,
    mirror: true,
    status: "connected",
    lastError: null,
    lastMessageAt: null,
    droppedCount: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

const outbound = (body: string, source = body): Outbound => ({
  replyTo: platformReply(body),
  quoteId: "42",
  pieces: [{ source, body }],
  files: [],
});

function platformReply(body: string): string {
  void body;
  return "9";
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("splitting a reply", () => {
  it("closes a code block at a cut and reopens it, and keeps the tail", () => {
    const line = "const value = 1;";
    const body = Array.from({ length: 40 }, () => line).join("\n");
    const source = `before\n\`\`\`ts\n${body}\n\`\`\`\nafter`;
    const limit = 200;
    const pieces = splitMarkdown(source, limit, (text) => text);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.length <= limit)).toBe(true);
    for (const piece of pieces) {
      const fences = piece
        .split("\n")
        .filter((row) => row.trim().startsWith("```"));
      expect(fences.length % 2).toBe(0);
    }
    expect(pieces[0]?.startsWith("before")).toBe(true);
    expect(pieces.at(-1)).toContain("after");
    expect(pieces.at(-1)).toContain(line);
    expect(pieces.join("\n")).not.toContain("…");
  });

  it("uses each platform's documented limit, not one shared 1900", () => {
    expect(PLATFORM.telegram.limit).toBe(4096);
    expect(PLATFORM.discord.limit).toBe(2000);
    expect(PLATFORM.dingtalk.limit).toBe(5000);
    expect(PLATFORM.slack.limit).toBe(40_000);
  });
});

describe("the markup each platform is sent", () => {
  it("escapes Telegram HTML, leaves Discord markdown, and converts Slack mrkdwn", () => {
    expect(telegramHtml("a < b & **c**")).toBe("a &lt; b &amp; <b>c</b>");
    expect(telegramHtml("```\n<tag>\n```")).toBe("<pre>&lt;tag&gt;</pre>");
    expect(discordMarkdown("**c**")).toBe("**c**");
    expect(slackMrkdwn("**c**")).toBe("*c*");
    expect(slackMrkdwn("# Title")).toBe("*Title*");
    expect(slackMrkdwn("[docs](https://example.com)")).toBe(
      "<https://example.com|docs>",
    );
  });

  it("posts each platform's own message shape, and quotes where it can", async () => {
    const seen: { url: string; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push({
        url: String(url),
        body: JSON.parse(String(init.body)),
      });
      return Response.json({ ok: true, errcode: 0 });
    });
    await sendTelegram(
      channel("telegram"),
      outbound(telegramHtml("**Hi**"), "**Hi**"),
      live,
    );
    await sendDiscord(
      channel("discord"),
      {
        ...outbound("**Hi**"),
        replyTo: "channel-1",
      },
      live,
    );
    await sendSlack(
      channel("slack"),
      {
        ...outbound(slackMrkdwn("**Hi**"), "**Hi**"),
        replyTo: "D1",
        quoteId: "1.2",
      },
      live,
    );
    await sendDingtalk(
      channel("dingtalk"),
      {
        ...outbound("**Hi**"),
        replyTo: "https://oapi.dingtalk.com/robot/sendBySession?session=1",
      },
      live,
    );
    expect(seen[0]?.body).toMatchObject({
      text: "<b>Hi</b>",
      parse_mode: "HTML",
      reply_parameters: { message_id: 42 },
    });
    expect(seen[1]?.body).toMatchObject({
      content: "**Hi**",
      message_reference: { message_id: "42" },
    });
    expect(seen[2]?.body).toMatchObject({
      text: "*Hi*",
      thread_ts: "1.2",
    });
    expect(seen[3]?.body).toMatchObject({
      msgtype: "markdown",
      markdown: { text: "**Hi**" },
    });
    expect(JSON.stringify(seen[3]?.body)).not.toContain("reply");
  });
});

describe("a sender's name and typing", () => {
  it("uses Slack's display name, and keeps the id when Slack has none", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        ok: true,
        user: {
          real_name: "Ada Lovelace",
          profile: { display_name: "Ada" },
        },
      }),
    );
    await expect(slackSenderName(channel("slack"), "U1", live)).resolves.toBe(
      "Ada",
    );
    vi.stubGlobal("fetch", async () =>
      Response.json({ ok: false, error: "user_not_found" }),
    );
    await expect(
      slackSenderName(channel("slack"), "U1", live),
    ).resolves.toBeUndefined();
  });

  it("shows typing on Telegram, Discord and Slack, and not on DingTalk", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push(
        `${init.method ?? "GET"} ${String(url)} ${String(init.body ?? "")}`,
      );
      return Response.json({ ok: true });
    });
    const mark = {
      channelId: "c1",
      platform: "telegram" as const,
      senderId: "9",
      senderName: "Ada",
      replyTo: "9",
      messageId: "42",
    };
    await typeTelegram(channel("telegram"), mark, live);
    await typeDiscord(
      channel("discord"),
      { ...mark, replyTo: "channel-1" },
      live,
    );
    await typeSlack(
      channel("slack"),
      {
        ...mark,
        replyTo: "D1",
        messageId: "1.2",
      },
      live,
    );
    expect(calls[0]).toContain("sendChatAction");
    expect(calls[0]).toContain('"action":"typing"');
    expect(calls[1]).toContain("/channels/channel-1/typing");
    expect(calls[2]).toContain("reactions.add");
    expect(calls[2]).toContain('"name":"eyes"');
    expect(platforms.dingtalk.typing).toBeUndefined();
    expect(has(platforms.dingtalk.capabilities, Cap.typing)).toBe(false);
  });
});
