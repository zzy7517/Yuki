import { expectPresent } from "../../../test/expect-present";
import type {
  ConversationInfo,
  MemberView,
  MessageView,
  TimelineSection,
} from "@yuki/client-contracts";
import type { DocNode } from "@yuki/client-contracts/composer-doc";
import { computed, effect, mount, Storage, View } from "nsh";
import { expect, test } from "nsh/test";
import { chatText, draft, limit, serialize } from "../src/components/editor";
import { addressedIn } from "../src/pages/chat/addressing";
import { cardOpen, setCardOpen } from "../src/pages/chat/card-folds";
import { openComposerDraft } from "../src/pages/chat/composer-draft";
import { createConversationState } from "../src/pages/chat/conversation-state";
import { keptMessages } from "../src/pages/chat/kept-messages";
import { createChatCache } from "../src/services/chat-cache";
import { createHost, Host } from "../src/services/host";

function makeMessage(
  id: string,
  overrides: Partial<MessageView> = {},
): MessageView {
  return {
    id,
    conversationId: "conv-a",
    seq: 1,
    kind: "message",
    author: "agent",
    agentId: "ada",
    text: "hello",
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: {},
    createdAt: 1000,
    updatedAt: 1000,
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
    readSeq: 1,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function textDoc(text: string): DocNode {
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
}

const wait = async (ms: number) => {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
};

test("editing composer draft doc triggers 0 recomputations in conversation-state timeline computeds", async () => {
  let conv!: ReturnType<typeof createConversationState>;
  let messagesRuns = 0;
  let indexedRuns = 0;
  let deliveryRuns = 0;

  const dispose = mount(() => {
    const host = createHost();
    host.address.set({ origin: "https://typing-isolation.invalid" });
    const members: MemberView[] = [
      { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
    ];
    const timeline: TimelineSection = {
      messages: [makeMessage("m1")],
      hasMore: false,
      held: [],
    };
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: ["conversations.send"],
      targets: {
        ...s.targets,
        "conversations.conv-a": {
          version: 1,
          revisions: { info: "1", members: "1", timeline: "1" },
          sections: {
            info: makeInfo("conv-a"),
            members,
            timeline,
          },
        },
      },
    }));

    function Child() {
      conv = createConversationState({ id: "conv-a" });
      effect(() => {
        conv.messages();
        messagesRuns++;
      });
      effect(() => {
        conv.indexed();
        indexedRuns++;
      });
      effect(() => {
        conv.deliveryRows();
        deliveryRuns++;
      });
      return <View />;
    }

    return (
      <Host.Provider value={host}>
        <Child />
      </Host.Provider>
    );
  });

  try {
    // The composer accepts keystrokes only after the saved draft has loaded.
    await conv.outbox.loaded;
    expect(conv.outbox.ready()).toBe(true);
    const initialMessages = conv.messages();
    const initialIndexed = conv.indexed();

    messagesRuns = 0;
    indexedRuns = 0;
    deliveryRuns = 0;

    for (let i = 0; i < 20; i++) {
      conv.outbox.edit({ doc: textDoc(`keystroke ${i}`) });
    }

    expect(messagesRuns).toBe(0);
    expect(indexedRuns).toBe(0);
    expect(deliveryRuns).toBe(0);
    expect(conv.messages()).toBe(initialMessages);
    expect(conv.indexed()).toBe(initialIndexed);
    expect(conv.outbox.value().doc).toEqual(textDoc("keystroke 19"));

    // Mutating outgoing DOES propagate to timeline computeds.
    conv.outbox.edit({
      outgoing: [
        {
          id: "out-1",
          text: "hello",
          attachments: [],
          at: 2000,
          waitsFor: [],
        },
      ],
    });
    expect(messagesRuns).toBe(1);
    expect(indexedRuns).toBe(1);
    expect(deliveryRuns).toBe(1);
  } finally {
    dispose();
  }
});

test("single RichEditor revision shares one session.getJSON() call across serialize, limit, draft, and addressing", async () => {
  const savedDocs: DocNode[] = [];
  let editor!: ReturnType<typeof chatText.createEditor>;
  let limits!: ReturnType<typeof limit>;
  let text!: () => string;
  let addressed!: () => ReturnType<typeof addressedIn>;

  const dispose = mount(() => {
    limits = limit(50);
    const out = serialize();
    const draftPlugin = draft({
      save: (doc) => {
        savedDocs.push(doc);
      },
    });
    editor = chatText.createEditor({
      plugins: [draftPlugin, limits, out],
    });

    const members = [{ id: "ada", name: "Ada" }];
    text = computed(() => {
      editor.revision();
      return out.text();
    });
    addressed = computed(() => {
      editor.revision();
      return addressedIn(editor.doc(), members);
    });
    effect(() => {
      text();
      addressed();
      limits.tooLong();
    });
    return <View />;
  });

  try {
    let getJsonCalls = 0;
    const originalGetJson = editor.session.getJSON.bind(editor.session);
    editor.session.getJSON = () => {
      getJsonCalls++;
      return originalGetJson();
    };

    editor.insert([
      {
        type: "paragraph",
        content: [{ type: "text", text: "hello @Ada" }],
      },
    ]);
    // Allow nsh's revision event and draft plugin microtask to settle.
    await wait(30);

    expect(getJsonCalls).toBe(1);
    expect(text()).toContain("hello @Ada");
    expect(addressed().ids).toEqual(["ada"]);
    expect(limits.tooLong()).toBe(false);
    expect(savedDocs.length).toBeGreaterThan(0);

    // Verify limit flags over-limit text accurately.
    editor.setDoc(textDoc("x".repeat(51)));
    await wait(30);
    expect(limits.tooLong()).toBe(true);
  } finally {
    dispose();
  }
});

test("composer draft debounces doc-only Storage.setItem by 300ms and flushes immediately on flush()", async () => {
  const originalSetItem = Storage.setItem.bind(Storage);
  const writes: Array<{ key: string; value: string }> = [];
  Storage.setItem = (key, value) => {
    writes.push({ key, value });
    return originalSetItem(key, value);
  };

  let store!: ReturnType<typeof openComposerDraft>;
  const dispose = mount(() => {
    store = openComposerDraft(
      "https://draft-debounce.invalid",
      "chat-debounce",
    );
    return <View />;
  });

  try {
    await store.loaded;

    const matching = () =>
      writes.filter((w) => w.key.includes("chat-debounce"));

    for (let i = 0; i < 10; i++) {
      store.edit({ doc: textDoc(`burst-${i}`) });
    }
    expect(matching().length).toBe(0);
    await wait(80);
    expect(matching().length).toBe(0);

    // Explicit flush writes immediately.
    await store.flushed();
    expect(matching().length).toBe(1);
    expect(expectPresent(matching()[0]).value).toContain("burst-9");

    // Debounced write lands after 300ms idle.
    store.edit({ doc: textDoc("after-idle") });
    expect(matching().length).toBe(1);
    await wait(380);
    await store.flushed();
    expect(matching().length).toBe(2);
    expect(expectPresent(matching()[1]).value).toContain("after-idle");
  } finally {
    dispose();
    Storage.setItem = originalSetItem;
  }
});

test("host.ts fine-grained signals isolate conversations.A from conversations.B, sessions.B, and unrelated targets", () => {
  let host!: ReturnType<typeof createHost>;
  let timelineARuns = 0;
  let infoARuns = 0;
  let infoBRuns = 0;
  let canSendRuns = 0;
  let listTasksRuns = 0;

  const infoA = makeInfo("A");
  const infoB = makeInfo("B");
  const timelineA: TimelineSection = {
    messages: [makeMessage("a1", { conversationId: "A" })],
    hasMore: false,
    held: [],
  };
  const timelineB1: TimelineSection = {
    messages: [makeMessage("b1", { conversationId: "B", text: "step 1" })],
    hasMore: false,
    held: [],
  };

  const dispose = mount(() => {
    host = createHost();
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: ["conversations.send", "conversations.retry"],
      targets: {
        "conversations.A": {
          version: 1,
          revisions: { info: "1", timeline: "1" },
          sections: { info: infoA, timeline: timelineA },
        },
        "conversations.B": {
          version: 1,
          revisions: { info: "1", timeline: "1" },
          sections: { info: infoB, timeline: timelineB1 },
        },
      },
    }));

    effect(() => {
      host.section<TimelineSection>("conversations.A", "timeline");
      timelineARuns++;
    });
    effect(() => {
      host.section<ConversationInfo>("conversations.A", "info");
      infoARuns++;
    });
    effect(() => {
      host.section<ConversationInfo>("conversations.B", "info");
      infoBRuns++;
    });
    effect(() => {
      host.can("conversations.send");
      canSendRuns++;
    });
    effect(() => {
      host.list("tasks");
      listTasksRuns++;
    });
    return <View />;
  });

  try {
    timelineARuns = 0;
    infoARuns = 0;
    infoBRuns = 0;
    canSendRuns = 0;
    listTasksRuns = 0;

    // Push 10 streaming frames to conversations.B (preserving infoB reference, as Wire.applyState does).
    for (let i = 2; i <= 11; i++) {
      host.state.update((s) => ({
        ...s,
        targets: {
          ...s.targets,
          "conversations.B": {
            version: i,
            revisions: { info: "1", timeline: String(i) },
            sections: {
              info: infoB,
              timeline: {
                messages: [
                  makeMessage("b1", {
                    conversationId: "B",
                    text: `step ${i}`,
                    revision: i,
                  }),
                ],
                hasMore: false,
                held: [],
              },
            },
          },
        },
      }));
    }

    // Push unrelated targets (sessions.B, tasks).
    host.state.update((s) => ({
      ...s,
      targets: {
        ...s.targets,
        "sessions.B": {
          version: 1,
          revisions: { liveFacts: "1" },
          sections: { liveFacts: { goals: true } },
        },
        tasks: {
          version: 1,
          revisions: { list: "1" },
          sections: { list: [] },
        },
      },
    }));

    expect(timelineARuns).toBe(0);
    expect(infoARuns).toBe(0);
    expect(infoBRuns).toBe(0);
    expect(canSendRuns).toBe(0);
    expect(listTasksRuns).toBe(1);

    // Updating conversations.A's timeline wakes only conversations.A timeline subscribers.
    host.state.update((s) => ({
      ...s,
      targets: {
        ...s.targets,
        "conversations.A": {
          version: 2,
          revisions: { info: "1", timeline: "2" },
          sections: {
            info: infoA,
            timeline: {
              messages: [
                makeMessage("a1", {
                  conversationId: "A",
                  text: "updated",
                  revision: 2,
                }),
              ],
              hasMore: false,
              held: [],
            },
          },
        },
      },
    }));

    expect(timelineARuns).toBe(1);
    expect(infoARuns).toBe(0);
    expect(infoBRuns).toBe(0);
    expect(canSendRuns).toBe(0);
    expect(listTasksRuns).toBe(1);
  } finally {
    dispose();
  }
});

test("keptMessages preserves object identity without JSON.stringify and detects semantic changes", () => {
  const keep = keptMessages();
  const initial: MessageView[] = Array.from({ length: 50 }, (_, index) =>
    makeMessage(`m-${index}`, {
      seq: index + 1,
      text: `message ${index}`,
      revision: 3,
      data:
        index === 10
          ? {
              activity: [
                {
                  id: "tool-1",
                  name: "bash",
                  status: "done",
                  output: "x".repeat(10_000),
                },
              ],
            }
          : index === 20
            ? { taskCard: { taskId: "t1", status: "todo", number: 1 } }
            : { woke: ["ada"] },
    }),
  );

  const originalStringify = JSON.stringify;
  let stringifyCalls = 0;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    stringifyCalls++;
    return originalStringify(...args);
  }) as typeof JSON.stringify;

  try {
    const first = keep(initial);
    // Simulate a fresh wire parse where only the last message changed.
    const nextInput = initial.map((msg, index) => {
      const cloned: MessageView = {
        ...msg,
        mentions: [...msg.mentions],
        data:
          index === 10
            ? {
                activity: [
                  {
                    id: "tool-1",
                    name: "bash",
                    status: "done",
                    output: "x".repeat(10_000),
                  },
                ],
              }
            : index === 20
              ? { taskCard: { taskId: "t1", status: "todo", number: 1 } }
              : { woke: ["ada"] },
      };
      if (index === 49) {
        return { ...cloned, text: "message 49 updated", revision: 4 };
      }
      return cloned;
    });

    const second = keep(nextInput);
    expect(stringifyCalls).toBe(0);
    for (let i = 0; i < 49; i++) {
      expect(second[i]).toBe(first[i]);
    }
    expect(second[49]).not.toBe(first[49]);

    // Mutating data.taskCard.status without bumping revision still replaces the row.
    const mutatedCard = nextInput.map((msg, index) =>
      index === 20
        ? {
            ...msg,
            data: { taskCard: { taskId: "t1", status: "done", number: 1 } },
          }
        : msg,
    );
    const third = keep(mutatedCard);
    expect(third[20]).not.toBe(second[20]);
    expect(third[10]).toBe(second[10]);

    // Deeply nested object, middle array element, and >128-char mid-string mutations are all detected.
    const nestedBase = makeMessage("nested-1", {
      data: {
        process: [
          { id: "s0", input: { cmd: "ls" } },
          { id: "s1", input: { cmd: "git status" } },
          { id: "s2", input: { cmd: "pwd" } },
        ],
        longOutput: `${"a".repeat(200)}X${"b".repeat(200)}`,
      },
    });
    const [baseRow] = keep([nestedBase]);
    const [mutatedMiddle] = keep([
      makeMessage("nested-1", {
        data: {
          process: [
            { id: "s0", input: { cmd: "ls" } },
            { id: "s1", input: { cmd: "git diff" } },
            { id: "s2", input: { cmd: "pwd" } },
          ],
          longOutput: `${"a".repeat(200)}X${"b".repeat(200)}`,
        },
      }),
    ]);
    expect(mutatedMiddle).not.toBe(baseRow);
    const [mutatedMidString] = keep([
      makeMessage("nested-1", {
        data: {
          process: [
            { id: "s0", input: { cmd: "ls" } },
            { id: "s1", input: { cmd: "git diff" } },
            { id: "s2", input: { cmd: "pwd" } },
          ],
          longOutput: `${"a".repeat(200)}Y${"b".repeat(200)}`,
        },
      }),
    ]);
    expect(mutatedMidString).not.toBe(mutatedMiddle);
    expect(stringifyCalls).toBe(0);
  } finally {
    JSON.stringify = originalStringify;
  }
});

test("card-folds isolates card signals so toggling one card never wakes unrelated rows", () => {
  let runsA = 0;
  let runsB = 0;
  let openA = false;
  let openB = false;

  const dispose = mount(() => {
    effect(() => {
      openA = cardOpen("perf-isolation-card-a", false);
      runsA++;
    });
    effect(() => {
      openB = cardOpen("perf-isolation-card-b", false);
      runsB++;
    });
    return <View />;
  });

  try {
    runsA = 0;
    runsB = 0;

    setCardOpen("perf-isolation-card-a", true);
    expect(openA).toBe(true);
    expect(openB).toBe(false);
    expect(runsA).toBe(1);
    expect(runsB).toBe(0);

    setCardOpen("perf-isolation-card-a", false);
    expect(openA).toBe(false);
    expect(runsA).toBe(2);
    expect(runsB).toBe(0);
  } finally {
    dispose();
  }
});

test("chat-cache avoids flushing during active streaming and flushes on settlement, switch, or 2000ms idle", async () => {
  const originalSetItem = Storage.setItem.bind(Storage);
  const writes: Array<{ key: string; value: string }> = [];
  Storage.setItem = (key, value) => {
    writes.push({ key, value });
    return originalSetItem(key, value);
  };

  try {
    const cache = createChatCache({ origin: "https://cache-stream.invalid" });
    cache.identify("machine-stream");

    const matching = () =>
      writes.filter((w) => w.key.startsWith("yuki.chat-preview."));

    // Simulate active streaming over 700ms (> legacy 500ms interval): must not write yet.
    for (let i = 1; i <= 7; i++) {
      cache.rememberTimeline("chat-1", {
        messages: [
          makeMessage("reply-1", {
            conversationId: "chat-1",
            status: "working",
            text: `chunk ${i}`,
            revision: i,
          }),
        ],
        hasMore: false,
        held: [],
      });
      await wait(100);
    }
    expect(matching().length).toBe(0);

    // Settling the streaming reply flushes automatically without needing an explicit flush().
    cache.rememberTimeline("chat-1", {
      messages: [
        makeMessage("reply-1", {
          conversationId: "chat-1",
          status: "done",
          text: "final answer",
          revision: 8,
        }),
      ],
      hasMore: false,
      held: [],
    });
    await wait(20);
    expect(matching().length).toBe(1);
    expect(expectPresent(matching()[0]).value).toContain("final answer");

    // Non-streaming update stays debounced past 500ms, flushes on conversation switch,
    // and otherwise flushes after 2000ms idle.
    cache.rememberPosition("chat-1", { id: "reply-1", offset: 42 });
    await wait(600);
    expect(matching().length).toBe(1);

    // Switching to another conversation flushes pending dirty state in a microtask.
    cache.rememberTimeline("chat-2", {
      messages: [
        makeMessage("reply-2", {
          conversationId: "chat-2",
          status: "done",
          text: "chat two",
          revision: 1,
        }),
      ],
      hasMore: false,
      held: [],
    });
    await wait(20);
    expect(matching().length).toBe(2);
    expect(expectPresent(matching()[1]).value).toContain('"offset":42');
    expect(expectPresent(matching()[1]).value).toContain("chat two");

    // Verify 2000ms idle flush works on its own.
    cache.rememberPosition("chat-2", { id: "reply-2", offset: 99 });
    await wait(600);
    expect(matching().length).toBe(2);
    await wait(1600);
    expect(matching().length).toBe(3);
    expect(expectPresent(matching()[2]).value).toContain('"offset":99');
  } finally {
    Storage.setItem = originalSetItem;
  }
});

test("addressing skips scanning when text contains no @ and compiles patterns once per members list", () => {
  let nameReads = 0;
  const tracked = (id: string, name: string) => ({
    id,
    get name() {
      nameReads++;
      return name;
    },
  });
  const members = [
    tracked("ada", "Ada"),
    tracked("bo", "Bo"),
    tracked("sam-111111", "Sam"),
    tracked("sam-222222", "Sam"),
  ];

  // Without `@` or mention nodes, neither compilation nor regex scanning runs.
  expect(
    addressedIn(textDoc("plain text without any mention"), members),
  ).toEqual({
    ids: [],
    nameless: [],
  });
  expect(nameReads).toBe(0);

  // First `@` scan compiles patterns once; repeated scans reuse them and reset lastIndex cleanly.
  expect(addressedIn(textDoc("hi @Ada and @Bo"), members)).toEqual({
    ids: ["ada", "bo"],
    nameless: [],
  });
  const afterFirstCompile = nameReads;
  expect(afterFirstCompile).toBeGreaterThan(0);

  for (let i = 0; i < 5; i++) {
    expect(addressedIn(textDoc("again @Bo then @Sam·sam-22"), members)).toEqual(
      {
        ids: ["bo", "sam-222222"],
        nameless: [],
      },
    );
  }
  expect(nameReads).toBe(afterFirstCompile);
});
