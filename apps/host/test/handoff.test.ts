import { expectPresent } from "../../../test/expect-present";
import type { MessageView } from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import { messageHandoff, projectHandoff } from "../src/conversations/handoff";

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
  it("bounds cold-start history to 80 rows and 100k chars while stripping thinking and raw tool payloads", () => {
    const long = "y".repeat(5000);
    const output = "z".repeat(3000);
    const rows = Array.from({ length: 120 }, (_, at) =>
      row({ id: `m${at}`, seq: at + 1, text: `message ${at}` }),
    );
    rows[115] = row({
      id: "m115",
      seq: 116,
      author: "agent",
      agentId: "ada",
      thinking: "secret top-level thinking",
      text: long,
      data: {
        process: [
          { type: "thinking", text: "let me look" },
          { type: "text", text: "visible progress" },
          { type: "tool", id: "c1" },
        ],
        activity: [
          {
            id: "c1",
            name: "Bash",
            input: { command: "ls", path: "src/index.ts" },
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
    expect(expectPresent(told).text).toContain(
      "[Earlier chat history omitted]",
    );
    expect(expectPresent(told).text).not.toContain("message 0");
    expect(expectPresent(told).text).not.toContain("message 39");
    expect(expectPresent(told).text).toContain("message 40");
    expect(expectPresent(told).text).toContain("message 119");
    expect(expectPresent(told).text).toContain("visible progress");
    expect(expectPresent(told).text).toContain(long);
    expect(expectPresent(told).text).toContain("[Bash] src/index.ts");
    expect(expectPresent(told).text).not.toContain("let me look");
    expect(expectPresent(told).text).not.toContain("secret top-level thinking");
    expect(expectPresent(told).text).not.toContain('{"command":"ls"');
    expect(expectPresent(told).text).not.toContain(output);
    expect(expectPresent(told).text).toContain("your turn");
    expect(expectPresent(told).seen).toBe(121);

    // Character budget caps giant single/multi-row transcripts under 100k chars.
    const hugeTrigger = row({ id: "t-huge", seq: 3, text: "continue" });
    const huge = messageHandoff({
      me: "bob",
      meName: "Bob",
      rows: [
        row({ id: "h1", seq: 1, text: "a".repeat(60_000) }),
        row({ id: "h2", seq: 2, text: `start${"b".repeat(120_000)}end` }),
        hugeTrigger,
      ],
      trigger: hugeTrigger,
      nameOf,
    });
    expect(huge).toBeDefined();
    expect(expectPresent(huge).text.length).toBeLessThanOrEqual(100_000);
    expect(expectPresent(huge).text).toContain(
      "[Earlier chat history omitted]",
    );
    expect(expectPresent(huge).text).toContain("[Message truncated]");
    expect(expectPresent(huge).text).toContain("continue");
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
    expect(expectPresent(told).text).toContain("after");
    expect(expectPresent(told).text).toContain("fresh");
    expect(expectPresent(told).text).not.toContain("old secret");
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

it("bounds switch history, omits private tool details, and honors a clear by the previous agent", () => {
  const history = [
    row({ id: "old", seq: 1, text: "old secret" }),
    row({
      id: "clear",
      seq: 2,
      kind: "system",
      data: { event: "context_cleared", agents: ["ada"] },
    }),
    row({
      id: "new",
      seq: 3,
      author: "agent",
      agentId: "ada",
      text: "visible",
      thinking: "hidden",
      data: {
        process: [
          { type: "text", text: "reading" },
          { type: "thinking", text: "hidden" },
        ],
        activity: [
          { name: "Read", input: { file_path: "alpha.ts" }, output: "secret" },
        ],
      },
    }),
  ];
  const text = projectHandoff(history, true, nameOf);
  expect(text).toContain("Ada: reading\n[Read] alpha.ts\nvisible");
  expect(text).not.toMatch(/secret|hidden|omitted/u);
  const long = projectHandoff(
    [
      row({ id: "a", seq: 1, text: `start${"a".repeat(120_000)}end` }),
      row({
        id: "b",
        seq: 2,
        kind: "system",
        text: "Ada → Bob",
        data: { event: "agent_switched" },
      }),
    ],
    false,
    nameOf,
  );
  expect(long.length).toBeLessThanOrEqual(100_000);
  expect(long).toMatch(/start.*\n.*truncated.*\n.*end/u);
});
