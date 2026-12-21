import type { WireState } from "@yuki/client-contracts/wire";
import { expect, test } from "nsh/test";
import { rowsMoved } from "../src/services/rows-moved";

function state(targets: Record<string, Record<string, unknown>>): WireState {
  const shaped = Object.fromEntries(
    Object.entries(targets).map(([name, sections]) => [
      name,
      { sections, revisions: {}, version: 1 },
    ]),
  );
  return { targets: shaped } as unknown as WireState;
}
const row = (id: string) => ({ id });
const tasks = (activity: string[]) => ({
  task: { id: "t1" },
  activity: activity.map(row),
});
const chat = (messages: number[]) => ({
  transcript: { messages },
});
const chats = (ids: string[]) => ({ list: ids.map(row) });

test("a list that gained, lost or reordered its rows is a change", () => {
  const before = state({ conversations: chats(["c1", "c2"]) });
  expect(
    rowsMoved(before, state({ conversations: chats(["c1", "c2", "c3"]) })),
  ).toBe(true);
  expect(rowsMoved(before, state({ conversations: chats(["c2"]) }))).toBe(true);
  expect(rowsMoved(before, state({ conversations: chats(["c2", "c1"]) }))).toBe(
    true,
  );
});

test("a list whose rows only changed what they say is not a change", () => {
  const before = state({ conversations: chats(["c1", "c2"]) });
  expect(
    rowsMoved(
      before,
      state({ conversations: { list: [row("c1"), row("c2")] } }),
    ),
  ).toBe(false);
});

test("a thing's own detail is not a list, however much it grows", () => {
  const before = state({
    "tasks.t1": tasks(["a1"]),
    "conversations.c1": chat([1]),
    "sessions.s1": chat([1]),
    tasks: { list: [row("t1"), row("t2")] },
  });
  const after = state({
    "tasks.t1": tasks(["a1", "a2", "a3"]),
    "conversations.c1": chat([1, 2, 3, 4]),
    "sessions.s1": chat([1, 2, 3, 4, 5]),
    tasks: { list: [row("t1"), row("t2")] },
  });
  expect(rowsMoved(before, after)).toBe(false);
});

test("a list changing in the same update as a detail still counts once, for the list", () => {
  const before = state({
    "conversations.c1": chat([1]),
    conversations: chats(["c1", "c2"]),
  });
  const after = state({
    "conversations.c1": chat([1, 2]),
    conversations: chats(["c2", "c1"]),
  });
  expect(rowsMoved(before, after)).toBe(true);
});

test("a collection appearing for the first time is a change", () => {
  expect(rowsMoved(state({}), state({ inbox: { items: [row("t1")] } }))).toBe(
    true,
  );
});
