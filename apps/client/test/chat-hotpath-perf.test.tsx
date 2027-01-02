import type {
  AgentView,
  BoardTaskView,
  ConversationInfo,
  MemberView,
  MessageView,
  TimelineSection,
  WorkspaceChangeView,
  WorkspaceDiffView,
} from "@yuki/client-contracts";
import { effect, mount, View } from "nsh";
import { expect, test } from "nsh/test";
import { viewDocument, viewSource } from "../src/components/editor/view-source";
import { createConversationState } from "../src/pages/chat/conversation-state";
import { createMessageModel } from "../src/pages/chat/message/model";
import {
  inlineParts,
  reviewRows,
} from "../src/pages/chat/workspace-diff-model";
import { isFolder, treeOf } from "../src/pages/chat/workspace-tree";
import { createHost, Host } from "../src/services/host";

const noop = (): void => {};

function makeMessage(
  id: string,
  seq: number,
  overrides: Partial<MessageView> = {},
): MessageView {
  return {
    id,
    conversationId: "conv-perf",
    seq,
    kind: "message",
    author: "agent",
    agentId: "agent-0",
    text: "hello",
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
    stewardId: "agent-0",
    lastSeq: 51,
    readSeq: 51,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeAgent(i: number): AgentView {
  return {
    id: `agent-${i}`,
    name: `Agent ${i}`,
    runtime: "claude",
    model: "claude-sonnet",
    thinkingLevel: null,
    instructions: "",
    persona: "",
    machineId: null,
    profileId: null,
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: `/home/agent-${i}`,
    homeProjectId: "proj-1",
    status: "idle",
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeTask(i: number): BoardTaskView {
  return {
    id: `task-${i}`,
    number: i + 1,
    title: `Task ${i}`,
    status: "in_progress",
    createdBy: { kind: "user", agentId: null },
    assigneeAgentId: "agent-0",
    conversationId: null,
    projectId: "proj-1",
    runStatus: null,
    comments: 0,
    createdAt: 1000,
    updatedAt: 1000 + i,
  };
}

test("streaming deltas do not cascade through shownIds/deliveryRows, and message mentionRefs/task lookups are memoized & O(1)", async () => {
  const ref: {
    host?: ReturnType<typeof createHost>;
    conv?: ReturnType<typeof createConversationState>;
    model?: ReturnType<typeof createMessageModel>;
  } = {};
  let deliveryRuns = 0;

  const baseMessages: MessageView[] = Array.from({ length: 50 }, (_, i) =>
    makeMessage(`m-${i}`, i + 1),
  );
  const streamingMsg = makeMessage("m-stream", 51, {
    status: "working",
    text: "start",
    data: { taskId: "task-250" },
  });
  const agents = Array.from({ length: 20 }, (_, i) => makeAgent(i));
  const members: MemberView[] = agents.map((agent) => ({
    agentId: agent.id,
    sessionId: null,
    lastSeq: 51,
    status: "idle",
  }));
  const tasks = Array.from({ length: 500 }, (_, i) => makeTask(i));

  const convInfo = makeInfo("conv-perf");
  const dispose = mount(() => {
    const host = createHost();
    ref.host = host;
    host.address.set({ origin: "https://hotpath-bench.invalid" });
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: ["conversations.send"],
      targets: {
        ...s.targets,
        agents: {
          version: 1,
          revisions: { list: "1" },
          sections: { list: agents },
        },
        tasks: {
          version: 1,
          revisions: { list: "1" },
          sections: { list: tasks },
        },
        "conversations.conv-perf": {
          version: 1,
          revisions: { info: "1", members: "1", timeline: "1" },
          sections: {
            info: convInfo,
            members,
            timeline: {
              messages: [...baseMessages, streamingMsg],
              hasMore: false,
              held: [],
            } satisfies TimelineSection,
          },
        },
      },
    }));

    function Harness() {
      const conv = createConversationState({ id: "conv-perf" });
      ref.conv = conv;
      effect(() => {
        conv.deliveryRows();
        deliveryRuns++;
      });
      ref.model = createMessageModel({
        item: streamingMsg,
        additions: [],
        canInsert: false,
        onInsert: noop,
        phone: false,
        members,
        onReadDraft: noop,
        registerAction: () => noop,
      });
      return <View />;
    }

    return (
      <Host.Provider value={host}>
        <Harness />
      </Host.Provider>
    );
  });

  try {
    const { host, conv, model } = ref;
    if (host === undefined || conv === undefined || model === undefined) {
      throw new Error("harness did not initialize");
    }
    await conv.outbox.loaded;

    deliveryRuns = 0;
    let messagesRuns = 0;
    let indexedRuns = 0;
    const stopObs = mount(() => {
      effect(() => {
        conv.messages();
        messagesRuns++;
      });
      effect(() => {
        conv.indexed();
        indexedRuns++;
      });
      return <View />;
    });
    messagesRuns = 0;
    indexedRuns = 0;
    const DELTAS = 500;
    const t0 = performance.now();
    for (let i = 1; i <= DELTAS; i++) {
      const updated = makeMessage("m-stream", 51, {
        status: "working",
        revision: i + 1,
        text: `chunk-${i}`,
        data: { taskId: "task-250" },
      });
      host.state.update((s) => ({
        ...s,
        targets: {
          ...s.targets,
          "conversations.conv-perf": {
            version: i + 1,
            revisions: { info: "1", members: "1", timeline: String(i + 1) },
            sections: {
              info: convInfo,
              members,
              timeline: {
                messages: [...baseMessages, updated],
                hasMore: false,
                held: [],
              } satisfies TimelineSection,
            },
          },
        },
      }));
    }
    const streamMs = performance.now() - t0;
    stopObs();

    // Benchmark message mentionRefs & task() repeated calls during streaming.
    const firstRefs = model.mentionRefs();
    const secondRefs = model.mentionRefs();
    const CALLS = 5000;
    const t1 = performance.now();
    let taskHits = 0;
    let refCount = 0;
    for (let i = 0; i < CALLS; i++) {
      refCount += model.mentionRefs().length;
      if (model.task()?.id === "task-250") {
        taskHits++;
      }
    }
    const modelMs = performance.now() - t1;

    console.log(
      `[bench-conv] 500 deltas (51 msgs): ${streamMs.toFixed(2)}ms (${((streamMs * 1000) / DELTAS).toFixed(1)}us/delta), ` +
        `deliveryRuns=${deliveryRuns}, msgRuns=${messagesRuns}, idxRuns=${indexedRuns}, ` +
        `5k message(mentionRefs+task): ${modelMs.toFixed(2)}ms (sameRefs=${firstRefs === secondRefs}, hits=${taskHits})`,
    );

    expect(refCount).toBe(CALLS * 20);
    expect(taskHits).toBe(CALLS);
    expect(messagesRuns).toBe(DELTAS);
    expect(indexedRuns).toBe(DELTAS);
    expect(deliveryRuns).toBe(0);
    expect(firstRefs).toBe(secondRefs);
  } finally {
    dispose();
  }
});

test("viewSource avoids O(L) char-by-char loop when text has @ with zero stands and with few stands", () => {
  const mentions = [
    { id: "ada", label: "Ada" },
    { id: "grace", label: "Grace" },
  ];
  const chunk =
    "Import `@yuki/client-contracts` and check `@param value` for user@example.com in `src/app.ts`.\n";
  const largeNoMatch = chunk.repeat(220); // ~20 KB with many '@' chars, 0 matching mentions
  const largeWithMatch = `@Ada please review:\n\n${largeNoMatch}\ncc @Grace`;

  const ITERS = 200;
  const t0 = performance.now();
  let lastNoMatch = viewSource({ text: largeNoMatch, mentions });
  for (let i = 1; i < ITERS; i++) {
    lastNoMatch = viewSource({ text: largeNoMatch, mentions });
  }
  const noMatchMs = performance.now() - t0;

  const t1 = performance.now();
  let lastMatch = viewSource({ text: largeWithMatch, mentions });
  for (let i = 1; i < ITERS; i++) {
    lastMatch = viewSource({ text: largeWithMatch, mentions });
  }
  const matchMs = performance.now() - t1;

  // Verify viewDocument plain() preserves exact restoration for code blocks & text.
  const doc = viewDocument(
    {
      blocks: [
        {
          type: "codeBlock",
          language: "ts",
          code: lastMatch.markdown,
        },
      ],
    },
    lastMatch.stands,
  );
  const firstBlock = doc.blocks.at(0);
  expect(firstBlock?.type).toBe("codeBlock");
  if (firstBlock?.type === "codeBlock") {
    expect(firstBlock.code).toBe(largeWithMatch);
  }

  console.log(
    `[bench-viewSource] 200x20KB noMatch=${noMatchMs.toFixed(2)}ms, 200x20KB with2Mentions=${matchMs.toFixed(2)}ms`,
  );

  expect(lastNoMatch.stands).toEqual([]);
  expect(lastNoMatch.markdown).toBe(largeNoMatch);
  expect(lastMatch.stands).toHaveLength(2);
  expect(lastMatch.markdown).not.toBe(largeWithMatch);
});

test("inlineParts caches per DiffRow across virtualized scroll passes and treeOf scales on deep paths", () => {
  const lines = Array.from({ length: 1600 }, (_, i) => {
    const mod = i % 4;
    if (mod === 0) {
      return {
        kind: "context" as const,
        text: `  const unchanged_${i} = ${i};`,
      };
    }
    if (mod === 1) {
      return {
        kind: "del" as const,
        text: `  const value_${i} = computeOldResult(alpha_${i}, beta_${i});`,
      };
    }
    if (mod === 2) {
      return {
        kind: "add" as const,
        text: `  const value_${i} = computeNewResult(alpha_${i}, gamma_${i});`,
      };
    }
    return { kind: "context" as const, text: `  return value_${i};` };
  });

  const view: WorkspaceDiffView = {
    path: "src/large.ts",
    from: null,
    change: "modified",
    plus: 400,
    minus: 400,
    binary: false,
    truncated: false,
    hunks: [
      {
        oldStart: 1,
        oldLines: 1200,
        newStart: 1,
        newLines: 1200,
        heading: "export function big()",
        lines,
      },
    ],
  };

  const reviewed = reviewRows(view, false);
  const diffRows = reviewed.hunks.flatMap((hunk) =>
    hunk.pairs
      .map((pair) => pair.left)
      .filter((row): row is NonNullable<typeof row> => row !== undefined),
  );
  const firstCompared = diffRows.find((row) => row.compare !== undefined);
  if (firstCompared === undefined) {
    throw new Error("expected compared diff row");
  }

  const PASSES = 6;
  const t0 = performance.now();
  let changedRows = 0;
  for (let pass = 0; pass < PASSES; pass++) {
    for (const row of diffRows) {
      if (inlineParts(row) !== undefined) {
        changedRows++;
      }
    }
  }
  const inlineMs = performance.now() - t0;

  // Deep file tree benchmark (3,000 files across nested directories).
  const changes: WorkspaceChangeView[] = [];
  for (let d = 0; d < 60; d++) {
    for (let f = 0; f < 50; f++) {
      changes.push({
        path: `apps/client/src/pages/chat/feature-${String(d).padStart(2, "0")}/nested/module/file-${String(49 - f).padStart(2, "0")}.ts`,
        from: null,
        change: "modified",
        staged: false,
        plus: 1,
        minus: 0,
      });
    }
  }
  const t1 = performance.now();
  let topCount = 0;
  for (let iter = 0; iter < 5; iter++) {
    const built = treeOf(changes);
    const root = built.at(0);
    if (root !== undefined && isFolder(root)) {
      topCount = root.count;
    }
  }
  const treeMs = performance.now() - t1;

  console.log(
    `[bench-diff-tree] inlineParts (${PASSES}x${diffRows.length} rows): ${inlineMs.toFixed(2)}ms, ` +
      `treeOf (5x${changes.length} deep files): ${treeMs.toFixed(2)}ms`,
  );

  expect(changedRows).toBe(PASSES * 800);
  expect(topCount).toBe(3000);
  expect(inlineParts(firstCompared)).toBe(inlineParts(firstCompared));
});
