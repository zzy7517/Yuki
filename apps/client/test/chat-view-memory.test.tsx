import type {
  ConversationInfo,
  ConversationSummary,
  MemberView,
  MessageView,
} from "@yuki/client-contracts";
import { mount, View } from "nsh";
import { expect, test } from "nsh/test";
import {
  chatViewMemorySize,
  chatViewScope,
  clearChatViewMemory,
  forgetChatViewMemory,
  getChatScrollMemory,
  getProcessFolds,
  MAX_VIEW_MEMORY_CHATS,
  setChatScrollMemory,
  setProcessFold,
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

test("chat-view-memory remembers scroll anchors and process folds per host scope under a bounded LRU", () => {
  clearChatViewMemory();
  const scopeA = chatViewScope("https://host-a.invalid", "chat-1");
  const scopeB = chatViewScope("https://host-b.invalid", "chat-1");

  setChatScrollMemory(scopeA, { atEnd: false, anchorId: "m12", offset: 48 });
  setProcessFold(scopeA, "m12", [0], true);
  setProcessFold(scopeA, "m12", [2], false);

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

  // Forgetting a scope removes both scroll and fold memory.
  forgetChatViewMemory(scopeA);
  expect(getChatScrollMemory(scopeA)).toBeUndefined();
  expect(getProcessFolds(scopeA, "m12")).toBeUndefined();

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

test("reopening a conversation restores its scroll anchor synchronously from chat-view-memory", () => {
  clearChatViewMemory();
  const origin = "https://view-memory-restore.invalid";
  setChatScrollMemory(chatViewScope(origin, "conv-restored"), {
    atEnd: false,
    anchorId: "m4",
    offset: 36,
  });

  let restoredState!: ReturnType<typeof createConversationState>;

  const dispose = mount(() => {
    const host = createHost();
    host.address.set({ origin });
    const members: MemberView[] = [
      { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
    ];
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
            list: [makeSummary("conv-restored", 0)],
          },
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

    function RestoredSlot() {
      restoredState = createConversationState({ id: "conv-restored" });
      return <View />;
    }

    return (
      <Host.Provider value={host}>
        <RestoredSlot />
      </Host.Provider>
    );
  });

  try {
    expect(restoredState.restore()).toEqual({ id: "m4", offset: 36 });
  } finally {
    dispose();
    clearChatViewMemory();
  }
});
