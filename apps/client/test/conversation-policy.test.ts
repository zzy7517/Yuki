import type { MessageView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  conversationCapabilities,
  lastUnreadReply,
  replyContent,
  retryAction,
} from "../src/pages/chat/conversation-policy";
import { conversationQuestions } from "../src/pages/chat/question-row";
import {
  deliveries,
  placeOutgoing,
  removeOutgoing,
  restoreOutgoing,
} from "../src/pages/chat/outbox";

const direct = {
  kind: "group",
  members: 1,
  archived: false,
  connected: true,
  retry: true,
  reset: true,
};
const user: MessageView = {
  id: "u",
  conversationId: "c",
  author: "user",
  kind: "message",
  agentId: null,
  text: "do it",
  seq: 1,
  status: "done",
  revision: 1,
  thinking: "",
  mentions: [],
  replyToId: null,
  rootMessageId: "u",
  data: {},
  createdAt: 1,
  updatedAt: 1,
};
const failed: MessageView = {
  ...user,
  id: "a",
  author: "agent",
  seq: 2,
  status: "failed",
  agentId: "ada",
  replyToId: "u",
};
const ctx = {
  conversationId: "c",
  byId: new Map([[user.id, user]]),
  latestId: "a",
  running: false,
};
const task = { kind: "task", writable: true } as const;

test("reading a progress note cannot skip the reply still being written", () => {
  const reply = { ...failed, status: "working" as const };
  const note = { ...failed, seq: 3, status: "done" as const };
  expect(lastUnreadReply([user, reply, note], 1)).toBeUndefined();
  expect(lastUnreadReply([user, failed, note], 1)).toBe(3);
});

for (const which of ["single", "task"] as const) {
  const access = which === "task" ? task : undefined;
  const capabilities = conversationCapabilities({ ...direct, access });
  const reply = access ? { ...failed, data: { taskRunId: "r" } } : failed;
  const context = { ...ctx, capabilities };
  test(`${which}: retry only the latest failed turn, with its own input`, () => {
    expect(capabilities.writable).toBe(true);
    expect(retryAction(reply, context)).toEqual({
      kind: "turn",
      messageId: "a",
    });
    expect(retryAction(reply, { ...context, running: true })).toBeUndefined();
    expect(
      retryAction(reply, { ...context, latestId: "later" }),
    ).toBeUndefined();
    expect(retryAction({ ...reply, replyToId: null }, context)).toBeUndefined();
    expect(
      retryAction(
        { ...reply, data: { ...reply.data, event: "task_result" } },
        context,
      ),
    ).toBeUndefined();
    for (const state of [
      { connected: false },
      { archived: true },
      { members: 0 },
    ]) {
      expect(
        retryAction(reply, {
          ...ctx,
          capabilities: conversationCapabilities({
            ...direct,
            ...state,
            access,
          }),
        }),
      ).toBeUndefined();
    }
  });
  test(`${which}: an unstarted queued message waits, a steer appears now`, () => {
    const chat = {
      kind: direct.kind,
      steward: "ada",
      members: [
        {
          agentId: "ada",
          status: "working" as const,
          lastSeq: 0,
          sessionId: null,
        },
      ],
    };
    const input = { id: which, text: "input", attachments: [], at: 42 };
    expect(placeOutgoing(input, chat).waitsFor).toEqual([]);
    expect(placeOutgoing({ ...input, mode: "queue" }, chat).waitsFor).toEqual([
      "ada",
    ]);
  });
  test(`${which}: stream text only while active and show the saved answer after stopping`, () => {
    const live = { ...reply, status: "working" as const, text: "saved" };
    const stream = [{ type: "text" as const, id: "tail", text: "stream" }];
    expect(replyContent(live, stream).answer).toBe("stream");
    expect(replyContent({ ...live, status: "stopped" }, stream).answer).toBe(
      "saved",
    );
    expect(replyContent(reply, stream).answer).toBeUndefined();
    expect(lastUnreadReply([user, reply, { ...live, seq: 3 }], 1)).toBe(2);
    expect(
      lastUnreadReply([user, reply, { ...live, seq: 3 }], 2),
    ).toBeUndefined();
  });
}
test("only ordinary conversations can fall back to rewind and change context", () => {
  const plain = conversationCapabilities({ ...direct, retry: false });
  expect(retryAction(failed, { ...ctx, capabilities: plain })?.kind).toBe(
    "rewind",
  );
  expect(plain.commands).toBe(true);
  const managed = conversationCapabilities({
    ...direct,
    retry: false,
    access: task,
  });
  expect(managed.retry).toBe("none");
  expect(managed.reset).toBe(false);
  expect(managed.commands).toBe(false);
  expect(managed.rewrite).toBe(false);
  expect(managed.group).toBe(false);
  expect(managed.panel).toBe(false);
  expect(conversationCapabilities({ ...direct, members: 2 }).commands).toBe(
    false,
  );
});
test("reported answers stay visible while closing and cannot be retried", () => {
  const reported = {
    ...failed,
    data: { taskRunId: "run", taskReport: true },
    text: "summary",
  };
  const working = { ...reported, status: "working" as const };
  expect(replyContent(working).answer).toBe("summary");
  const closing = { type: "text" as const, id: "tail", text: "closing" };
  expect(replyContent(working, [closing])).toMatchObject({
    steps: [{ type: "text", text: "summary" }],
    answer: "closing",
  });
  const capabilities = conversationCapabilities({ ...direct, access: task });
  expect(retryAction(reported, { ...ctx, capabilities })).toBeUndefined();
  expect(retryAction(failed, { ...ctx, capabilities })).toBeUndefined();
});
test("read-only tasks retain pagination, legacy snapshots never call chat history", () => {
  const locked = conversationCapabilities({
    ...direct,
    access: { kind: "task", writable: false },
  });
  const snapshot = conversationCapabilities({
    ...direct,
    access: { kind: "snapshot", target: "tasks.t" },
  });
  expect(locked.history).toBe(true);
  expect(snapshot.history).toBe(false);
  for (const cap of [locked, snapshot]) {
    expect(cap.compose).toBe(false);
    expect(cap.retry).toBe("none");
    expect(cap.rewrite).toBe(false);
  }
});
test("route questions once per id and preserve the oldest question for shortcuts", () => {
  const pending = {
    id: "d",
    replyId: null,
    conversationId: "source",
    sessionId: "s",
    createdAt: 1,
  };
  const native = {
    ...pending,
    id: "n",
    replyId: "a",
    conversationId: "c",
    createdAt: 2,
  };
  const selected = conversationQuestions(
    [
      native,
      pending,
      native,
      { ...pending, id: "other", sessionId: "outside" },
    ],
    "c",
    [{ sessionId: "s" }],
  );
  expect(selected.strip).toEqual([native]);
  expect(selected.standalone).toEqual([pending]);
  expect(selected.first).toEqual(pending);
  expect(conversationQuestions([pending], "source").strip).toEqual([pending]);
});

test("a stored task report and final answer share one row without losing distinct text", () => {
  const report = "Tests passed. Keep the existing migration.";
  const message = { ...failed, status: "done" as const, text: report };
  const saved = (...texts: string[]) =>
    replyContent({
      ...message,
      data: {
        taskReport: true,
        process: texts.map((text) => ({ type: "text", text })),
      },
    });
  expect(saved()).toEqual({ steps: [], answer: report });
  expect(saved(" ")).toEqual({ steps: [], answer: report });
  expect(saved(report)).toEqual({ steps: [], answer: report });
  expect(saved(report, "Done.")).toEqual({
    steps: [],
    answer: `${report}\n\nDone.`,
  });
  expect(saved("Tests passed.")).toMatchObject({
    steps: [{ type: "text", text: report }],
    answer: "Tests passed.",
  });
  expect(
    replyContent({
      ...message,
      data: {
        process: [
          { type: "text", text: "Earlier note." },
          { type: "text", text: report },
        ],
      },
    }),
  ).toMatchObject({
    steps: [{ type: "text", text: "Earlier note." }],
    answer: report,
  });
});

test("a note repeated by the adjacent finish_task appears once", () => {
  const text = "Ready for review.";
  const note = { type: "text", text };
  const call = { type: "tool", id: "finish" };
  const saved = (...process: object[]) =>
    replyContent({
      ...failed,
      status: "done",
      text,
      data: {
        taskReport: true,
        process,
        activity: [
          { id: "finish", name: "mcp__yuki__finish_task", status: "completed" },
        ],
      },
    });
  expect(saved(note, call)).toMatchObject({ steps: [call], answer: text });
  expect(
    saved(note, call, { type: "text", text: "Details below." }),
  ).toMatchObject({
    steps: [note, call],
    answer: "Details below.",
  });
  expect(saved(note, { type: "steer" }, call)).toMatchObject({
    steps: [note, { type: "steer" }, call],
    answer: text,
  });
});

test("an offline backlog checks each delivery ID a bounded number of times", () => {
  let reads = 0;
  const outgoing = Array.from({ length: 128 }, (_, index) => ({
    get id() {
      reads += 1;
      return String(index);
    },
    at: index,
    text: String(index),
    waitsFor: [],
    attachments: [],
  }));
  const rows = deliveries({
    outgoing,
    landed: { "1": { message: outgoing[1], held: ["ada"] } },
    shown: new Set(["0"]),
  });
  expect(rows.length).toBe(outgoing.length - 1);
  expect(rows[0]?.waitsFor).toEqual(["ada"]);
  expect(reads).toBeLessThan(outgoing.length * 6);
});

test("a finished send no longer dictates placement when an old draft is restored", () => {
  const pending = placeOutgoing(
    { id: "saved", text: "hello", attachments: [] },
    { kind: "group", members: [], steward: null },
  );
  expect(restoreOutgoing(pending).waitsFor).toEqual([]);
  expect(removeOutgoing([pending], pending.id)).toEqual([]);
  expect(restoreOutgoing(pending).waitsFor).toBeUndefined();
});

test("a working row keeps running tools and yields to a declared session boundary", () => {
  const row = {
    ...failed,
    status: "working" as const,
    text: "partial",
    data: {
      process: [{ type: "tool", id: "call" }],
      activity: [{ id: "call", name: "read", status: "running" }],
    },
  };
  expect(replyContent(row)).toMatchObject({
    steps: [{ type: "tool", status: "running" }],
    answer: "partial",
  });
  expect(replyContent({ ...row, status: "queued" })).toEqual({
    steps: [],
    answer: "",
  });
  expect(replyContent({ ...row, data: { ...row.data, runFrom: 8 } })).toEqual({
    steps: [],
    answer: "",
  });
});
