/**
 * A pushing channel's wait must not leak abort listeners, Slack's HTTP 200 failures must
 * surface, and a Discord invalid session must reconnect instead of retiring the token.
 */
import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDiscord } from "../src/channels/discord";
import { openDingtalk } from "../src/channels/dingtalk";
import {
  ChannelAuthError,
  ChannelError,
  type Inbound,
} from "../src/channels/parse";
import { openSlack, sendSlack } from "../src/channels/slack";
import { pushSession } from "../src/channels/socket";
import type { ChannelRecord } from "../src/channels/store";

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
    status: "disabled",
    lastError: null,
    lastMessageAt: null,
    droppedCount: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

const message = (id: string): Inbound => ({
  id,
  cursor: id,
  senderId: "9",
  senderName: "Ada",
  text: "hi",
  replyTo: "9",
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a pushing session's poll", () => {
  it("drops the abort listener when the wait ends", async () => {
    const controller = new AbortController();
    let emit: (frame: unknown) => void = () => {};
    const session = await pushSession(
      async (onFrame) => {
        emit = onFrame;
        return { close() {} };
      },
      (frame) => frame as Inbound,
      controller.signal,
    );
    for (let n = 0; n < 20; n++) {
      const pending = session.poll("", controller.signal);
      emit(message(String(n)));
      await pending;
    }
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    session.close();
  });

  it("drops the abort listener when the channel stops", async () => {
    const controller = new AbortController();
    const session = await pushSession(
      async () => ({ close() {} }),
      () => undefined,
      controller.signal,
    );
    const pending = session.poll("", controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    session.close();
  });
});

describe("Slack's Web API", () => {
  it("treats ok:false as a failure, and a bad token as auth", async () => {
    const seen: AbortSignal[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (init.signal) {
        seen.push(init.signal);
      }
      const error = String(_url).includes("connections.open")
        ? "token_revoked"
        : "channel_not_found";
      return Response.json({ ok: false, error });
    });
    await expect(
      sendSlack(channel("slack"), {
        replyTo: "D1",
        pieces: [{ source: "hi", body: "hi" }],
        files: [],
      }),
    ).rejects.toMatchObject({
      name: "ChannelError",
      message: "Slack refused the call: channel_not_found",
    });
    const controller = new AbortController();
    await expect(
      openSlack(channel("slack"), controller.signal),
    ).rejects.toBeInstanceOf(ChannelAuthError);
    expect(seen).toEqual([controller.signal]);
  });

  it("stops opening the socket when the channel is disabled", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const pending = openSlack(channel("slack"), controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ChannelError);
  });
});

describe("Discord's gateway", () => {
  it("reconnects on an invalid session and aborts the gateway request", async () => {
    const sockets: FakeSocket[] = [];
    class FakeSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeSocket.CONNECTING;
      constructor(_url: string) {
        super();
        sockets.push(this);
        queueMicrotask(() =>
          this.deliver({ op: 10, d: { heartbeat_interval: 60_000 } }),
        );
      }
      send(_data: string) {
        this.deliver({ op: 0, t: "READY", d: { user: { id: "bot" } } });
      }
      close() {
        this.readyState = FakeSocket.CLOSED;
      }
      deliver(frame: unknown) {
        const event = new Event("message");
        Object.defineProperty(event, "data", {
          value: JSON.stringify(frame),
        });
        this.dispatchEvent(event);
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    const controller = new AbortController();
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      expect(init.signal).toBe(controller.signal);
      return Response.json({ url: "wss://gateway.example" });
    });
    const session = await openDiscord(channel("discord"), controller.signal);
    sockets[0]!.deliver({ op: 9, d: false });
    await expect(session.poll("", controller.signal)).rejects.toMatchObject({
      name: "ChannelError",
      message: "Discord's session was invalidated",
    });
    session.close();
  });
});

describe("DingTalk's stream", () => {
  it("aborts the open request when the channel stops", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          seen = init.signal ?? undefined;
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const pending = openDingtalk(channel("dingtalk"), controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ChannelError);
    expect(seen?.aborted).toBe(true);
  });
});
