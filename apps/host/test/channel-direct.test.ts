import { sqlNumber } from "@yuki/host-core/store";
import { expectPresent } from "../../../test/expect-present";
import { afterEach, assert, expect, it, vi } from "vitest";
import {
  CHANNEL_PLATFORMS,
  type ChannelView,
  type ChannelResults,
  type AgentView,
} from "@yuki/client-contracts";
import { connect } from "./client";
import {
  gated,
  registryOf,
  refused,
  runtimeOf,
  section,
  until,
  World,
} from "./world";
import { fakePlatform as fake } from "./channel-fake";
afterEach(() => {
  vi.restoreAllMocks();
});

const list = (world: World) =>
  section<ChannelView[]>(world.client, "channels", "list") ?? [];
it.each(CHANNEL_PLATFORMS)(
  "pairs %s without groups, isolates senders and accounts, rejects replay and reports delivery errors",
  async (platform) => {
    const bot = fake(platform);
    const prompts: string[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          prompts.push(turn.input);
          turn.say("received");
        }),
      ),
    });
    try {
      const agent = await world.agent("Ada");
      await world.call("agents", "setDefault", { agentId: agent.id });
      await world.follow("channels");
      const add = async (name: string) =>
        (
          await world.call<ChannelResults["add"]>("channels", "add", {
            name,
            platform,
            agentId: agent.id,
            token: `private-token-${name}`,
            appKey: `private-key-${name}`,
            allowedSenders: [],
            enabled: true,
          })
        ).channel.id;
      const first = await add("first");
      const row = () => list(world).find((one) => one.id === first);
      await until(() => row()?.status === "connected", "connected");
      const rejected = await world.call<ChannelResults["pair"]>(
        "channels",
        "pair",
        { channelId: first },
      );
      assert.isDefined(rejected.channel.pairing);
      const request = {
        channelId: first,
        code: rejected.channel.pairing.code,
        senderId: "B",
      };
      bot.emit(first, "B", "denied", request.code);
      await until(() => row()?.pairing?.senderId === "B", "claim to deny");
      await world.call("channels", "rejectPair", request);
      await until(() => !row()?.pairing, "request withdrawn");
      expect(row()?.allowedSenders).toEqual([]);
      await refused(world.call("channels", "confirmPair", request), "expired");
      await refused(world.call("channels", "rejectPair", request), "expired");
      const { channel } = await world.call<ChannelResults["pair"]>(
        "channels",
        "pair",
        { channelId: first },
      );
      const code = expectPresent(channel.pairing).code;
      bot.emit(first, "A", "0", "untrusted");
      bot.emit(first, "A", "1", code);
      await until(() => row()?.pairing?.senderId === "A", "claim");
      expect(world.conversations()).toHaveLength(0);
      expect(prompts).toEqual([]);
      const confirmation = { channelId: first, code, senderId: "A" };
      await refused(
        world.call("channels", "confirmPair", {
          ...confirmation,
          senderId: "B",
        }),
        "expired",
      );
      await world.call("channels", "confirmPair", confirmation);
      await refused(
        world.call("channels", "confirmPair", confirmation),
        "expired",
      );
      bot.emit(first, "A", "0", "untrusted");
      bot.emit(first, "A", "2", "first-secret");
      await until(() => Boolean(row()?.lastReplyAt), "sent");
      const chat = expectPresent(
        expectPresent(expectPresent(row()).chats)[0],
      ).conversationId;
      expect(
        world.conversations().find((item) => item.id === chat),
      ).toMatchObject({ projectId: agent.homeProjectId, stewardId: agent.id });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toContain("untrusted");
      await world.call("channels", "update", {
        channelId: first,
        allowedSenders: ["A", "B"],
      });
      await until(() => row()?.status === "connected", "reconnected");
      bot.emit(first, "A", "2", "first-secret");
      bot.emit(first, "A", "3", "continue");
      await until(() => bot.replies.length === 2, "follow-up");
      bot.emit(first, "B", "2", "other sender");
      await until(() => bot.replies.length === 3, "second sender");
      expect(row()?.chats).toHaveLength(2);
      expect(prompts[2]).not.toContain("first-secret");
      const second = await add("second");
      await world.call("channels", "update", {
        channelId: second,
        allowedSenders: ["A"],
      });
      bot.emit(second, "A", "2", "other account");
      await until(
        () =>
          bot.replies.length === 4 &&
          Boolean(list(world).find((a) => a.id === second)?.lastReplyAt),
        "other account",
      );
      expect(
        new Set(
          list(world).flatMap((one) =>
            expectPresent(one.chats).map((c) => c.conversationId),
          ),
        ).size,
      ).toBe(3);
      expect(bot.replies).toEqual([
        `${first}/dm-A`,
        `${first}/dm-A`,
        `${first}/dm-B`,
        `${second}/dm-A`,
      ]);
      bot.fail();
      bot.emit(first, "A", "4", "fail");
      await until(() => (row()?.replyError ?? "") !== "", "reply error");
      expect(row()?.status).toBe("connected");
      expect(JSON.stringify([world.logs, list(world)])).not.toContain(
        "private-",
      );
      expect(prompts).toHaveLength(5);
      await world.follow(`conversations.${chat}`);
      expect(JSON.stringify(world.timeline(chat))).not.toContain("dm-A");
      expect(
        world.timeline(chat).filter((m) => m.author === "user"),
      ).toHaveLength(3);
    } finally {
      await world.stop();
    }
  },
);

it("syncs the default, keeps the account on the old agent and replays that chat after switching runtimes", async () => {
  const bot = fake("telegram");
  const gate = gated();
  const prompts: string[] = [];
  const runtimes = registryOf(
    runtimeOf("claude", gate.turn),
    runtimeOf("codex", (turn) => {
      prompts.push(turn.input);
      turn.say("continued");
    }),
  );
  let world = await World.start({ runtimes });
  const peer = connect(`${world.host.url.replace("http:", "ws:")}/ws`);
  try {
    await peer.greeted;
    peer.wire.subscribe("agents");
    const ada = await world.agent("Ada");
    const lin = await world.agent("Lin");
    const agentId = ada.id;
    await world.call("agents", "update", {
      agentId,
      model: "claude:example",
      instructions: "stay concise",
    });
    await world.call("agents", "setDefault", { agentId });
    await until(
      () =>
        section<AgentView[]>(peer, "agents", "list")?.find(
          (one) => one.id === agentId,
        )?.isDefault === true,
      "second client",
    );
    await world.follow("channels");
    const { channel } = await world.call<ChannelResults["add"]>(
      "channels",
      "add",
      {
        name: "Desk",
        platform: "telegram",
        token: "fake",
        agentId,
        allowedSenders: ["9"],
        enabled: true,
      },
    );
    await peer.wire.call("agents", "setDefault", { agentId: lin.id });
    bot.emit(channel.id, "9", "1", "remember pine");
    await until(
      () =>
        world
          .agents()
          .some((one) => one.id === agentId && one.status === "working"),
      "busy agent",
    );
    await refused(
      world.call("agents", "update", { agentId, runtime: "codex" }),
      "busy",
    );
    gate.release();
    await until(() => bot.replies.length === 1, "first reply");
    const chat = expectPresent(
      expectPresent(expectPresent(list(world)[0]).chats)[0],
    ).conversationId;
    await world.call("agents", "update", { agentId, runtime: "codex" });
    await until(
      () =>
        world
          .agents()
          .some((one) => one.id === agentId && one.runtime === "codex"),
      "switch",
    );
    expect(world.agents().find((a) => a.id === agentId)).toMatchObject({
      instructions: "stay concise",
      model: null,
    });
    peer.close();
    await world.halt();
    world = await World.start({ runtimes, dataDir: world.dataDir });
    await world.follow("channels");
    expect(world.agents().find((one) => one.isDefault)?.id).toBe(lin.id);
    expect(list(world)[0]?.agentId).toBe(ada.id);
    bot.emit(channel.id, "9", "2", "continue here");
    await until(() => bot.replies.length === 2, "reply after restart");
    expect(prompts[0]).toContain("remember pine");
    expect(list(world)[0]?.chats?.[0]?.conversationId).toBe(chat);
    await world.call("agents", "setDefault", { agentId: null });
    await until(
      () => world.agents().every((one) => one.isDefault !== true),
      "clear",
    );
  } finally {
    gate.release();
    peer.close();
    await world.stop();
  }
});

it("rejects a replacement bot, repairs a lost binding explicitly and never mirrors local follow-ups", async () => {
  const bot = fake("telegram");
  const gate = gated();
  const world = await World.start({
    runtimes: registryOf(runtimeOf("claude", gate.turn)),
  });
  try {
    const ada = await world.agent("Ada");
    const lin = await world.agent("Lin");
    await world.call("agents", "setDefault", { agentId: ada.id });
    await world.follow("channels");
    const { channel } = await world.call<ChannelResults["add"]>(
      "channels",
      "add",
      {
        name: "Desk",
        platform: "telegram",
        token: "first",
        agentId: ada.id,
        allowedSenders: ["9"],
        enabled: true,
      },
    );
    const channelId = channel.id;
    const row = () => list(world)[0];
    bot.emit(channelId, "9", "1", "question");
    await until(
      () => world.agents().some((a) => a.status === "working"),
      "DM being answered",
    );
    const chat = expectPresent(
      expectPresent(expectPresent(row()).chats)[0],
    ).conversationId;
    await world.follow(`conversations.${chat}`);
    const follow = await world.send({
      conversationId: chat,
      text: "local only",
    });
    gate.release();
    await world.settled(chat, expectPresent(follow.replies[0]).id, "done");
    expect(bot.replies).toHaveLength(1);
    await world.call("channels", "update", { channelId, token: "different" });
    await until(() => row()?.status === "needs_reauth", "refuse another bot");
    await world.call("channels", "update", { channelId, token: "first" });
    await until(() => row()?.status === "connected", "credentials restored");
    await refused(
      world.call("agents", "delete", { agentId: ada.id }),
      "agent_in_use",
    );
    expect(row()?.status).toBe("connected");
    expect(world.agents().find((a) => a.isDefault)?.id).toBe(ada.id);
    await world.call("agents", "setDefault", { agentId: lin.id });
    expect(row()?.agentId).toBe(ada.id);
    await world.call("channels", "update", { channelId, agentId: lin.id });
    bot.emit(channelId, "9", "2", "start fresh");
    await until(() => bot.replies.length === 2, "repaired");
    await until(
      () => row()?.agentId === lin.id && Boolean(row()?.chats?.length),
      "new conversation",
    );
    expect(row()?.chats?.[0]?.conversationId).not.toBe(chat);
  } finally {
    gate.release();
    await world.stop();
  }
});

it("expires an unconfirmed claim and keeps authorization and deduplication through a dropped socket", async () => {
  const bot = fake("discord");
  let now = Date.now();
  const world = await World.start({
    now: () => now,
    runtimes: registryOf(
      runtimeOf("claude", (turn) => {
        turn.say("ok");
      }),
    ),
  });
  try {
    const { id: agentId } = await world.agent("Ada");
    await world.call("agents", "setDefault", { agentId });
    await world.follow("channels");
    const {
      channel: { id: channelId },
    } = await world.call<ChannelResults["add"]>("channels", "add", {
      agentId,
      name: "Desk",
      platform: "discord",
      token: "bot",
      allowedSenders: ["9"],
      enabled: true,
    });
    const row = () => list(world)[0];
    await until(() => row()?.status === "connected", "connected");
    const { channel } = await world.call<ChannelResults["pair"]>(
      "channels",
      "pair",
      { channelId },
    );
    const code = expectPresent(channel.pairing).code;
    bot.emit(channelId, "new", "1", code);
    await until(() => (row()?.pairing?.senderId ?? "") !== "", "claim");
    now += 16 * 60 * 1000;
    await refused(
      world.call("channels", "rejectPair", {
        channelId,
        senderId: "new",
        code,
      }),
      "expired",
    );
    await refused(
      world.call("channels", "confirmPair", {
        channelId,
        senderId: "new",
        code,
      }),
      "expired",
    );
    bot.emit(channelId, "new", "2", "should be ignored");
    bot.emit(channelId, "9", "3", "test");
    await until(() => bot.replies.length === 1, "reply");
    bot.disconnect(channelId);
    await until(() => row()?.status === "error", "offline");
    await world.call("channels", "setEnabled", { channelId, enabled: true });
    await until(() => row()?.status === "connected", "reconnect");
    bot.emit(channelId, "9", "3", "test");
    bot.emit(channelId, "9", "4", "again");
    await until(() => bot.replies.length === 2, "follow-up");
    expect(row()?.allowedSenders).toEqual(["9"]);
    expect(row()?.chats).toHaveLength(1);
    expect(
      world.host.store.readValue(
        sqlNumber,
        "SELECT count(*) FROM message WHERE author='user'",
      ),
    ).toBe(2);
  } finally {
    await world.stop();
  }
});
