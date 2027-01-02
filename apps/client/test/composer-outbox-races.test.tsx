import type { MessageView } from "@yuki/client-contracts";
import type { DocNode } from "@yuki/client-contracts/composer-doc";
import { WireError } from "@yuki/client-transport";
import { mount, signal, View } from "nsh";
import { expect, test } from "nsh/test";
import type { EditorHandle } from "../src/components/editor/plugin";
import {
  drainOutbox,
  openComposerDraft,
} from "../src/pages/chat/composer-draft";
import { createComposerOutboxController } from "../src/pages/chat/composer-outbox-controller";
import { createHost } from "../src/services/host";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
} {
  const box: {
    resolve?: (value: T) => void;
    reject?: (reason: Error) => void;
  } = {};
  const promise = new Promise<T>((resolve, reject) => {
    box.resolve = resolve;
    box.reject = reject;
  });
  return {
    promise,
    resolve: (value: T): void => {
      box.resolve?.(value);
    },
    reject: (reason: Error): void => {
      box.reject?.(reason);
    },
  };
}

function textDoc(text: string): DocNode {
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
}

function docText(doc: DocNode | null | undefined): string {
  const paragraphs = doc?.content ?? [];
  return paragraphs
    .map((p) => (p.content ?? []).map((n) => n.text ?? "").join(""))
    .join("\n");
}

function makeHeldMessage(id: string, text: string): MessageView {
  return {
    id,
    conversationId: "conv-race",
    seq: 10,
    kind: "message",
    author: "user",
    agentId: null,
    text,
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: { held: true },
    createdAt: 1000,
    updatedAt: 1000,
  };
}

interface FakeHostCall {
  target: string;
  action: string;
  args: Record<string, unknown>;
}

function makeControllerHarness(options: {
  origin: string;
  conversationId: string;
  initialDraftText: string;
  heldMessages: MessageView[];
  onCall: (
    target: string,
    action: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
}) {
  const calls: FakeHostCall[] = [];
  const docSig = signal<DocNode>(textDoc(options.initialDraftText));
  let focusCount = 0;
  let flushCount = 0;
  let lastFlushedText = options.initialDraftText;
  let disposed = false;

  const ref: {
    host?: ReturnType<typeof createHost>;
    store?: ReturnType<typeof openComposerDraft>;
    controller?: ReturnType<typeof createComposerOutboxController>;
  } = {};

  const dispose = mount(() => {
    const host = createHost();
    host.address.set({ origin: options.origin });
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: [
        "conversations.send",
        "conversations.editQueuedLock",
        "conversations.editQueuedSave",
        "conversations.editQueuedUnlock",
        "conversations.retract",
      ],
    }));
    Reflect.set(
      host,
      "call",
      async (
        target: string,
        action: string,
        args?: unknown,
      ): Promise<unknown> => {
        const record: Record<string, unknown> =
          typeof args === "object" && args !== null ? { ...args } : {};
        calls.push({ target, action, args: record });
        return options.onCall(target, action, record);
      },
    );
    const store = openComposerDraft(options.origin, options.conversationId);
    const editor: Pick<EditorHandle, "doc" | "insert" | "focus"> = {
      doc: () => docSig(),
      insert: () => {
        if (disposed) {
          throw new Error("editor mutated after disposal");
        }
      },
      focus: () => {
        if (disposed) {
          throw new Error("editor focused after disposal");
        }
        focusCount++;
      },
    };
    const controller = createComposerOutboxController({
      host,
      store,
      origin: options.origin,
      conversationId: options.conversationId,
      projectId: () => undefined,
      kind: () => "group",
      group: () => true,
      leader: () => null,
      recipientKind: () => undefined,
      members: () => [],
      addressableIds: () => [],
      mentionRefs: () => [],
      held: () => options.heldMessages,
      writing: () => false,
      sendable: () => true,
      sendMode: () => "steer",
      target: () => ({ mentions: [], sticky: undefined }),
      editor: () => editor,
      out: {
        state: () => ({
          blank: docText(docSig()).trim() === "",
          uploading: 0,
          failed: 0,
          files: 0,
        }),
        read: () => ({
          text: docText(docSig()),
          blocks: [],
          mentions: [],
          attachments: [],
        }),
      },
      flushDraft: () => {
        flushCount++;
        lastFlushedText = docText(docSig());
        void store.edit({ doc: docSig() });
      },
      runProgrammaticEdit: (fn) => {
        fn();
      },
      clearEditorProgrammatically: () => {
        if (disposed) {
          throw new Error("editor mutated after disposal");
        }
        docSig.set(textDoc(""));
      },
      setDocProgrammatically: (next) => {
        if (disposed) {
          throw new Error("editor mutated after disposal");
        }
        docSig.set(next);
      },
      artifactsList: {
        items: () => [],
      },
      controlGoal: () => false,
    });
    ref.host = host;
    ref.store = store;
    ref.controller = controller;
    return <View />;
  });

  return {
    calls,
    docText: (): string => docText(docSig()),
    setDocText: (next: string): void => {
      docSig.set(textDoc(next));
    },
    focusCount: (): number => focusCount,
    flushCount: (): number => flushCount,
    lastFlushedText: (): string => lastFlushedText,
    host: () => {
      if (ref.host === undefined) {
        throw new Error("missing host");
      }
      return ref.host;
    },
    store: () => {
      if (ref.store === undefined) {
        throw new Error("missing store");
      }
      return ref.store;
    },
    controller: () => {
      if (ref.controller === undefined) {
        throw new Error("missing controller");
      }
      return ref.controller;
    },
    dispose: (): void => {
      dispose();
      disposed = true;
    },
  };
}

test("unmounting composer while editingQueued unlocks the server lease and restores stashedDoc", async () => {
  const msgA = makeHeldMessage("q-a", "queued message A");
  const harness = makeControllerHarness({
    origin: "http://composer-unmount.invalid",
    conversationId: "conv-unmount",
    initialDraftText: "my unsent original draft",
    heldMessages: [msgA],
    onCall: async (_target, action) => {
      if (action === "editQueuedLock") {
        return { locked: true };
      }
      return { unlocked: true };
    },
  });

  try {
    await harness.store().loaded;
    const started = await harness.controller().heldQueue.startEdit(msgA);
    expect(started).toBe(true);
    expect(harness.docText()).toBe("queued message A");
  } finally {
    harness.dispose();
  }

  // Cleanup must restore the original stashed draft (NOT overwrite with queued message text)
  // AND release the server editQueuedLock!
  expect(harness.docText()).toBe("my unsent original draft");
  expect(harness.lastFlushedText()).toBe("my unsent original draft");
  expect(
    harness.calls.some(
      (c) =>
        c.target === "conversations" &&
        c.action === "editQueuedUnlock" &&
        c.args.messageId === "q-a",
    ),
  ).toBe(true);
});

test("concurrent startEditQueued(A) then startEditQueued(B) resolving out of order unlocks stale A and keeps B active", async () => {
  const msgA = makeHeldMessage("q-a", "queued A");
  const msgB = makeHeldMessage("q-b", "queued B");
  const lockA = deferred<{ locked: boolean }>();
  const lockB = deferred<{ locked: boolean }>();

  const harness = makeControllerHarness({
    origin: "http://composer-race.invalid",
    conversationId: "conv-concurrent",
    initialDraftText: "original draft",
    heldMessages: [msgA, msgB],
    onCall: async (_target, action, args) => {
      if (action === "editQueuedLock" && args.messageId === "q-a") {
        return lockA.promise;
      }
      if (action === "editQueuedLock" && args.messageId === "q-b") {
        return lockB.promise;
      }
      return { unlocked: true };
    },
  });

  try {
    await harness.store().loaded;
    const pA = harness.controller().heldQueue.startEdit(msgA);
    const pB = harness.controller().heldQueue.startEdit(msgB);

    // B resolves first -> becomes active edit.
    lockB.resolve({ locked: true });
    expect(await pB).toBe(true);
    expect(harness.controller().editingQueued()?.messageId).toBe("q-b");
    expect(harness.docText()).toBe("queued B");

    // Stale A resolves late -> must be unlocked immediately and must NOT hijack editor!
    lockA.resolve({ locked: true });
    expect(await pA).toBe(false);
    expect(harness.controller().editingQueued()?.messageId).toBe("q-b");
    expect(harness.docText()).toBe("queued B");
    expect(
      harness.calls.some(
        (c) => c.action === "editQueuedUnlock" && c.args.messageId === "q-a",
      ),
    ).toBe(true);
  } finally {
    harness.dispose();
  }
});

test("unmounting while editQueuedLock is in flight unlocks the orphaned lease on resolution without mutating disposed editor", async () => {
  const msgA = makeHeldMessage("q-orphan", "queued orphan");
  const lockGate = deferred<{ locked: boolean }>();

  const harness = makeControllerHarness({
    origin: "http://composer-orphan.invalid",
    conversationId: "conv-orphan",
    initialDraftText: "unsent draft",
    heldMessages: [msgA],
    onCall: async (_target, action) => {
      if (action === "editQueuedLock") {
        return lockGate.promise;
      }
      return { unlocked: true };
    },
  });

  await harness.store().loaded;
  const pending = harness.controller().heldQueue.startEdit(msgA);
  harness.dispose();

  lockGate.resolve({ locked: true });
  expect(await pending).toBe(false);
  expect(harness.docText()).toBe("unsent draft");
  expect(
    harness.calls.some(
      (c) => c.action === "editQueuedUnlock" && c.args.messageId === "q-orphan",
    ),
  ).toBe(true);
});

test("drainOutbox aborts immediately in catch on host switch without sleeping or marking outgoing failed", async () => {
  const callStarted = deferred<void>();
  const sendGate = deferred<unknown>();
  const ref: {
    host?: ReturnType<typeof createHost>;
    store?: ReturnType<typeof openComposerDraft>;
  } = {};

  const dispose = mount(() => {
    const host = createHost();
    host.address.set({ origin: "http://host-a.invalid" });
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: ["conversations.send"],
    }));
    Reflect.set(host, "call", async (): Promise<unknown> => {
      callStarted.resolve();
      return sendGate.promise;
    });
    ref.host = host;
    ref.store = openComposerDraft("http://host-a.invalid", "conv-switch");
    return <View />;
  });

  try {
    const host = ref.host;
    const store = ref.store;
    if (host === undefined || store === undefined) {
      throw new Error("missing host/store");
    }
    await store.loaded;
    await store.edit({
      outgoing: [
        {
          id: "out-switch-1",
          text: "hello host A",
          blocks: [],
          attachments: [],
          at: 1000,
          mode: "steer",
        },
      ],
    });

    const draining = drainOutbox(
      store,
      host,
      "http://host-a.invalid",
      "conv-switch",
    );
    await callStarted.promise;

    // Switch to host B while conversations.send is in flight, then fail the old RPC.
    const t0 = performance.now();
    host.address.set({ origin: "http://host-b.invalid" });
    sendGate.reject(new WireError("disconnected", "switched hosts"));
    await draining;
    const elapsedMs = performance.now() - t0;

    // Must abort immediately (well below the 1000ms retry backoff) and leave message un-failed.
    expect(elapsedMs).toBeLessThan(500);
    expect(store.outgoing()).toHaveLength(1);
    expect(store.outgoing().at(0)?.failure).toBeUndefined();
  } finally {
    dispose();
  }
});

test("canceling queued edit while saveQueuedEdit is in flight prevents late save settlement from clobbering new draft", async () => {
  const msgA = makeHeldMessage("q-save-race", "queued original");
  const saveGate = deferred<{ saved: boolean }>();

  const harness = makeControllerHarness({
    origin: "http://composer-save-race.invalid",
    conversationId: "conv-save-race",
    initialDraftText: "stashed draft",
    heldMessages: [msgA],
    onCall: async (_target, action) => {
      if (action === "editQueuedLock") {
        return { locked: true };
      }
      if (action === "editQueuedSave") {
        return saveGate.promise;
      }
      return { unlocked: true };
    },
  });

  try {
    await harness.store().loaded;
    expect(await harness.controller().heldQueue.startEdit(msgA)).toBe(true);
    harness.setDocText("queued edited text");

    // Start saving queued edit (editQueuedSave stays in flight).
    const saving = harness.controller().saveQueuedEdit();
    expect(harness.controller().savingQueuedEdit()).toBe(true);

    // User cancels (Escape / Cancel) while save is in flight and types a brand new draft.
    harness.controller().cancelQueuedEdit();
    expect(harness.controller().editingQueued()).toBeUndefined();
    expect(harness.controller().savingQueuedEdit()).toBe(false);
    expect(harness.docText()).toBe("stashed draft");
    harness.setDocText("brand new user draft");

    // Late editQueuedSave resolves -> MUST NOT clobber "brand new user draft" with old stashedDoc!
    saveGate.resolve({ saved: true });
    await saving;
    expect(harness.docText()).toBe("brand new user draft");
    expect(harness.controller().editingQueued()).toBeUndefined();
  } finally {
    harness.dispose();
  }
});
