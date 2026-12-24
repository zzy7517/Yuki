import type {
  ConversationInfo,
  ConversationSummary,
  MemberView,
  MessageView,
  TimelineSection,
} from "@yuki/client-contracts";
import { mount, signal, View } from "nsh";
import { expect, test } from "nsh/test";
import {
  activateKeepAliveSlot,
  ChatActive,
  chatViewMemorySize,
  chatViewScope,
  clearChatViewMemory,
  DESKTOP_CHAT_KEEP_ALIVE_LIMIT,
  EMPTY_KEEP_ALIVE_POOL,
  evictKeepAliveSlot,
  getChatScrollMemory,
  getProcessFolds,
  keepAliveLimitFor,
  MAX_VIEW_MEMORY_CHATS,
  PHONE_CHAT_KEEP_ALIVE_LIMIT,
  pruneKeepAliveSlots,
  resizeKeepAlivePool,
  setChatScrollMemory,
  setProcessFold,
  TABLET_CHAT_KEEP_ALIVE_LIMIT,
} from "../src/pages/chat/chat-view-memory";
import { createConversationState } from "../src/pages/chat/conversation-state";
import { createHost, Host } from "../src/services/host";

function makeMessage(
  conversationId: string,
  id: string,
  seq: number,
  overrides: Partial<MessageView> = {},
): MessageView {
  return {
    id,
    conversationId,
    seq,
    kind: "message",
    author: "agent",
    agentId: "ada",
    text: `reply ${seq}`,
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: {},
    createdAt: 1000 + seq,
    updatedAt: 1000 + seq,
    ...overrides,
  };
}

function makeInfo(id: string): ConversationInfo {
  return {
    id,
    projectId: "proj-1",
    name: id,
    kind: "group",
    goal: "",
    decided: "",
    archived: false,
    stewardId: "ada",
    lastSeq: 1,
    readSeq: 0,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeSummary(id: string, unread: number): ConversationSummary {
  return {
    id,
    projectId: "proj-1",
    kind: "group",
    name: id,
    archived: false,
    stewardId: "ada",
    participants: [
      { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
    ],
    lastSeq: 1,
    readSeq: 0,
    unread,
    preview: "",
    lastMessageAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

test("keep-alive pool enforces desktop/tablet/phone caps, evicts LRU, and preserves stable DOM order", () => {
  expect(keepAliveLimitFor("desktop")).toBe(DESKTOP_CHAT_KEEP_ALIVE_LIMIT);
  expect(keepAliveLimitFor("tablet")).toBe(TABLET_CHAT_KEEP_ALIVE_LIMIT);
  expect(keepAliveLimitFor("phone")).toBe(PHONE_CHAT_KEEP_ALIVE_LIMIT);

  let pool = EMPTY_KEEP_ALIVE_POOL;
  pool = activateKeepAliveSlot(pool, "c1", 4);
  pool = activateKeepAliveSlot(pool, "c2", 4);
  pool = activateKeepAliveSlot(pool, "c3", 4);
  pool = activateKeepAliveSlot(pool, "c4", 4);
  expect(pool.slots).toEqual(["c1", "c2", "c3", "c4"]);

  // Re-activating c1 refreshes recency WITHOUT reordering slots (preserves DOM scrollTop).
  const slotsRefBefore = pool.slots;
  pool = activateKeepAliveSlot(pool, "c1", 4);
  expect(pool.slots).toBe(slotsRefBefore);
  expect(pool.recency).toEqual(["c2", "c3", "c4", "c1"]);

  // Adding c5 evicts least-recently-used c2 while keeping c1, c3, c4 in stable order.
  pool = activateKeepAliveSlot(pool, "c5", 4);
  expect(pool.slots).toEqual(["c1", "c3", "c4", "c5"]);
  expect(pool.slots.length).toBe(4);

  // Resizing to phone cap (1) keeps only the active/pinned conversation.
  const phonePool = resizeKeepAlivePool(pool, 1, "c5");
  expect(phonePool.slots).toEqual(["c5"]);

  // Explicit eviction and pruning drop archived/missing chats cleanly.
  const afterEvict = evictKeepAliveSlot(pool, "c3");
  expect(afterEvict.slots).toEqual(["c1", "c4", "c5"]);
  const afterPrune = pruneKeepAliveSlots(afterEvict, (id) => id !== "c4");
  expect(afterPrune.slots).toEqual(["c1", "c5"]);
});

test("chat-view-memory remembers scroll anchors and process folds per host scope under a bounded LRU", () => {
  clearChatViewMemory();
  const scopeA = chatViewScope("https://host-a.invalid", "chat-1");
  const scopeB = chatViewScope("https://host-b.invalid", "chat-1");

  setChatScrollMemory(scopeA, { atEnd: false, anchorId: "m12", offset: 48 });
  setProcessFold(scopeA, "m12", 0, true);
  setProcessFold(scopeA, "m12", 2, false);

  expect(getChatScrollMemory(scopeA)).toEqual({
    atEnd: false,
    anchorId: "m12",
    offset: 48,
  });
  expect(getProcessFolds(scopeA, "m12")).toEqual({ 0: true, 2: false });
  // Isolated by host origin.
  expect(getChatScrollMemory(scopeB)).toBeUndefined();
  expect(getProcessFolds(scopeB, "m12")).toBeUndefined();

  // Returning to bottom clears saved anchor.
  setChatScrollMemory(scopeA, { atEnd: true });
  expect(getChatScrollMemory(scopeA)).toEqual({ atEnd: true });

  // Bounded LRU evicts oldest chats once exceeding MAX_VIEW_MEMORY_CHATS.
  for (let i = 0; i < MAX_VIEW_MEMORY_CHATS + 10; i++) {
    setChatScrollMemory(chatViewScope("https://host-a.invalid", `lru-${i}`), {
      atEnd: false,
      anchorId: `row-${i}`,
      offset: i,
    });
  }
  expect(chatViewMemorySize()).toBe(MAX_VIEW_MEMORY_CHATS);
  expect(
    getChatScrollMemory(chatViewScope("https://host-a.invalid", "lru-0")),
  ).toBeUndefined();
  expect(
    getChatScrollMemory(
      chatViewScope(
        "https://host-a.invalid",
        `lru-${MAX_VIEW_MEMORY_CHATS + 9}`,
      ),
    ),
  ).toEqual({
    atEnd: false,
    anchorId: `row-${MAX_VIEW_MEMORY_CHATS + 9}`,
    offset: MAX_VIEW_MEMORY_CHATS + 9,
  });

  clearChatViewMemory();
});

test("frozen keep-alive conversation skips marking incoming messages read until reactivated, and restores view memory position", () => {
  clearChatViewMemory();
  const origin = "https://keep-alive-freeze.invalid";
  setChatScrollMemory(chatViewScope(origin, "conv-restored"), {
    atEnd: false,
    anchorId: "m4",
    offset: 36,
  });

  const readCalls: Array<{ conversationId: string; seq: number }> = [];
  const slotActive = signal(false);
  let frozenState!: ReturnType<typeof createConversationState>;
  let restoredState!: ReturnType<typeof createConversationState>;

  const dispose = mount(() => {
    const host = createHost();
    host.address.set({ origin });
    const members: MemberView[] = [
      { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
    ];
    const timeline: TimelineSection = {
      messages: [makeMessage("conv-hidden", "m1", 1)],
      hasMore: false,
      held: [],
    };
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: ["conversations.read", "conversations.history"],
      targets: {
        ...s.targets,
        conversations: {
          version: 1,
          revisions: { list: "1" },
          sections: {
            list: [
              makeSummary("conv-hidden", 1),
              makeSummary("conv-restored", 0),
            ],
          },
        },
        "conversations.conv-hidden": {
          version: 1,
          revisions: { info: "1", members: "1", timeline: "1" },
          sections: { info: makeInfo("conv-hidden"), members, timeline },
        },
        "conversations.conv-restored": {
          version: 1,
          revisions: { info: "1", members: "1", timeline: "1" },
          sections: {
            info: makeInfo("conv-restored"),
            members,
            timeline: {
              messages: [makeMessage("conv-restored", "m4", 4)],
              hasMore: false,
              held: [],
            },
          },
        },
      },
    }));

    const originalCall = host.call.bind(host);
    host.call = (async (
      domain: string,
      op: string,
      params: Record<string, unknown>,
    ) => {
      if (domain === "conversations" && op === "read") {
        readCalls.push({
          conversationId: String(params.conversationId),
          seq: Number(params.seq),
        });
        return {};
      }
      return originalCall(domain as never, op as never, params as never);
    }) as typeof host.call;

    function HiddenSlot() {
      frozenState = createConversationState({ id: "conv-hidden" });
      return <View />;
    }

    function RestoredSlot() {
      restoredState = createConversationState({ id: "conv-restored" });
      return <View />;
    }

    return (
      <Host.Provider value={host}>
        <ChatActive.Provider value={slotActive}>
          <HiddenSlot />
        </ChatActive.Provider>
        <RestoredSlot />
      </Host.Provider>
    );
  });

  try {
    // Reopening a conversation restores its scroll anchor synchronously from chat-view-memory.
    expect(restoredState.restore()).toEqual({ id: "m4", offset: 36 });

    // Frozen keep-alive slot at bottom must NOT mark incoming messages read while hidden.
    expect(frozenState.atEnd()).toBe(true);
    expect(readCalls).toEqual([]);

    // Activating the keep-alive slot immediately allows read receipt for the active chat.
    slotActive.set(true);
    expect(readCalls).toEqual([{ conversationId: "conv-hidden", seq: 1 }]);
  } finally {
    dispose();
    clearChatViewMemory();
  }
});
