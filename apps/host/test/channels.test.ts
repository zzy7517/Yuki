/**
 * A channel hears an allowed sender and writes their words into the group, drops anyone else,
 * and sends an agent's reply back. The platform itself is a fake: the parsers are tested on
 * the payloads the real ones hand over.
 */
import { expectPresent } from "../../../test/expect-present";
import { getEventListeners } from "node:events";
import {
  ChannelError,
  discordInbound,
  dingtalkInbound,
  slackInbound,
  telegramInbound,
  type Inbound,
  type InboundFile,
} from "../src/channels/parse";
import { ChannelService } from "../src/channels/service";
import { ChannelsStore } from "../src/channels/store";

import type { OutboundFile } from "../src/channels/outbound";
import { type ChannelSession, openTelegram } from "../src/channels/telegram";

import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { messageOf, Store } from "@yuki/host-core/store";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { dirname, join } from "node:path";

const migrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "../src/migrations",
);

function world() {
  const db = openDatabase(":memory:");
  applyMigrations(db, loadMigrations(migrationsDir));
  const sent: {
    text: string;
    clientId: string;
    senderId: string;
    attachments: string[];
  }[] = [];
  const replies: {
    to: string;
    pieces: string[];
    quoteId?: string;
    files: number;
  }[] = [];
  const warnings: string[] = [];
  let rootPlatform = "telegram";
  let pullFile:
    | ((file: InboundFile) => Promise<OutboundFile | undefined>)
    | undefined;
  const kept: { id: string; name: string; bytes: Buffer }[] = [];
  const store = new ChannelsStore(new Store(db), () => 1_700_000_000_000);
  const box: { service?: ChannelService } = {};
  let session: ChannelSession = {
    poll: (_cursor, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("aborted", "AbortError"));
          },
          { once: true },
        );
      }),
    close() {},
  };
  const service = new ChannelService({
    store,
    engine: {
      conversation: () =>
        ({
          id: "group-1",
          archived: false,
        }) as never,
      message: (id) =>
        id === "root"
          ? ({
              id: "root",
              conversationId: "group-1",
              data: {
                channel: {
                  channelId: box.service?.list()[0]?.id ?? "",
                  platform: rootPlatform,
                  senderId: "9",
                  senderName: "Ada",
                  replyTo: "9",
                  messageId: "42",
                },
              },
            } as never)
          : undefined,
      send: async (input) => {
        sent.push({
          text: input.text,
          clientId: input.clientId,
          senderId: input.channel.senderId,
          attachments: input.attachments ? [...input.attachments] : [],
        });
        return { message: { id: "root" } as never };
      },
    },
    warn: (message) => {
      warnings.push(message);
    },
    changed: () => undefined,
    open: () => session,
    send: async (_channel, outbound) => {
      replies.push({
        to: outbound.replyTo,
        pieces: outbound.pieces.map((piece) => piece.body),
        ...(outbound.quoteId === undefined
          ? {}
          : { quoteId: outbound.quoteId }),
        files: outbound.files.length,
      });
    },
    files: {
      save: async (_conversationId, file) => {
        const id = `file-${kept.length}`;
        kept.push({ id, name: file.name, bytes: file.bytes });
        return { id };
      },
      read: async (id) => {
        const found = kept.find((row) => row.id === id);
        return found === undefined
          ? undefined
          : {
              name: found.name,
              contentType: "application/octet-stream",
              bytes: found.bytes,
            };
      },
    },
    pull: (_channel, file) =>
      pullFile === undefined ? Promise.resolve(undefined) : pullFile(file),
  });
  box.service = service;
  return {
    service,
    sent,
    replies,
    warnings,
    platform(next: string) {
      rootPlatform = next;
    },
    use(next: ChannelSession) {
      session = next;
    },
    fetch(next: (file: InboundFile) => Promise<OutboundFile | undefined>) {
      pullFile = next;
    },
  };
}

describe("channel payloads", () => {
  it("reads a Telegram private message and skips a group", () => {
    const parsed = telegramInbound({
      ok: true,
      result: [
        {
          update_id: 4,
          message: {
            text: "hi",
            from: { id: 9, first_name: "Ada" },
            chat: { id: 9, type: "private" },
          },
        },
        {
          update_id: 5,
          message: {
            text: "nope",
            from: { id: 9, first_name: "Ada" },
            chat: { id: -100, type: "group" },
          },
        },
      ],
    });
    expect(parsed?.cursor).toBe("6");
    expect(parsed?.messages).toEqual([
      {
        id: "4",
        cursor: "5",
        senderId: "9",
        senderName: "Ada",
        text: "hi",
        replyTo: "9",
      },
    ]);
  });

  it("reads a Discord direct message and skips a server message", () => {
    expect(
      discordInbound({
        t: "MESSAGE_CREATE",
        d: {
          id: "1",
          channel_id: "c",
          content: "hi",
          author: { id: "u", username: "ada" },
        },
      })?.senderId,
    ).toBe("u");
    expect(
      discordInbound({
        t: "MESSAGE_CREATE",
        d: {
          id: "2",
          channel_id: "c",
          guild_id: "g",
          content: "hi",
          author: { id: "u", username: "ada" },
        },
      }),
    ).toBeUndefined();
  });

  it("reads a DingTalk robot text and acks the frame", () => {
    const read = dingtalkInbound({
      type: "CALLBACK",
      headers: { messageId: "m", topic: "/v1.0/im/bot/messages/get" },
      data: JSON.stringify({
        conversationType: "1",
        msgId: "mid",
        msgtype: "text",
        senderStaffId: "staff",
        senderNick: "Ada",
        sessionWebhook:
          "https://oapi.dingtalk.com/robot/sendBySession?session=1",
        text: { content: "hi" },
      }),
    });
    expect(read?.ack).toMatchObject({ code: 200 });
    expect(read?.message?.replyTo).toContain("sendBySession");
    expect(read?.message?.senderId).toBe("staff");
  });

  it("reads a Slack direct message and acks the envelope", () => {
    const read = slackInbound({
      type: "events_api",
      envelope_id: "e1",
      payload: {
        event: {
          type: "message",
          channel: "D1",
          channel_type: "im",
          user: "U1",
          text: "hi",
          ts: "1.2",
        },
      },
    });
    expect(read?.ack).toEqual({ envelope_id: "e1" });
    expect(read?.message?.senderId).toBe("U1");
    expect(read?.message?.senderName).toBe("U1");
  });

  it("keeps a private picture or file that has no words", () => {
    expect(
      telegramInbound({
        ok: true,
        result: [
          {
            update_id: 1,
            message: {
              message_id: 8,
              caption: "",
              from: { id: 9, first_name: "Ada" },
              chat: { id: 9, type: "private" },
              photo: [{ file_id: "small" }, { file_id: "large" }],
            },
          },
        ],
      })?.messages[0]?.files?.[0]?.ref,
    ).toBe("large");
    expect(
      discordInbound({
        t: "MESSAGE_CREATE",
        d: {
          id: "m",
          channel_id: "c",
          content: "",
          author: { id: "u", username: "ada" },
          attachments: [
            {
              filename: "a.png",
              url: "https://cdn.example/a.png",
              content_type: "image/png",
            },
          ],
        },
      })?.files?.[0]?.name,
    ).toBe("a.png");
    expect(
      discordInbound({
        t: "MESSAGE_CREATE",
        d: {
          id: "m",
          channel_id: "c",
          guild_id: "g",
          content: "",
          author: { id: "u", username: "ada" },
          attachments: [
            { filename: "a.png", url: "https://cdn.example/a.png" },
          ],
        },
      }),
    ).toBeUndefined();
    const ding = dingtalkInbound({
      type: "CALLBACK",
      headers: { messageId: "m", topic: "/v1.0/im/bot/messages/get" },
      data: JSON.stringify({
        msgId: "mid",
        msgtype: "picture",
        conversationType: "1",
        senderStaffId: "staff",
        senderNick: "Ada",
        sessionWebhook:
          "https://oapi.dingtalk.com/robot/sendBySession?session=1",
        content: { downloadCode: "code" },
      }),
    });
    expect(ding?.message?.text).toBe("");
    expect(ding?.message?.files?.[0]?.kind).toBe("image");
    expect(
      dingtalkInbound({
        type: "CALLBACK",
        headers: { messageId: "m", topic: "/v1.0/im/bot/messages/get" },
        data: JSON.stringify({
          msgId: "mid",
          msgtype: "text",
          conversationType: "2",
          senderStaffId: "staff",
          text: { content: "group" },
          sessionWebhook:
            "https://oapi.dingtalk.com/robot/sendBySession?session=1",
        }),
      })?.message,
    ).toBeUndefined();
    const slack = slackInbound({
      type: "events_api",
      envelope_id: "e",
      payload: {
        event: {
          type: "message",
          subtype: "file_share",
          channel: "D1",
          channel_type: "im",
          user: "U1",
          text: "",
          ts: "1.2",
          files: [
            {
              name: "notes.pdf",
              mimetype: "application/pdf",
              url_private: "https://files.slack.com/notes.pdf",
            },
          ],
        },
      },
    });
    expect(slack?.message?.files?.[0]?.name).toBe("notes.pdf");
    expect(slack?.message?.quoteId).toBe("1.2");
  });
});

describe("channels", () => {
  it("writes an allowed sender into the group and drops anyone else", async () => {
    const { service, sent, use } = world();
    const inbound: Inbound[] = [
      {
        id: "1",
        cursor: "1",
        senderId: "9",
        senderName: "Ada",
        text: "hello",
        replyTo: "9",
      },
      {
        id: "2",
        cursor: "2",
        senderId: "3",
        senderName: "Bea",
        text: "no",
        replyTo: "3",
      },
    ];
    let waiting: (() => void) | undefined;
    use({
      poll: (_cursor, signal) =>
        new Promise((resolve, reject) => {
          if (inbound.length > 0) {
            resolve({
              messages: inbound.splice(0, inbound.length),
              cursor: "2",
            });
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
          waiting = () => {
            resolve({ messages: [], cursor: "2" });
          };
        }),
      close() {
        waiting?.();
      },
    });
    const channel = service.add({
      platform: "telegram",
      name: "Ada's bot",
      conversationId: "group-1",
      token: "secret-token",
      allowedSenders: ["9"],
      enabled: true,
    });
    expect(channel.tokenSet).toBe(true);
    expect(JSON.stringify(channel)).not.toContain("secret-token");
    await until(() => sent.length === 1);
    expect(sent[0]?.text).toContain("[telegram] Ada (9)");
    expect(sent[0]?.text).toContain("> hello");
    expect(service.list()[0]?.droppedCount).toBe(1);
    service.stop();
  });

  it("refuses to turn on with nobody to hear", () => {
    const { service } = world();
    expect(() =>
      service.add({
        platform: "discord",
        name: "bot",
        conversationId: "group-1",
        token: "t",
        allowedSenders: [],
        enabled: true,
      }),
    ).toThrow(/at least one sender/u);
  });

  it("does not leave a listener on the channel's signal behind every retry", async () => {
    vi.useFakeTimers();
    try {
      const db = openDatabase(":memory:");
      applyMigrations(db, loadMigrations(migrationsDir));
      const store = new ChannelsStore(new Store(db), () => 1_700_000_000_000);
      let signal: AbortSignal | undefined;
      let tries = 0;
      const service = new ChannelService({
        store,
        engine: {
          conversation: () => ({ id: "group-1", archived: false }) as never,
          message: () => undefined,
          send: async () => ({ message: {} as never }),
        },
        warn: () => undefined,
        changed: () => undefined,
        // The platform is down: every try fails the way the loop retries.
        open: (_channel, the) => {
          signal = the;
          tries += 1;
          throw new ChannelError("the platform could not be reached");
        },
      });
      service.add({
        platform: "telegram",
        name: "Ada's bot",
        conversationId: "group-1",
        token: "t",
        allowedSenders: ["9"],
        enabled: true,
      });
      // Long enough for the back-off (2 s, 4 s, on up to 60 s) to let several tries through.
      for (let n = 0; n < 4; n += 1) {
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(tries).toBeGreaterThan(5);
      // One for the wait that is under way, and not one more for each try before it.
      expect(
        getEventListeners(expectPresent(signal), "abort").length,
      ).toBeLessThanOrEqual(1);
      service.stop();
      expect(getEventListeners(expectPresent(signal), "abort")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends an agent's reply back to the person it answers", async () => {
    const { service, replies } = world();
    const channel = service.add({
      platform: "telegram",
      name: "Ada's bot",
      conversationId: "group-1",
      token: "t",
      allowedSenders: ["9"],
      enabled: true,
      mirror: true,
    });
    service.deliver(
      {
        id: "reply",
        status: "done",
        author: "agent",
        text: "on it",
        rootMessageId: "root",
        conversationId: "group-1",
        data: {},
      } as never,
      { id: "group-1" } as never,
    );
    await until(() => replies.length === 1);
    expect(replies[0]).toEqual({
      to: "9",
      pieces: ["on it"],
      quoteId: "42",
      files: 0,
    });
    expect(channel.mirror).toBe(true);
  });

  it("keeps a picture that has no words, and names one that cannot be fetched", async () => {
    const { service, sent, use, fetch } = world();
    fetch(async (file) =>
      file.ref === "missing"
        ? undefined
        : {
            name: file.name,
            contentType: "image/png",
            bytes: Buffer.from("png"),
          },
    );
    const inbound: Inbound[] = [
      {
        id: "1",
        cursor: "1",
        senderId: "9",
        senderName: "Ada",
        text: "",
        replyTo: "9",
        files: [{ kind: "image", name: "shot.png", ref: "photo-1" }],
      },
      {
        id: "2",
        cursor: "2",
        senderId: "9",
        senderName: "Ada",
        text: "",
        replyTo: "9",
        files: [{ kind: "file", name: "notes.pdf", ref: "missing" }],
      },
    ];
    use(once(inbound));
    service.add({
      platform: "telegram",
      name: "Ada's bot",
      conversationId: "group-1",
      token: "t",
      allowedSenders: ["9"],
      enabled: true,
    });
    await until(() => sent.length === 2);
    expect(sent[0]?.attachments).toEqual(["file-0"]);
    expect(sent[0]?.text).toBe("[telegram] Ada (9)");
    expect(sent[0]?.text).not.toContain("发来了");
    expect(sent[1]?.attachments).toEqual([]);
    expect(sent[1]?.text).toContain("发来了一个文件：notes.pdf");
    service.stop();
  });

  it("splits a reply that is longer than the platform's limit, and keeps the tail", async () => {
    const { service, replies } = world();
    service.add({
      platform: "telegram",
      name: "Ada's bot",
      conversationId: "group-1",
      token: "t",
      allowedSenders: ["9"],
      enabled: true,
    });
    const tail = "TAIL-STILL-HERE";
    const text = `${"a".repeat(4096)}${tail}`;
    service.deliver(
      {
        id: "reply",
        status: "done",
        author: "agent",
        text,
        rootMessageId: "root",
        conversationId: "group-1",
        data: {},
      } as never,
      { id: "group-1" } as never,
    );
    await until(() => replies.length === 1);
    const pieces = replies[0]?.pieces ?? [];
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.length <= 4096)).toBe(true);
    expect(pieces.join("")).toBe(text);
    expect(pieces.join("")).not.toContain("…");
    service.stop();
  });

  it("renders a reply in the markup that platform takes", async () => {
    const cases = [
      ["telegram", "<b>Hi</b>"],
      ["discord", "**Hi**"],
      ["slack", "*Hi*"],
      ["dingtalk", "**Hi**"],
    ] as const;
    for (const [platform, body] of cases) {
      const { service, replies, platform: setPlatform } = world();
      setPlatform(platform);
      service.add({
        platform,
        name: "bot",
        conversationId: "group-1",
        token: "t",
        ...(platform === "dingtalk" || platform === "slack"
          ? { appKey: "key" }
          : {}),
        allowedSenders: ["9"],
        enabled: true,
      });
      service.deliver(
        {
          id: "reply",
          status: "done",
          author: "agent",
          text: "**Hi**",
          rootMessageId: "root",
          conversationId: "group-1",
          data: {},
        } as never,
        { id: "group-1" } as never,
      );
      await until(() => replies.length === 1);
      expect(replies[0]?.pieces).toEqual([body]);
      expect(replies[0]?.quoteId).toBe(
        platform === "dingtalk" ? undefined : "42",
      );
      service.stop();
    }
  });

  it("says so when a platform cannot send a file back", async () => {
    const { service, replies, warnings, platform: setPlatform } = world();
    setPlatform("dingtalk");
    service.add({
      platform: "dingtalk",
      name: "bot",
      conversationId: "group-1",
      token: "t",
      appKey: "key",
      allowedSenders: ["9"],
      enabled: true,
    });
    service.deliver(
      {
        id: "reply",
        status: "done",
        author: "agent",
        text: "here",
        rootMessageId: "root",
        conversationId: "group-1",
        data: { attachments: [{ id: "file-0", name: "shot.png" }] },
      } as never,
      { id: "group-1" } as never,
    );
    await until(() => replies.length === 1);
    expect(replies[0]?.files).toBe(0);
    expect(replies[0]?.pieces).toEqual(["here"]);
    expect(warnings.some((line) => line.includes("cannot take a file"))).toBe(
      true,
    );
    service.stop();
  });

  it("aborts Telegram getUpdates on either the per-poll signal or session.close()", async () => {
    const channelSignal = new AbortController();
    const calls: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith("/getMe")) {
          return Response.json({ ok: true, result: { id: 42 } });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        });
      });
    try {
      const session = await openTelegram(
        {
          id: "ch-tg",
          platform: "telegram",
          name: "Bot",
          conversationId: "",
          agentId: "ada",
          token: "tg-token",
          appKey: null,
          allowedSenders: [],
          mirror: false,
          enabled: true,
          status: "connecting",
          lastError: null,
          lastMessageAt: null,
          droppedCount: 0,
          cursor: null,
          createdAt: 1,
          updatedAt: 1,
        },
        channelSignal.signal,
      );
      const pollAbort = new AbortController();
      const firstPoll = session.poll(null, pollAbort.signal);
      pollAbort.abort();
      await expect(
        Promise.race([
          firstPoll,
          new Promise((_resolve, reject) => {
            setTimeout(() => {
              reject(new Error("poll ignored per-call signal"));
            }, 150);
          }),
        ]),
      ).rejects.toThrow(/aborted/iu);

      const secondPoll = session.poll("10", new AbortController().signal);
      session.close();
      await expect(
        Promise.race([
          secondPoll,
          new Promise((_resolve, reject) => {
            setTimeout(() => {
              reject(new Error("poll ignored session.close"));
            }, 150);
          }),
        ]),
      ).rejects.toThrow(/aborted/iu);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

function once(inbound: Inbound[]): ChannelSession {
  let waiting: (() => void) | undefined;
  return {
    poll: (_cursor, signal) =>
      new Promise((resolve, reject) => {
        if (inbound.length > 0) {
          const messages = inbound.splice(0, inbound.length);
          resolve({ messages, cursor: messages.at(-1)?.cursor ?? "" });
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            reject(new DOMException("aborted", "AbortError"));
          },
          { once: true },
        );
        waiting = () => {
          resolve({ messages: [], cursor: "" });
        };
      }),
    close() {
      waiting?.();
    },
  };
}

function until(ready: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const look = (): void => {
      if (ready()) {
        resolve();
      } else if (Date.now() - started > 1000) {
        reject(new Error(messageOf("timed out")));
      } else {
        setTimeout(look, 10);
      }
    };
    look();
  });
}
