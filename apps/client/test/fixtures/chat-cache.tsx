import type { ConversationSummary, MessageView } from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { createChatCache } from "../../src/services/chat-cache";

const origin = "https://chat.invalid";
const row: ConversationSummary = {
  id: "room",
  name: "Release",
  kind: "group",
  projectId: "code",
  participants: [],
  lastSeq: 3,
  readSeq: 2,
  unread: 1,
  archived: false,
  preview: "Preview",
  createdAt: 0,
  updatedAt: 1,
  stewardId: null,
  lastMessageAt: 1,
};

function message(id: string): MessageView {
  return {
    conversationId: id,
    id: `m-${id}`,
    text: `Text ${id}`,
    kind: "message",
    seq: 3,
    thinking: "",
    data: {},
    mentions: [],
    createdAt: 0,
    updatedAt: 1,
    author: "user",
    status: "done",
    agentId: null,
    replyToId: null,
    rootMessageId: null,
    revision: 1,
  };
}

function Fixture() {
  const result = signal("Loading");
  const scenario = UrlScheme.url()?.replace("yuki://cache/", "");
  const token =
    scenario?.startsWith("paired") === true
      ? "device-one"
      : scenario === "other"
        ? "device-two"
        : undefined;
  const cache = createChatCache({ origin, token });
  async function start() {
    await cache.load();
    if (cache.read("room") || cache.list()) {
      throw new Error("unverified cache");
    }
    cache.identify(scenario === "different" ? "machine-2" : "machine-1");
    if (
      scenario === "write" ||
      scenario === "paired-write" ||
      scenario === "oversized"
    ) {
      cache.rememberList([row]);
      for (const id of ["evicted", "two", "three", "four", "room"]) {
        cache.rememberTimeline(id, {
          messages: [
            scenario === "oversized" && id === "room"
              ? { ...message(id), text: "a".repeat(1_000_000) }
              : message(id),
          ],
          held: [message("pending")],
          hasMore: true,
        });
      }
      cache.rememberPosition("room", { id: "m-room", offset: 55 });
      await cache.flush();
      result.set("Saved");
      return;
    }
    const chat = cache.read("room");
    if (
      cache.read("evicted") ||
      (chat?.timeline?.held.length !== undefined &&
        Boolean(chat?.timeline?.held.length))
    ) {
      throw new Error("stale rows");
    }
    result.set(
      chat
        ? [
            cache.list()?.[0]?.name,
            chat.timeline?.messages[0]?.text,
            chat.position?.offset,
          ].join(" / ")
        : "No preview",
    );
  }
  void start();
  return (
    <View>
      <Text>{result()}</Text>
    </View>
  );
}
mount(Fixture);
