/**
 * A pushing channel's wait must not leak abort listeners, on its poll and on the socket it
 * opens; Slack's HTTP 200 failures must surface, and a Discord invalid session must reconnect
 * instead of retiring the token.
 */
import { expectPresent } from "../../../test/expect-present";
import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

/**
 * A platform's socket, as the host sees it. It speaks as Discord's gateway: greeted, it says
 * READY to what is sent. What Slack's and DingTalk's handlers make of those frames is nothing.
 */
const sockets: FakeSocket[] = [];

class FakeSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeSocket.CONNECTING;
  /** How much the host has sent on it. */
  sends = 0;
  constructor(_url: string) {
    super();
    sockets.push(this);
  }
  /** What Discord's gateway says first: the heartbeat it wants. */
  hello(): void {
    queueMicrotask(() => {
      this.deliver({ op: 10, d: { heartbeat_interval: 60_000 } });
    });
  }
  send(_data: string) {
    this.sends += 1;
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
  /** A connection event that carries nothing. */
  fire(type: "open" | "close" | "error"): void {
    this.dispatchEvent(new Event(type));
  }
}

beforeEach(() => {
  sockets.length = 0;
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
      sendSlack(
        channel("slack"),
        {
          replyTo: "D1",
          pieces: [{ source: "hi", body: "hi" }],
          files: [],
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      name: "ChannelError",
      message: "Slack refused the call: channel_not_found",
    });
    // The send's signal was its own; what the open asks with is the one it was given.
    seen.length = 0;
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
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const pending = openSlack(channel("slack"), controller.signal);
    controller.abort();
    // Called off, and said as that: not a platform that could not be reached.
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("Discord's gateway", () => {
  it("reconnects on an invalid session and aborts the gateway request", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const controller = new AbortController();
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      expect(init.signal).toBe(controller.signal);
      return Response.json({ url: "wss://gateway.example" });
    });
    const pending = openDiscord(channel("discord"), controller.signal);
    await until(() => sockets.length === 1);
    expectPresent(sockets[0]).hello();
    const session = await pending;
    expectPresent(sockets[0]).deliver({ op: 9, d: false });
    await expect(session.poll("", controller.signal)).rejects.toMatchObject({
      name: "ChannelError",
      message: "Discord's session was invalidated",
    });
    session.close();
  });

  it("keeps one heartbeat a socket, and none once the socket is closed", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("WebSocket", FakeSocket);
      vi.stubGlobal("fetch", async () =>
        Response.json({ url: "wss://gateway.example" }),
      );
      const controller = new AbortController();
      const pending = openDiscord(channel("discord"), controller.signal);
      await until(() => sockets.length === 1);
      expectPresent(sockets[0]).hello();
      const session = await pending;
      // Greeted a second time, the heartbeat it asks for takes the first one's place.
      expectPresent(sockets[0]).hello();
      // Each greeting is answered, so the second has been had once two were sent.
      await until(() => expectPresent(sockets[0]).sends === 2);
      expect(vi.getTimerCount()).toBe(1);
      session.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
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
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const pending = openDingtalk(channel("dingtalk"), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(seen?.aborted).toBe(true);
  });
});

describe("the abort listener a socket leaves on the channel's signal", () => {
  // The channel's signal lives as long as the channel, and the loop retries on it: a listener
  // left behind by a socket that is done piles up, one a retry.
  const platforms = {
    discord: {
      open: openDiscord,
      answer: (_url: string): unknown => ({ url: "wss://gateway.example" }),
    },
    slack: {
      open: openSlack,
      answer: (url: string): unknown =>
        url.includes("connections.open")
          ? { ok: true, url: "wss://slack.example" }
          : { ok: true, user_id: "U1", team_id: "T1" },
    },
    dingtalk: {
      open: openDingtalk,
      answer: (_url: string): unknown => ({
        endpoint: "wss://dingtalk.example",
        ticket: "ticket",
      }),
    },
  } as const;
  const listen = (name: keyof typeof platforms): AbortController => {
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async (url: string) =>
      Response.json(platforms[name].answer(url)),
    );
    return new AbortController();
  };

  it.each(Object.keys(platforms) as (keyof typeof platforms)[])(
    "is taken off when the %s socket fails before it is open",
    async (name) => {
      const controller = listen(name);
      const pending = platforms[name].open(channel(name), controller.signal);
      await until(() => sockets.length === 1);
      expectPresent(sockets[0]).fire("close");
      await expect(pending).rejects.toBeInstanceOf(ChannelError);
      expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    },
  );

  it.each(Object.keys(platforms) as (keyof typeof platforms)[])(
    "is taken off when the %s socket closes after it was open",
    async (name) => {
      const controller = listen(name);
      const pending = platforms[name].open(channel(name), controller.signal);
      await until(() => sockets.length === 1);
      // What opens each one: Discord's gateway once greeted (it says READY to what is sent),
      // and the others' sockets saying they are open.
      if (name === "discord") {
        expectPresent(sockets[0]).hello();
      } else {
        expectPresent(sockets[0]).fire("open");
      }
      const session = await pending;
      expect(getEventListeners(controller.signal, "abort").length).toBe(1);
      expectPresent(sockets[0]).fire("close");
      await expect(session.poll("", controller.signal)).rejects.toBeInstanceOf(
        ChannelError,
      );
      expect(getEventListeners(controller.signal, "abort")).toEqual([]);
    },
  );
});

/** Waits by microtasks alone: nothing here needs a timer. */
function until(ready: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const look = (left: number): void => {
      if (ready()) {
        resolve();
      } else if (left === 0) {
        reject(new Error("it did not happen"));
      } else {
        void Promise.resolve().then(() => {
          look(left - 1);
        });
      }
    };
    look(2000);
  });
}
