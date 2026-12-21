import type {
  ConversationSummary,
  InboxItemView,
} from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  islandRowCap,
  islandRowOpens,
  islandView,
  type IslandRow,
} from "../src/services/island";

// The line at the top of the window (docs/DESIGN.md §17). It says unread tasks and unread
// group chats, nothing else: one of them is named by the capsule, more than one are counted.

const now = 1_000_000;

function chat(
  id: string,
  unread: number,
  extra: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    projectId: "project",
    kind: "group",
    name: `Chat ${id}`,
    archived: false,
    stewardId: null,
    participants: [],
    lastSeq: unread,
    readSeq: 0,
    unread,
    preview: "",
    lastMessageAt: now - 1_000,
    createdAt: 0,
    updatedAt: now - 1_000,
    ...extra,
  };
}

function row(id: string, extra: Partial<InboxItemView> = {}): InboxItemView {
  return {
    id,
    taskId: `task-${id}`,
    kind: "review",
    unread: true,
    archived: false,
    snoozeUntil: null,
    held: 0,
    woke: null,
    title: `Row ${id}`,
    number: 7,
    detail: "",
    status: null,
    actorAgentId: "ada",
    conversationId: "chat-1",
    messageId: null,
    at: now - 1_000,
    ...extra,
  };
}

const idle = { conversations: [], inbox: [], now };

test("nothing unread: the line is not drawn", () => {
  expect(islandView(idle)).toBeUndefined();
  expect(
    islandView({
      ...idle,
      conversations: [chat("c1", 0), chat("captain", 4, { kind: "captain" })],
      inbox: [row("read", { unread: false }), row("draft", { taskId: null })],
    }),
  ).toBeUndefined();
});

test("unread tasks come before unread group chats", () => {
  const view = islandView({
    ...idle,
    conversations: [chat("c1", 3)],
    inbox: [row("r1"), row("r2", { kind: "comment", at: now })],
  });
  expect(view?.groups.map((group) => [group.phase, group.count])).toEqual([
    ["tasks", 2],
    ["chats", 1],
  ]);
  expect(view?.lead.phase).toBe("tasks");
  expect(view?.total).toBe(3);
});

test("one task is said once, and a snoozed or archived row is not unread", () => {
  const view = islandView({
    ...idle,
    inbox: [
      row("new", { taskId: "task-1", title: "Newer", at: now }),
      row("old", { taskId: "task-1", title: "Older", at: now - 5_000 }),
      row("later", { snoozeUntil: now + 1_000 }),
      row("away", { archived: true }),
    ],
  });
  expect(view?.groups).toEqual([
    {
      phase: "tasks",
      count: 1,
      rows: [
        {
          id: "task:task-1",
          kind: "task",
          title: "Newer",
          number: "#7",
          taskId: "task-1",
          conversationId: null,
          messageId: null,
        },
      ],
    },
  ]);
});

test("an unread group is the one that spoke most recently, and a running chat with nothing unread is not said", () => {
  const view = islandView({
    ...idle,
    conversations: [
      chat("old", 1, { lastMessageAt: now - 9_000, name: "Old" }),
      chat("new", 2, { lastMessageAt: now, name: "New" }),
      chat("quiet", 0),
      chat("filed", 5, { archived: true }),
    ],
  });
  expect(view?.lead.rows.map((line) => line.title)).toEqual(["New", "Old"]);
  expect(view?.lead.rows[0]?.number).toBe("2");
});

test("a group lists a few rows and counts the rest", () => {
  const view = islandView({
    ...idle,
    inbox: ["a", "b", "c", "d"].map((id, index) =>
      row(id, { taskId: `task-${id}`, at: now - index }),
    ),
  });
  expect(view?.groups[0]?.count).toBe(4);
  expect(view?.groups[0]?.rows.length).toBe(islandRowCap);
});

test("a row opens its task or its chat", () => {
  const line = (patch: Partial<IslandRow>): IslandRow => ({
    id: "row",
    kind: "task",
    title: "Ship it",
    number: "#1",
    taskId: "task-1",
    conversationId: null,
    messageId: null,
    ...patch,
  });
  expect(islandRowOpens(line({ taskId: null, conversationId: null }))).toBe(
    false,
  );
  expect(islandRowOpens(line({}))).toBe(true);
  expect(
    islandRowOpens(line({ kind: "chat", taskId: null, conversationId: "c1" })),
  ).toBe(true);
});
