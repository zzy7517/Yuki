import type { MessageView } from "@eta/client-contracts";
import { describe, expect, it } from "vitest";
import { messageHandoff } from "../src/conversations/handoff";

function row(
  input: Partial<MessageView> & { id: string; seq: number },
): MessageView {
  return {
    conversationId: "c",
    kind: "message",
    author: "user",
    agentId: null,
    text: "",
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: {},
    createdAt: 0,
    updatedAt: 0,
    ...input,
  };
}

const nameOf = (message: MessageView): string =>
  message.author === "user"
    ? "the user"
    : message.agentId === "ada"
      ? "Ada"
      : "Bob";

describe("handing a conversation to the agent who just took the seat", () => {
  it("includes every message in full, including a long one and the tool call on a reply", () => {
    const long = "y".repeat(5_000);
    const output = "z".repeat(3_000);
    const rows = Array.from({ length: 120 }, (_, at) =>
      row({ id: `m${at}`, seq: at + 1, text: `message ${at}` }),
    );
    rows[4] = row({
      id: "m4",
      seq: 5,
      author: "agent",
      agentId: "ada",
      text: long,
      data: {
        process: [
          { type: "thinking", text: "let me look" },
          { type: "tool", id: "c1" },
        ],
        activity: [
          {
            id: "c1",
            name: "Bash",
            input: { command: "ls" },
            output,
            status: "completed",
          },
        ],
      },
    });
    const trigger = row({ id: "now", seq: 121, text: "your turn" });
    const told = messageHandoff({
      me: "bob",
      meName: "Bob",
      rows: [...rows, trigger],
      trigger,
      nameOf,
    });
    expect(told).toBeDefined();
    expect(told!.text).toContain("message 0");
    expect(told!.text).toContain("message 119");
    expect(told!.text).toContain(long);
    expect(told!.text).toContain("let me look");
    expect(told!.text).toContain('{"command":"ls"}');
    expect(told!.text).toContain(output);
    expect(told!.text).toContain("your turn");
    expect(told!.text).not.toContain("left out");
    expect(told!.seen).toBe(121);
  });

  it("leaves out messages from before a context clear", () => {
    const trigger = row({ id: "now", seq: 4, text: "fresh" });
    const told = messageHandoff({
      me: "ada",
      meName: "Ada",
      rows: [
        row({ id: "u", seq: 1, text: "old secret" }),
        row({
          id: "sys",
          seq: 2,
          kind: "system",
          author: "system",
          text: "Context cleared. New session.",
          data: { event: "context_cleared" },
        }),
        row({
          id: "a",
          seq: 3,
          author: "agent",
          agentId: "bob",
          text: "after",
        }),
        trigger,
      ],
      trigger,
      nameOf,
    });
    expect(told!.text).toContain("after");
    expect(told!.text).toContain("fresh");
    expect(told!.text).not.toContain("old secret");
  });

  it("is absent when the new message is the whole conversation", () => {
    const trigger = row({ id: "now", seq: 1, text: "hello" });
    expect(
      messageHandoff({
        me: "ada",
        meName: "Ada",
        rows: [trigger],
        trigger,
        nameOf,
      }),
    ).toBeUndefined();
  });
});
