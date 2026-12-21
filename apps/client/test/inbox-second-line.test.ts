import type { InboxItemView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { inboxSecondLine } from "../src/services/inbox/detail";

function row(extra: Partial<InboxItemView>): InboxItemView {
  return {
    id: "t",
    taskId: "t",
    kind: "review",
    unread: true,
    archived: false,
    snoozeUntil: null,
    held: 0,
    woke: null,
    title: "Ship",
    number: 1,
    detail: "",
    status: "in_review",
    actorAgentId: null,
    conversationId: "c",
    messageId: null,
    at: 0,
    ...extra,
  };
}

test("an agent's action names the agent", () => {
  expect(inboxSecondLine(row({ actorAgentId: "a" }), "Ada").text).toBe(
    "Ada, For you to review",
  );
  // A blank name is nobody, even with a chat to fall back on.
  expect(
    inboxSecondLine(row({ actorAgentId: "a" }), "  ", "website").text,
  ).toBe("For you to review · website");
});

test("nobody's action says what it is, and a task that waits says which chat it is in", () => {
  expect(inboxSecondLine(row({ actorAgentId: null }), "", "website").text).toBe(
    "For you to review · website",
  );
  expect(
    inboxSecondLine(row({ kind: "blocked", actorAgentId: null }), "", "website")
      .text,
  ).toBe("Needs your decision · website");
  // No chat known: only what it is.
  expect(inboxSecondLine(row({ actorAgentId: null }), "", "").text).toBe(
    "For you to review",
  );
  // A kind that does not wait for the person does not name the chat.
  expect(
    inboxSecondLine(row({ kind: "created", actorAgentId: null }), "", "website")
      .text,
  ).toBe("New task");
});

test("a comment is its own words, a snooze come back is the brand line", () => {
  expect(
    inboxSecondLine(row({ kind: "comment", detail: "  looks good  " }), "Ada")
      .text,
  ).toBe("Ada, looks good");
  expect(
    inboxSecondLine(row({ kind: "comment", detail: "  looks good  " }), "", "")
      .text,
  ).toBe("looks good");
  const back = inboxSecondLine(row({ woke: "due", held: 3 }), "Ada", "website");
  expect(back.woke).toBe(true);
  expect(back.text).not.toContain("Ada");
});
