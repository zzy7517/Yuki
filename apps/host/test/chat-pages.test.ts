import { expectPresent } from "../../../test/expect-present";
import type {
  ConversationSummary,
  HistoryResult,
} from "@yuki/client-contracts";
import { expect, it } from "vitest";
import { connect, section, until } from "./client";
import { CLAUDE, registryOf, World } from "./world";

it("keeps archived summaries off the initial connection and publishes both directions of a move", async () => {
  const world = await World.start({ runtimes: registryOf(CLAUDE) });
  try {
    const { conversation, agent } = await world.chat();
    const second = await world.agent("Bob");
    const group = await world.legacyGroup(conversation.projectId, [
      agent.id,
      second.id,
    ]);
    const move = (conversationId: string, archived: boolean) =>
      world.call("conversations", "update", { conversationId, archived });
    await move(conversation.id, true);
    await move(group.id, true);
    const counts = () =>
      section(world.client, "conversations", "archiveCounts");
    const archived = () =>
      section<ConversationSummary[]>(
        world.client,
        "archivedConversations",
        "list",
      );
    expect(counts()).toEqual({ chat: 1, group: 1 });
    expect(world.conversations()).toEqual([]);
    expect(archived()).toBeUndefined();
    const release = world.client.wire.subscribe("archivedConversations");
    await until(() => archived()?.length === 2, "archive opened");
    await move(group.id, false);
    expect(archived()?.map((row) => row.id)).toEqual([conversation.id]);
    expect(world.conversations().map((row) => row.id)).toEqual([group.id]);
    expect(counts()).toEqual({ chat: 1, group: 0 });
    release();
    const warm = connect(
      `${world.host.url.replace("http:", "ws:")}/ws?defer=conversations`,
    );
    try {
      await warm.greeted;
      expect(warm.state().targets.conversations).toBeUndefined();
      expect(warm.state().targets.archivedConversations).toBeUndefined();
      expect(warm.state().targets.machines).toBeDefined();
      warm.wire.subscribe("conversations");
      await until(
        () => !!warm.state().targets.conversations,
        "fresh list after preview",
      );
      expect(section(warm, "conversations", "list")).toEqual(
        world.conversations(),
      );
    } finally {
      warm.close();
    }
  } finally {
    await world.stop();
  }
});

it("pages long chats in either direction, including multibyte and oversized messages", async () => {
  const world = await World.start({ runtimes: registryOf(CLAUDE) });
  try {
    const { conversation } = await world.chat();
    const conversationId = conversation.id;
    const { engine, views } = world.host.product;
    const append = (text: string) =>
      engine.timeline.append({
        conversationId,
        author: "user",
        kind: "message",
        text,
      });
    const all = Array.from({ length: 93 }, (_, i) => append(String(i)));
    const page = (cursor: object) =>
      world.call<HistoryResult>("conversations", "history", {
        conversationId,
        ...cursor,
      });
    const newest = views.timeline(conversationId);
    expect(newest.messages).toEqual(all.slice(-40));
    expect(newest.hasMore).toBe(true);
    const anchor = expectPresent(all[7]);
    const middle = await page({ aroundMessageId: anchor.id, limit: 5 });
    expect(middle.messages).toEqual(all.slice(5, 10));
    expect(middle.hasNewer).toBe(true);
    expect(middle.hasMore).toBe(true);
    const forward = await page({
      afterSeq: expectPresent(middle.messages.at(-1)).seq,
      limit: 5,
    });
    expect(forward.messages).toEqual(all.slice(10, 15));
    expect(forward.hasNewer).toBe(true);
    const nextPage = await page({ afterSeq: expectPresent(all.at(-1)).seq });
    expect(nextPage.hasNewer).toBe(false);
    await expect(page({ afterSeq: 1, beforeSeq: 2 })).rejects.toThrow(
      /one history cursor/u,
    );
    const other = await world.chat("Other");
    const foreign = engine.timeline.append({
      conversationId: other.conversation.id,
      author: "user",
      kind: "message",
      text: "private",
    });
    expect((await page({ aroundMessageId: foreign.id })).messages).toEqual([]);
    const large = append("长".repeat(200_000));
    all.push(large, append("文".repeat(100_000)), append("字".repeat(100_000)));
    expect(views.timeline(conversationId).messages).toEqual(all.slice(-1));
    expect((await page({ aroundMessageId: large.id })).messages).toEqual([
      large,
    ]);
    expect((await page({ afterSeq: large.seq - 1 })).messages).toEqual([large]);
    const collected = [];
    let current = await page({});
    for (;;) {
      expect(current.messages.length).toBeGreaterThan(0);
      collected.unshift(...current.messages);
      if (!current.hasMore) {
        break;
      }
      current = await page({
        beforeSeq: expectPresent(current.messages[0]).seq,
      });
    }
    expect(collected).toEqual(all);
    // The prompt before the window and its reply must be reachable together.
    const prompt = append("question");
    const reply = engine.timeline.reply(
      conversationId,
      expectPresent(conversation.participants[0]).agentId,
      prompt,
    );
    for (let i = 0; i < 39; i++) {
      append("short");
    }
    const aligned = views.timeline(conversationId);
    expect(aligned.messages).toHaveLength(39);
    const prior = await page({
      beforeSeq: expectPresent(aligned.messages[0]).seq,
    });
    expect(prior.messages.slice(-2)).toEqual([prompt, reply]);
  } finally {
    await world.stop();
  }
});
