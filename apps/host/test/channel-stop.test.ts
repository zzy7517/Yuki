/*
 * A request on its way to a platform (a reply being sent, a file being pulled, typing being
 * shown) is called off the moment the channel is stopped: the switch turned off, the account
 * taken away, or the host stopping for a restart. Until then it has all the time it ever had,
 * and an account edited while it is on goes on with what is on its way. A request called off is
 * no failure to answer: the platform was not asked to the end.
 */
import { expectPresent } from "../../../test/expect-present";
import type { ChannelSession } from "../src/channels/telegram";
import { ChannelService } from "../src/channels/service";
import { ChannelsStore } from "../src/channels/store";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.restoreAllMocks());

/**
 * A platform that answers nothing until it is called off, as a dead network answers nothing:
 * each request's signal is kept, and one given none never settles.
 */
function slowPlatform(): AbortSignal[] {
  const signals: AbortSignal[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal === undefined || signal === null) {
          return;
        }
        signals.push(signal);
        signal.addEventListener(
          "abort",
          () => {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error("Aborted"),
            );
          },
          {
            once: true,
          },
        );
      }),
  );
  return signals;
}

/** A channel on, with a reply of the agent's ready to go back to the person it answers. */
function world() {
  const db = openDatabase(":memory:");
  applyMigrations(
    db,
    loadMigrations(new URL("../src/migrations/", import.meta.url).pathname),
  );
  const warnings: string[] = [];
  const signals = slowPlatform();
  const store = new ChannelsStore(new Store(db), () => 1_700_000_000_000);
  let id = "";
  const session: ChannelSession = {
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
      conversation: () => ({ id: "group-1", archived: false }) as never,
      message: (at) =>
        at === "root"
          ? ({
              id: "root",
              conversationId: "group-1",
              data: {
                channel: {
                  channelId: id,
                  platform: "telegram",
                  senderId: "9",
                  senderName: "Ada",
                  replyTo: "9",
                  messageId: "42",
                },
              },
            } as never)
          : undefined,
      send: async () => ({ message: { id: "root" } as never }),
    },
    warn: (message) => {
      warnings.push(message);
    },
    changed: () => undefined,
    // The platform's own ways of sending, with its answers replaced by `slowPlatform`'s.
    open: () => session,
  });
  id = service.add({
    platform: "telegram",
    name: "Ada's bot",
    conversationId: "group-1",
    token: "t",
    allowedSenders: ["9"],
    enabled: true,
    mirror: true,
  }).id;
  const answer = (): void => {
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
  };
  return { db, service, signals, warnings, answer, id: () => id };
}

function until(ready: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const look = (): void => {
      if (ready()) {
        resolve();
      } else if (Date.now() - started > 1000) {
        reject(new Error("timed out"));
      } else {
        setTimeout(look, 10);
      }
    };
    look();
  });
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

it("a reply still on its way when the host stops is called off at once, and is no failure to answer", async () => {
  const { db, service, signals, warnings, answer } = world();
  // On its way: the request was given something by which it can be called off.
  answer();
  await until(() => signals.length === 1);
  expect(expectPresent(signals[0]).aborted).toBe(false);
  service.stop();
  await until(() => expectPresent(signals[0]).aborted);
  // The platform was not asked to the end, so nothing is said of it not answering.
  await pause(50);
  expect(warnings).toEqual([]);
  expect(service.list()[0]).toMatchObject({ lastError: null });
  db.close();
});

it("is called off when the channel is switched off or taken away, and not while it is only edited", async () => {
  const { db, service, signals, warnings, answer, id } = world();
  answer();
  await until(() => signals.length === 1);
  // Edited while on: what is on its way goes on.
  service.update({ channelId: id(), name: "Ada's other bot" });
  await pause(50);
  expect(expectPresent(signals[0]).aborted).toBe(false);
  service.update({ channelId: id(), enabled: false });
  await until(() => expectPresent(signals[0]).aborted);
  // On again: a new request, with a new lease; taken away, it is called off too.
  service.update({ channelId: id(), enabled: true });
  await pause(20);
  answer();
  await until(() => signals.length === 2);
  service.remove(id());
  await until(() => expectPresent(signals[1]).aborted);
  await pause(50);
  expect(warnings).toEqual([]);
  expect(service.list()).toEqual([]);
  db.close();
});
