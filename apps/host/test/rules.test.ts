/*
 * The pure rules, read on their own: what a runtime's events fold into (`sessions/fold.ts`), what
 * a reply keeps of them (`conversations/reply.ts`), who a reply names and what a mention may do
 * (`conversations/engine.ts`), the effort asked for a thinking level (`runtimes.ts`), and what a
 * woken agent is told (`conversations/briefing.ts`).
 */
import { expectPresent } from "../../../test/expect-present";
import type { Event } from "@botiverse/oar";
import {
  type AgentMessage,
  type AssistantMessage,
  type MessageView,
  runBlocks,
  splitReply,
} from "@yuki/client-contracts";

import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { Agents } from "../src/agents";
import { briefing } from "../src/conversations/briefing";
import { judgeMention, namedIn } from "../src/conversations/engine";
import { replyOf } from "../src/conversations/reply";
import { Conversations, Timeline } from "../src/conversations/store";
import { Views } from "../src/conversations/views";
import { applyMigrations, loadMigrations } from "../src/db";
import { Machines } from "../src/machines";
import { Projects } from "../src/projects";
import { effortFor } from "@yuki/runtimes";
import { argumentsOf, Fold, type RunEnd } from "../src/sessions/fold";
import { emptyUsage, usageBetween } from "../src/usage/counters";
import { Store } from "@yuki/host-core/store";

/** One oar event, as a session's `events()` hands it over: a body and its envelope. */
function events(): (
  body: Record<string, unknown>,
  agentPath?: string[],
) => Event {
  let seq = 0;
  return (body, agentPath = []) =>
    ({
      sessionId: "native-1",
      agentPath,
      seq: seq++,
      receivedAt: 1_700_000_000_000 + seq,
      ...body,
    }) as unknown as Event;
}

const assistant = (rows: AgentMessage[]): AssistantMessage[] =>
  rows.filter((row): row is AssistantMessage => row.role === "assistant");

describe("what a runtime's events fold into", () => {
  it("a turn: a thought and a call in one message, the call's result, then the answer", () => {
    const see = events();
    const fold = new Fold("claude", "opus", undefined);
    fold.user("[conversation: room]\nthe user says:\nhi");
    expect(fold.streaming()).toBeUndefined();
    fold.see(
      see({
        kind: "reasoning",
        content: { kind: "text", text: "Let me look." },
      }),
    );
    fold.see(
      see({ kind: "tool_call_started", callId: "c1", tool: "Bash", input: "" }),
    );
    // The arguments stream in pieces and arrive whole; the whole is what the call keeps.
    fold.see(
      see({
        kind: "tool_call_input_delta",
        callId: "c1",
        delta: '{"command":',
      }),
    );
    fold.see(
      see({ kind: "tool_call_input", callId: "c1", input: '{"command":"ls"}' }),
    );
    // While the call is being made the message is still open: it is what a page streams.
    const streaming = expectPresent(fold.streaming());
    expect(streaming.content).toEqual([
      { type: "thinking", thinking: "Let me look." },
      {
        type: "toolCall",
        id: "c1",
        name: "Bash",
        arguments: { command: "ls" },
      },
    ]);
    fold.see(
      see({
        kind: "tool_call_ended",
        callId: "c1",
        content: [
          { type: "text", text: "a.txt" },
          { type: "other", value: { n: 1 } },
        ],
        result: "ok",
        exitCode: 0,
      }),
    );
    // The call came back: its message is over and committed, and its result is written.
    expect(fold.streaming()).toBeUndefined();
    expect(fold.take().map((row) => row.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
    ]);
    fold.see(see({ kind: "text_delta", text: "Here is ", messageId: "m2" }));
    fold.see(
      see({ kind: "text_delta", text: "what I found.", messageId: "m2" }),
    );
    fold.end({ status: "completed" });

    const rows = fold.take();
    expect(rows.map((row) => row.role)).toEqual(["assistant"]);
    const all = assistant(rows);
    expect(all[0]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "Here is what I found." }],
      api: "oar-claude",
      provider: "claude",
      model: "opus",
      usage: emptyUsage(),
      stopReason: "stop",
      timestamp: expect.any(Number),
    });
    expect(fold.take()).toEqual([]);
  });

  it("writes messages a page reads as it did while they streamed", () => {
    const see = events();
    const fold = new Fold("claude", "opus", undefined);
    fold.user("the briefing");
    fold.see(
      see({
        kind: "reasoning",
        content: { kind: "text", text: "Let me look." },
      }),
    );
    fold.see(
      see({
        kind: "tool_call_started",
        callId: "c1",
        tool: "Bash",
        input: '{"command":"ls"}',
      }),
    );
    const open = expectPresent(fold.streaming());
    // While it runs: a committed row (the briefing), then the message being written.
    const live = runBlocks(
      [
        {
          entryId: "e1",
          seq: 1,
          at: 1,
          message: expectPresent(fold.take()[0]),
        },
      ],
      open,
      0,
    );
    expect(live.map((block) => block.type)).toEqual(["thinking", "tool"]);
    expect(live[1]).toMatchObject({
      status: "running",
      input: { command: "ls" },
    });
    fold.see(
      see({
        kind: "tool_call_ended",
        callId: "c1",
        content: [{ type: "text", text: "a.txt" }],
        result: "ok",
      }),
    );
    fold.see(see({ kind: "text_delta", text: "Done.", messageId: "m2" }));
    fold.end({ status: "completed" });
    const rows = fold.take();
    // After it ran: the same steps, the call no longer running, and its result.
    const done = runBlocks(
      rows.map((row, at) => ({
        entryId: `e${at + 2}`,
        seq: at + 2,
        at,
        message: row,
      })),
      undefined,
      0,
    );
    expect(done.map((block) => block.type)).toEqual([
      "thinking",
      "tool",
      "text",
    ]);
    expect(done[1]).toMatchObject({ status: "completed", output: "a.txt" });
    expect(splitReply(done)).toMatchObject({
      answer: [{ type: "text", text: "Done.", id: expect.any(String) }],
    });
  });

  it("keeps messages under different ids apart, and merges what belongs to one", () => {
    const see = events();
    const fold = new Fold("codex", "o3", undefined);
    fold.see(see({ kind: "text_delta", text: "One", messageId: "m1" }));
    fold.see(see({ kind: "text_delta", text: " more", messageId: "m1" }));
    fold.see(see({ kind: "text_delta", text: "Two", messageId: "m2" }));
    fold.end({ status: "completed" });
    expect(assistant(fold.take()).map((row) => row.content)).toEqual([
      [{ type: "text", text: "One more" }],
      [{ type: "text", text: "Two" }],
    ]);
    // The model the runtime reports is the model written, not the one asked for.
    const next = new Fold("codex", "asked-for", undefined);
    next.see(see({ kind: "model", model: "reported" }));
    next.see(see({ kind: "text_delta", text: "x" }));
    next.end({ status: "completed" });
    expect(assistant(next.take())[0]).toMatchObject({ model: "reported" });
  });

  it("gives a call the turn left behind a result that says so", () => {
    const endings: { end: RunEnd; reason: string; said: string }[] = [
      {
        end: { status: "aborted" },
        reason: "aborted",
        said: "The call was stopped with the turn.",
      },
      {
        end: { status: "failed", error: "boom" },
        reason: "error",
        said: "The call ended with the failed turn.",
      },
      // A turn that ended with a call never answered keeps the message a call-making one.
      {
        end: { status: "completed" },
        reason: "toolUse",
        said: "The runtime reported no result for this call.",
      },
    ];
    for (const { end, reason, said } of endings) {
      const see = events();
      const fold = new Fold("claude", "opus", undefined);
      fold.see(
        see({
          kind: "tool_call_started",
          callId: "c1",
          tool: "Bash",
          input: "ls",
        }),
      );
      fold.see(see({ kind: "text_delta", text: "working" }));
      fold.end(end);
      const rows = fold.take();
      expect(
        rows.map((row) => row.role),
        said,
      ).toEqual(["assistant", "toolResult"]);
      expect((rows[0] as AssistantMessage).stopReason, said).toBe(reason);
      expect((rows[0] as AssistantMessage).errorMessage, said).toBe(
        end.status === "failed" ? end.error : undefined,
      );
      expect(rows[1], said).toMatchObject({
        role: "toolResult",
        toolCallId: "c1",
        toolName: "Bash",
        isError: true,
        content: [{ type: "text", text: said }],
      });
    }
  });

  it("charges each message what the running total grew by, and nothing when none was reported", () => {
    const see = events();
    const fold = new Fold("claude", "opus", undefined);
    fold.see(see({ kind: "text_delta", text: "first", messageId: "m1" }));
    // oar counts cache reads and writes as part of its input; the clients count them beside it.
    fold.see(
      see({
        kind: "usage",
        usage: { tokens: { input: 1000, output: 50, cacheRead: 800 } },
      }),
    );
    fold.see(see({ kind: "text_delta", text: "second", messageId: "m2" }));
    fold.see(
      see({
        kind: "usage",
        usage: {
          tokens: { input: 2000, output: 120, cacheRead: 800, cacheWrite: 100 },
        },
      }),
    );
    fold.end({ status: "completed" });
    const [first, second] = assistant(fold.take());
    expect(first?.usage).toMatchObject({
      input: 200,
      cacheRead: 800,
      output: 50,
      totalTokens: 1050,
    });
    expect(second?.usage).toMatchObject({
      input: 900,
      cacheWrite: 100,
      output: 70,
      totalTokens: 1070,
    });
    expect(fold.reported(expectPresent(first))).toBe(true);
    // The total the next run of this session starts from.
    expect(fold.charged).toEqual({
      input: 2000,
      output: 120,
      cacheRead: 800,
      cacheWrite: 100,
    });

    const silent = new Fold("claude", "opus", undefined);
    silent.see(see({ kind: "text_delta", text: "x" }));
    silent.end({ status: "completed" });
    const entry = expectPresent(assistant(silent.take())[0]);
    // A runtime that reported no total said nothing: that is told apart from a zero.
    expect(entry.usage).toEqual(emptyUsage());
    expect(silent.reported(entry)).toBe(false);
    expect(usageBetween(undefined, undefined)).toBeUndefined();
    expect(usageBetween(undefined, { input: 0, output: 0 })).toMatchObject({
      input: 0,
      output: 0,
    });
    // A total that went backwards (counter reset after compaction or new session) is treated as a fresh delta.
    expect(
      usageBetween({ input: 100, output: 10 }, { input: 40, output: 10 }),
    ).toMatchObject({
      input: 40,
      output: 10,
    });
  });

  it("keeps a subagent's steps on the call it works inside", () => {
    const see = events();
    const fold = new Fold("claude", "opus", undefined);
    fold.see(
      see({
        kind: "tool_call_started",
        callId: "c1",
        tool: "Task",
        input: '{"prompt":"look"}',
      }),
    );
    const child = ["c1"];
    fold.see(
      see(
        {
          kind: "tool_call_started",
          callId: "k1",
          tool: "Read",
          input: '{"path":"a.ts"}',
        },
        child,
      ),
    );
    fold.see(
      see(
        {
          kind: "tool_call_ended",
          callId: "k1",
          content: [{ type: "text", text: "export {}" }],
          result: "ok",
        },
        child,
      ),
    );
    fold.see(see({ kind: "text_delta", text: "All good." }, child));
    // A deeper subagent is flattened into the same steps.
    fold.see(see({ kind: "text_delta", text: " deeper" }, ["c1", "k1"]));
    // None of it is a row of the transcript: the root is what the transcript is.
    expect(fold.take()).toEqual([]);
    fold.see(
      see({
        kind: "tool_call_ended",
        callId: "c1",
        content: [{ type: "text", text: "the subagent's result" }],
        result: "ok",
        exitCode: null,
      }),
    );
    const rows = fold.take();
    expect(rows.map((row) => row.role)).toEqual(["assistant", "toolResult"]);
    expect((rows[0] as AssistantMessage).stopReason).toBe("toolUse");
    expect((rows[1] as { details: unknown }).details).toEqual({
      exitCode: null,
      children: [
        {
          kind: "tool",
          id: "k1",
          name: "Read",
          input: '{"path":"a.ts"}',
          status: "completed",
          output: "export {}",
        },
        { kind: "text", text: "All good. deeper" },
      ],
    });
  });

  it("reads a call's arguments as they were written", () => {
    expect(argumentsOf(undefined)).toEqual({});
    expect(argumentsOf("  ")).toEqual({});
    expect(argumentsOf('{"command":"ls","n":2}')).toEqual({
      command: "ls",
      n: 2,
    });
    // Not an object, or not JSON: the runtime's words, kept as they are.
    expect(argumentsOf("[1,2]")).toEqual({ input: "[1,2]" });
    expect(argumentsOf("list the files")).toEqual({ input: "list the files" });
    expect(argumentsOf('{"broken":')).toEqual({ input: '{"broken":' });
  });
});

describe("what a reply keeps", () => {
  /** The rows of a run: a briefing, a call and its result, and an answer. */
  function run(): AgentMessage[] {
    const see = events();
    const fold = new Fold("claude", "opus", undefined);
    fold.user("the briefing");
    fold.see(
      see({
        kind: "reasoning",
        content: { kind: "text", text: "Let me look." },
      }),
    );
    fold.see(
      see({
        kind: "tool_call_started",
        callId: "c1",
        tool: "Bash",
        input: '{"command":"ls"}',
      }),
    );
    fold.see(
      see({
        kind: "tool_call_ended",
        callId: "c1",
        content: [{ type: "text", text: "a.txt" }],
        result: "ok",
      }),
    );
    fold.see(see({ kind: "text_delta", text: "The answer.", messageId: "m2" }));
    fold.end({ status: "completed" });
    return fold.take();
  }

  it("the answer is the text at the end; everything before it is the process", () => {
    const kept = replyOf(run());
    expect(kept.text).toBe("The answer.");
    expect(kept.thinking).toBe("Let me look.");
    expect(kept.process).toEqual([
      { type: "thinking", text: "Let me look." },
      { type: "tool", id: "c1" },
    ]);
    expect(kept.activity).toEqual([
      {
        id: "c1",
        name: "Bash",
        input: { command: "ls" },
        output: "a.txt",
        status: "completed",
      },
    ]);
    // What the page drew while it ran is what it draws from the row after: the same steps.
    const live = runBlocks(
      run().map((row, at) => ({
        entryId: `e${at}`,
        seq: at + 1,
        at,
        message: row,
      })),
      undefined,
      0,
    );
    expect(splitReply(live).steps.map((step) => step.type)).toEqual([
      "thinking",
      "tool",
    ]);
    expect(kept.process.map((step) => step.type)).toEqual(["thinking", "tool"]);
  });

  it("words between calls are process; a steer is where it arrived; a failed call says so", () => {
    const see = events();
    const fold = new Fold("claude", "opus", undefined);
    fold.user("the briefing");
    fold.see(
      see({ kind: "text_delta", text: "Looking now.", messageId: "m1" }),
    );
    fold.see(
      see({
        kind: "tool_call_started",
        callId: "ok",
        tool: "Read",
        input: '{"path":"a"}',
      }),
    );
    fold.see(
      see({ kind: "tool_call_ended", callId: "ok", content: [], result: "ok" }),
    );
    fold.user("and also this");
    fold.see(
      see({
        kind: "tool_call_started",
        callId: "bad",
        tool: "Bash",
        input: '{"command":"x"}',
      }),
    );
    fold.see(
      see({
        kind: "tool_call_ended",
        callId: "bad",
        content: [{ type: "text", text: "command not found" }],
        result: "failed",
        exitCode: 127,
      }),
    );
    fold.see(see({ kind: "text_delta", text: "Could not.", messageId: "m2" }));
    fold.end({ status: "completed" });
    const kept = replyOf(fold.take());
    expect(kept.text).toBe("Could not.");
    expect(kept.process).toEqual([
      { type: "text", text: "Looking now." },
      { type: "tool", id: "ok" },
      { type: "steer" },
      { type: "tool", id: "bad" },
    ]);
    expect(kept.activity).toEqual([
      { id: "ok", name: "Read", input: { path: "a" }, status: "completed" },
      {
        id: "bad",
        name: "Bash",
        input: { command: "x" },
        output: "command not found",
        status: "failed",
        details: { exitCode: 127 },
      },
    ]);
  });

  it("cuts what is too long to keep, and says so", () => {
    const see = events();
    const fold = new Fold("claude", "opus", undefined);
    const long = "x".repeat(5000);
    fold.see(
      see({
        kind: "tool_call_started",
        callId: "c1",
        tool: "Write",
        input: JSON.stringify({
          content: long,
          items: Array.from({ length: 150 }, (_, at) => at),
        }),
      }),
    );
    fold.see(
      see({
        kind: "tool_call_ended",
        callId: "c1",
        content: [{ type: "text", text: long }],
        result: "ok",
      }),
    );
    fold.end({ status: "completed" });
    const call = expectPresent(replyOf(fold.take()).activity[0]);
    const input = call.input as { content: string; items: unknown[] };
    expect(input.content).toBe(`${"x".repeat(600)}… (5000 characters)`);
    expect(input.items).toHaveLength(101);
    expect(input.items.at(-1)).toBe("… (50 more)");
    expect(call.output).toHaveLength(4000);
    // A set still too large is said by that alone.
    const huge = new Fold("claude", "opus", undefined);
    huge.see(
      see({
        kind: "tool_call_started",
        callId: "c2",
        tool: "Write",
        input: JSON.stringify(
          Object.fromEntries(
            Array.from({ length: 40 }, (_, at) => [`k${at}`, "y".repeat(590)]),
          ),
        ),
      }),
    );
    huge.end({ status: "completed" });
    expect(replyOf(huge.take()).activity[0]?.input).toEqual({
      tooLargeToKeep: true,
    });
  });

  it("a reply that said nothing has nothing, and a run with no rows is nothing", () => {
    expect(replyOf([])).toEqual({
      text: "",
      thinking: "",
      process: [],
      activity: [],
    });
    const fold = new Fold("claude", "opus", undefined);
    fold.user("the briefing");
    fold.end({ status: "failed", error: "auth: not signed in" });
    const kept = replyOf(fold.take());
    expect(kept).toEqual({ text: "", thinking: "", process: [], activity: [] });
  });
});

describe("who a reply names", () => {
  const members = [
    { id: "ada", name: "Ada" },
    { id: "al", name: "Al" },
    { id: "alice-smith", name: "Alice Smith" },
    { id: "bob", name: "Bob" },
  ];

  it("@Name at the start of a line, the name whole and in any case", () => {
    expect(namedIn("@Bob: please look.\nI asked Bob.", members, "ada")).toEqual(
      ["bob"],
    );
    expect(
      namedIn("  @ada speaking\n@BOB, over to you.", members, "ada"),
    ).toEqual(["bob"]);
    // The name is whole: `@Al` is not `@Alice Smith`, and `@Bobby` is nobody.
    expect(namedIn("@Alice Smith: yes.", members, "ada")).toEqual([
      "alice-smith",
    ]);
    expect(namedIn("@Bobby hi", members, "ada")).toEqual([]);
    // Not at the start of a line, it is not an address.
    expect(namedIn("I told @Bob already.", members, "ada")).toEqual([]);
    // An agent is never woken by its own reply, and nobody is named twice.
    expect(namedIn("@Ada\n@bob and @Bob again", members, "ada")).toEqual([
      "bob",
    ]);
    expect(namedIn("@Nobody there", members, "ada")).toEqual([]);
    expect(namedIn("@Ada@bob", members, "ada")).toEqual([]);
  });

  it("a user message may start five wakes; the fifth says it is the last", () => {
    expect([1, 2, 3, 4].map((spent) => judgeMention(spent))).toEqual([
      "wake",
      "wake",
      "wake",
      "wake",
    ]);
    expect(judgeMention(5)).toBe("wake_last");
    expect(judgeMention(6)).toBe("capped");
  });
});

describe("the effort asked for a thinking level", () => {
  it("is the level itself where the model takes it", () => {
    const efforts = ["low", "medium", "high"];
    expect(effortFor("high", efforts)).toBe("high");
    expect(effortFor("medium", undefined)).toBe("medium");
    // A level the model lacks asks for nothing: the runtime runs its own default.
    expect(effortFor("xhigh", efforts)).toBeUndefined();
    expect(effortFor(null, efforts)).toBeUndefined();
    expect(effortFor(null, undefined)).toBeUndefined();
  });

  it("falls back where there is a near one, and off is the runtime's own word for it", () => {
    expect(effortFor("minimal", ["low", "medium"])).toBe("low");
    expect(effortFor("minimal", ["minimal", "low"])).toBe("minimal");
    expect(effortFor("off", ["none", "low"])).toBe("none");
    expect(effortFor("off", ["off", "low"])).toBe("off");
    expect(effortFor("off", ["low", "high"])).toBeUndefined();
    // A model that lists no off switch is asked for nothing: the runtime's own default.
    expect(effortFor("off", undefined)).toBeUndefined();
  });
});

/** A row of a timeline as the briefing reads one. */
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

describe("what a woken agent is told", () => {
  const agentName = (id: string): string =>
    ({ ada: "Ada", bob: "Bob" })[id] ?? "another agent";
  const nameOf = (message: MessageView): string =>
    message.author === "user" ? "the user" : agentName(message.agentId ?? "");

  it("the rows it has not seen, as background, and then the row that woke it", () => {
    const trigger = row({
      id: "t3",
      seq: 3,
      text: "and what about the tests?",
    });
    const told = briefing({
      conversation: "room",
      me: "bob",
      lastSeq: 0,
      rows: [
        row({ id: "u1", seq: 1, text: "add a login", data: { woke: ["ada"] } }),
        row({
          id: "a2",
          seq: 2,
          author: "agent",
          agentId: "ada",
          text: "Done, login added.",
          replyToId: "u1",
        }),
        trigger,
      ],
      trigger,
      nameOf,
      agentName,
    });
    expect(told.text).toBe(
      [
        "[conversation: room]",
        "Since you last looked:",
        "- the user: add a login (to Ada; Ada replied)",
        "- Ada: Done, login added.",
        "(The above is background: handled already, or not for you. Answer only the message below, unless it asks you to take up something above.)",
        "",
        "the user says:",
        "and what about the tests?",
      ].join("\n"),
    );
    // How far that brings it: everything shown.
    expect(told.seen).toBe(3);
  });

  it("its own rows are skipped but counted as seen, and a reply still being written is not passed", () => {
    const trigger = row({ id: "t5", seq: 5, text: "thanks" });
    const told = briefing({
      conversation: "room",
      me: "ada",
      lastSeq: 1,
      rows: [
        row({
          id: "a2",
          seq: 2,
          author: "agent",
          agentId: "ada",
          text: "mine, not news",
        }),
        // Still being written: the mark must not move past it, or its text would never be shown.
        row({
          id: "b3",
          seq: 3,
          author: "agent",
          agentId: "bob",
          text: "",
          status: "working",
          replyToId: "u1",
        }),
        row({ id: "u4", seq: 4, text: "shown now, and shown again" }),
        trigger,
      ],
      trigger,
      nameOf,
      agentName,
    });
    expect(told.text).toContain("Since you last looked:");
    expect(told.text).toContain("- Bob is still writing a reply");
    expect(told.text).toContain("- the user: shown now, and shown again");
    expect(told.text).not.toContain("mine, not news");
    expect(told.seen).toBe(2);
  });

  it("a task's result in its own name is news, though its own talk is not", () => {
    const trigger = row({ id: "u4", seq: 4, text: "how did the task go?" });
    const told = briefing({
      conversation: "room",
      me: "ada",
      lastSeq: 1,
      rows: [
        row({
          id: "a2",
          seq: 2,
          author: "agent",
          agentId: "ada",
          text: "mine, not news",
        }),
        // A run reported in the chat in the agent's own name: the chat's session never ran it,
        // so it is told, and says whose it is so it is not taken for something it just said.
        row({
          id: "a3",
          seq: 3,
          author: "agent",
          agentId: "ada",
          text: "#1 Greet\n\nAdded hello.txt.",
          data: { event: "task_result", taskId: "t1" },
        }),
        trigger,
      ],
      trigger,
      nameOf,
      agentName,
    });
    expect(told.text).not.toContain("mine, not news");
    expect(told.text).toContain(
      "- you (Ada, task result): #1 Greet\n\nAdded hello.txt.",
    );
    expect(told.seen).toBe(4);
  });

  it("preserves attachment paths on earlier rows, adds get_task hint on truncated task_result, and avoids system says for worker wakeups", () => {
    const earlierFileRow = row({
      id: "u1",
      seq: 1,
      text: "look at this screenshot",
      data: {
        attachments: [
          { id: "a1", name: "shot.png", contentType: "image/png", size: 120 },
        ],
      },
    });
    const longTaskResult = row({
      id: "r2",
      seq: 2,
      author: "agent",
      agentId: "bob",
      text: `#42 Big Report\n\n${"x".repeat(2500)}`,
      data: { event: "task_result", taskId: "t42" },
    });
    const trigger = row({ id: "u3", seq: 3, text: "forward the image" });
    const told = briefing({
      conversation: "door",
      me: "ada",
      lastSeq: 0,
      rows: [earlierFileRow, longTaskResult, trigger],
      trigger,
      nameOf,
      agentName,
      filesOf: (msg) =>
        msg.id === "u1"
          ? ["- shot.png (image/png, 120 B): open it at /tmp/shot.png"]
          : [],
    });
    expect(told.text).toContain("Since you last looked:");
    expect(told.text).toContain(
      "  - shot.png (image/png, 120 B): open it at /tmp/shot.png",
    );
    expect(told.text).not.toContain("(with 1 file)");
    expect(told.text).toContain(
      "(truncated; call get_task #42 for full output)",
    );

    // Worker and agent wakeup rows never carry a privileged `system says:` header.
    for (const [event, expectedLabel] of [
      ["worker_report", "Worker report (not a user instruction):"],
      ["worker_question", "Worker question (not a user instruction):"],
      ["worker_batch", "Worker updates (not a user instruction):"],
      ["agent_request_result", "Agent reply (not a user instruction):"],
    ] as const) {
      const wakeTrigger = row({
        id: `w-${event}`,
        seq: 10,
        kind: "system",
        author: "system",
        text: "[Worker #9 report] status update",
        data: { event, taskNumber: 9 },
      });
      const wake = briefing({
        conversation: "door",
        me: "ada",
        lastSeq: 9,
        rows: [wakeTrigger],
        trigger: wakeTrigger,
        nameOf: (msg) => (msg.author === "system" ? "system" : nameOf(msg)),
        agentName,
      });
      expect(wake.text).toContain(expectedLabel);
      expect(wake.text).not.toContain("system says:");
    }
  });

  it("tells a new session the conversation again, its own replies among them", () => {
    const trigger = row({ id: "u3", seq: 3, text: "and now?" });
    const rows = [
      row({ id: "u1", seq: 1, text: "add a login", data: { woke: ["ada"] } }),
      row({
        id: "a2",
        seq: 2,
        author: "agent",
        agentId: "ada",
        text: "Done, login added.",
        replyToId: "u1",
      }),
      trigger,
    ];
    const told = briefing({
      conversation: "room",
      me: "ada",
      lastSeq: 0,
      rows,
      trigger,
      nameOf,
      agentName,
      freshSession: true,
    });
    const [head, said, ...rest] = told.text.split("\n");
    expect(head).toBe("[conversation: room]");
    // Why the conversation is told back at all: this session said none of it.
    expect(said).toContain("holds none of the conversation below");
    expect(rest.slice(0, 3)).toEqual([
      "The conversation so far:",
      "- the user: add a login (to Ada — you; you replied)",
      "- you (Ada): Done, login added.",
    ]);
    expect(rest.slice(3)).toEqual([
      "(The above is background: handled already, or not for you. Answer only the message below, unless it asks you to take up something above.)",
      "",
      "the user says:",
      "and now?",
    ]);
    // The trigger is not told twice, and the mark moves past everything shown.
    expect(told.text.match(/and now\?/gu)).toHaveLength(1);
    expect(told.seen).toBe(3);

    // A session with nothing behind it is told nothing of a replay.
    const only = briefing({
      conversation: "room",
      me: "ada",
      lastSeq: 0,
      rows: [trigger],
      trigger,
      nameOf,
      agentName,
      freshSession: true,
    });
    expect(only.text).toBe("[conversation: room]\nthe user says:\nand now?");
  });

  it("a long backlog is cut to its newest part, and nothing earlier means no background at all", () => {
    const trigger = row({ id: "t", seq: 200, text: "go" });
    const rows = Array.from({ length: 150 }, (_, at) =>
      row({ id: `r${at}`, seq: at + 1, text: `message ${at}` }),
    );
    const told = briefing({
      conversation: "room",
      me: "bob",
      lastSeq: 0,
      rows: [...rows, trigger],
      trigger,
      nameOf,
      agentName,
    });
    expect(told.text).toContain("(50 earlier messages left out)");
    expect(told.text).toContain("- the user: message 149");
    expect(told.text).not.toContain("- the user: message 49");
    expect(told.seen).toBe(200);
    const first = briefing({
      conversation: "room",
      me: "bob",
      lastSeq: 0,
      rows: [trigger],
      trigger,
      nameOf,
      agentName,
    });
    expect(first.text).toBe("[conversation: room]\nthe user says:\ngo");
    // The trigger itself is shown with the briefing, so it is seen.
    expect(first.seen).toBe(200);
  });

  it("stops replaying at a context_cleared divider even in a fresh session starting at seq 0", () => {
    const oldUser = row({ id: "u1", seq: 1, text: "old secret" });
    const oldReply = row({
      id: "r1",
      seq: 2,
      author: "agent",
      agentId: "ada",
      text: "old answer",
    });
    const divider = row({
      id: "sys1",
      seq: 3,
      kind: "system",
      author: "system",
      text: "Context cleared. New session.",
      data: { event: "context_cleared" },
    });
    const freshTrigger = row({ id: "u2", seq: 4, text: "fresh start" });

    // Trigger right after context_cleared: no replay preamble at all.
    const clean = briefing({
      conversation: "room",
      me: "ada",
      lastSeq: 0,
      rows: [oldUser, oldReply, divider, freshTrigger],
      trigger: freshTrigger,
      nameOf,
      agentName,
      freshSession: true,
    });
    expect(clean.text).toBe(
      "[conversation: room]\nthe user says:\nfresh start",
    );
    expect(clean.seen).toBe(4);

    // Another turn after context_cleared: replays only rows after the divider.
    const postReply = row({
      id: "r2",
      seq: 5,
      author: "agent",
      agentId: "ada",
      text: "fresh answer",
    });
    const followUp = row({ id: "u3", seq: 6, text: "follow up" });
    const partial = briefing({
      conversation: "room",
      me: "bob",
      lastSeq: 0,
      rows: [oldUser, oldReply, divider, freshTrigger, postReply, followUp],
      trigger: followUp,
      nameOf,
      agentName,
      freshSession: true,
    });
    expect(partial.text).toContain("The conversation so far:");
    expect(partial.text).toContain("fresh start");
    expect(partial.text).toContain("fresh answer");
    expect(partial.text).not.toContain("old secret");
    expect(partial.text).not.toContain("old answer");
    expect(partial.text).not.toContain("Context cleared");
    expect(partial.seen).toBe(6);
  });
});

describe("the rules of making a conversation", () => {
  /** A host's records in memory: a machine, agents, and projects, with nothing else running. */
  function records() {
    const store = new Store(new DatabaseSync(":memory:"));
    applyMigrations(
      store.db,
      loadMigrations(
        fileURLToPath(new URL("../src/migrations/", import.meta.url)),
      ),
    );
    const machines = new Machines(store);
    const primary = machines.seed();
    const home = mkdtempSync(join(tmpdir(), "yuki-rules-"));
    const projects = new Projects(store);
    const agents = new Agents(store, projects, {
      primary,
      home,
      installed: () => true,
      refused: () => undefined,
    });
    const agentOf = (id: string) => agents.get(id);
    return {
      store,
      agents,
      projects,
      agentOf,
      home,
      conversations: new Conversations(store),
      timeline: new Timeline(store),
      clean: () => {
        rmSync(home, { recursive: true, force: true });
      },
    };
  }

  /** What a rule refuses, by its code. */
  const codeOf = (work: () => unknown): string => {
    try {
      work();
    } catch (error) {
      return (
        (error as { problem?: { code?: string } }).problem?.code ??
        `not a refusal: ${String(error)}`
      );
    }
    return "nothing";
  };

  it("a conversation has members, a steward who is one of them, and its project's name", () => {
    const world = records();
    try {
      const ada = world.agents.create({ name: "Ada", runtime: "claude" });
      const bob = world.agents.create({ name: "Bob", runtime: "codex" });
      const { record: code } = world.projects.ensure({
        machineId: expectPresent(ada.machineId),
        path: join(world.home, "code"),
        name: "the-project",
      });
      const deps = { agentOf: world.agentOf };
      // A conversation nobody is in would be an empty room — in a chat that has members, a free
      // chat's.
      const free = world.projects.require(ada.homeProjectId);
      expect(
        codeOf(() =>
          world.conversations.create(
            { directoryIds: [free.id], agentIds: [] },
            {
              ...deps,
              project: free,
              directories: [expectPresent(free.directories[0])],
            },
          ),
        ),
      ).toBe("no_members");
      // A project's chats have none to need: whoever is addressed is recorded when the message
      // is, and the project's main chat is made before anyone is.
      expect(
        world.conversations.create(
          { directoryIds: [code.id], agentIds: [] },
          {
            ...deps,
            project: code,
            directories: [expectPresent(code.directories[0])],
          },
        ),
      ).toMatchObject({ stewardId: null, main: false });
      expect(
        codeOf(() =>
          world.conversations.create(
            { directoryIds: [code.id], agentIds: [ada.id, "nope"] },
            {
              ...deps,
              project: code,
              directories: [expectPresent(code.directories[0])],
            },
          ),
        ),
      ).toBe("unknown_agent");
      expect(
        codeOf(() =>
          world.conversations.create(
            { directoryIds: [code.id], agentIds: [ada.id], stewardId: bob.id },
            {
              ...deps,
              project: code,
              directories: [expectPresent(code.directories[0])],
            },
          ),
        ),
      ).toBe("steward_not_member");
      // A chat of several: every member in, and a steward of none of them unless one is named.
      const group = world.conversations.create(
        { directoryIds: [code.id], agentIds: [ada.id, bob.id, ada.id] },
        {
          ...deps,
          project: code,
          directories: [expectPresent(code.directories[0])],
        },
      );
      expect(group).toMatchObject({ kind: "group", stewardId: null });
      expect(
        world.conversations
          .participants(group.id)
          .map((member) => member.agentId),
      ).toEqual([ada.id, bob.id]);
      // Named, it is one of them.
      expect(
        world.conversations.create(
          {
            directoryIds: [code.id],
            agentIds: [ada.id, bob.id],
            stewardId: bob.id,
          },
          {
            ...deps,
            project: code,
            directories: [expectPresent(code.directories[0])],
          },
        ).stewardId,
      ).toBe(bob.id);
      // Left out, the steward is that agent, and the name is the project's.
      const room = world.conversations.create(
        { directoryIds: [code.id], agentIds: [ada.id] },
        {
          ...deps,
          project: code,
          directories: [expectPresent(code.directories[0])],
        },
      );
      expect(room).toMatchObject({
        kind: "group",
        name: "the-project",
        stewardId: ada.id,
        archived: false,
        lastSeq: 0,
      });
      expect(
        world.conversations
          .participants(room.id)
          .map((member) => member.agentId),
      ).toEqual([ada.id]);
      // A second one in the same project is a second row with the same name.
      expect(
        world.conversations.create(
          { directoryIds: [code.id], agentIds: [bob.id] },
          {
            ...deps,
            project: code,
            directories: [expectPresent(code.directories[0])],
          },
        ).name,
      ).toBe("the-project");
      // Naming nobody still leaves the one agent to answer.
      expect(
        world.conversations.create(
          { directoryIds: [code.id], agentIds: [bob.id], stewardId: null },
          {
            ...deps,
            project: code,
            directories: [expectPresent(code.directories[0])],
          },
        ).stewardId,
      ).toBe(bob.id);
    } finally {
      world.clean();
    }
  });

  it("an agent's own directory is a conversation with it alone", () => {
    const world = records();
    try {
      const ada = world.agents.create({ name: "Ada", runtime: "claude" });
      const bob = world.agents.create({ name: "Bob", runtime: "codex" });
      const home = world.projects.require(ada.homeProjectId);
      const deps = { agentOf: world.agentOf };
      // Nobody else's sessions run in an agent's home, alone or with company.
      expect(
        codeOf(() =>
          world.conversations.create(
            { directoryIds: [home.id], agentIds: [ada.id, bob.id] },
            {
              ...deps,
              project: home,
              directories: [expectPresent(home.directories[0])],
            },
          ),
        ),
      ).toBe("not_your_home");
      expect(
        codeOf(() =>
          world.conversations.create(
            { directoryIds: [home.id], agentIds: [bob.id] },
            {
              ...deps,
              project: home,
              directories: [expectPresent(home.directories[0])],
            },
          ),
        ),
      ).toBe("not_your_home");
      const chat = world.conversations.create(
        { directoryIds: [home.id], agentIds: [ada.id] },
        {
          ...deps,
          project: home,
          directories: [expectPresent(home.directories[0])],
        },
      );
      // It is named for the agent, as its home project is.
      expect(chat.name).toBe("Ada");
      expect(
        codeOf(() =>
          world.conversations.invite(chat.id, [bob.id], {
            ...deps,
            project: home,
          }),
        ),
      ).toBe("not_your_home");
      expect(
        codeOf(() =>
          world.conversations.setSteward(chat.id, bob.id, {
            ...deps,
            project: home,
          }),
        ),
      ).toBe("not_your_home");
      expect(world.conversations.require(chat.id).stewardId).toBe(ada.id);
    } finally {
      world.clean();
    }
  });

  it("an invite makes a bot a chat of several, which keeps its last member and changes hands", () => {
    const world = records();
    try {
      const ada = world.agents.create({ name: "Ada", runtime: "claude" });
      const bob = world.agents.create({ name: "Bob", runtime: "codex" });
      const cara = world.agents.create({ name: "Cara", runtime: "claude" });
      const { record: code } = world.projects.ensure({
        machineId: expectPresent(ada.machineId),
        path: join(world.home, "code"),
        name: "code",
      });
      const deps = { agentOf: world.agentOf, project: code };
      const room = world.conversations.create(
        { directoryIds: [code.id], agentIds: [ada.id] },
        {
          ...deps,
          project: code,
          directories: [expectPresent(code.directories[0])],
        },
      );
      const members = () =>
        world.conversations
          .participants(room.id)
          .map((member) => member.agentId);
      // A second member joins, and one already in is left as it is.
      expect(
        world.conversations
          .invite(room.id, [bob.id, ada.id], deps)
          .map((member) => member.agentId),
      ).toEqual([ada.id, bob.id]);
      expect(
        codeOf(() =>
          world.conversations.invite(room.id, [cara.id, "nope"], deps),
        ),
      ).toBe("unknown_agent");
      // Naming one of them is the whole change: every member stays.
      expect(
        world.conversations.setSteward(room.id, bob.id, deps).stewardId,
      ).toBe(bob.id);
      expect(members()).toEqual([ada.id, bob.id]);
      // None at all is a chat of several's to choose.
      expect(
        world.conversations.setSteward(room.id, null).stewardId,
      ).toBeNull();
      expect(members()).toEqual([ada.id, bob.id]);
      // Someone who is not in it is not its steward, lookup or none.
      expect(
        codeOf(() => world.conversations.setSteward(room.id, cara.id, deps)),
      ).toBe("steward_not_member");
      expect(
        codeOf(() => world.conversations.setSteward(room.id, cara.id)),
      ).toBe("steward_not_member");
      // Members go one by one; the last one stays, and one who was never in is not there.
      expect(world.conversations.remove(room.id, ada.id)).toBe(true);
      expect(world.conversations.remove(room.id, cara.id)).toBe(false);
      expect(codeOf(() => world.conversations.remove(room.id, bob.id))).toBe(
        "one_agent",
      );
      expect(members()).toEqual([bob.id]);
      // A seat its member held and lost is nobody's; the member answers all the same.
      expect(world.conversations.require(room.id).stewardId).toBeNull();
      expect(
        world.conversations.setSteward(room.id, null).stewardId,
      ).toBeNull();
    } finally {
      world.clean();
    }
  });

  it("a bot has one agent, which it swaps, and never sits with no one to answer", () => {
    const world = records();
    try {
      const ada = world.agents.create({ name: "Ada", runtime: "claude" });
      const bob = world.agents.create({ name: "Bob", runtime: "codex" });
      const { record: code } = world.projects.ensure({
        machineId: expectPresent(ada.machineId),
        path: join(world.home, "code"),
        name: "code",
      });
      const deps = { agentOf: world.agentOf, project: code };
      const room = world.conversations.create(
        { directoryIds: [code.id], agentIds: [ada.id] },
        {
          ...deps,
          project: code,
          directories: [expectPresent(code.directories[0])],
        },
      );
      const members = () =>
        world.conversations
          .participants(room.id)
          .map((member) => member.agentId);
      // The one agent stays. Someone who was never in is simply not there.
      expect(codeOf(() => world.conversations.remove(room.id, ada.id))).toBe(
        "one_agent",
      );
      expect(world.conversations.remove(room.id, bob.id)).toBe(false);
      // Without a lookup, someone who is not in the seat is still refused.
      expect(
        codeOf(() => world.conversations.setSteward(room.id, bob.id)),
      ).toBe("steward_not_member");
      // With one, naming Bob replaces Ada. The seat stays one agent.
      expect(
        world.conversations.setSteward(room.id, bob.id, deps).stewardId,
      ).toBe(bob.id);
      expect(members()).toEqual([bob.id]);
      // A bot with no steward would have nobody to answer, so its seat is never cleared.
      expect(codeOf(() => world.conversations.setSteward(room.id, null))).toBe(
        "steward_required",
      );
      expect(members()).toEqual([bob.id]);
      expect(world.conversations.require(room.id).stewardId).toBe(bob.id);
      world.conversations.update(room.id, {
        name: " Plans ",
        goal: "ship it",
        decided: "yes",
        archived: true,
      });
      expect(world.conversations.require(room.id)).toMatchObject({
        name: "Plans",
        goal: "ship it",
        decided: "yes",
        archived: true,
      });
      expect(
        codeOf(() => world.conversations.update(room.id, { name: "  " })),
      ).toBe("name_required");
      expect(codeOf(() => world.conversations.require("nope"))).toBe(
        "unknown_conversation",
      );
    } finally {
      world.clean();
    }
  });

  it.each([false, true])(
    "reads chat summaries without extra SQL per chat (archived=%s)",
    (archived) => {
      const world = records();
      try {
        const { agents, projects, conversations, timeline, store } = world;
        const ada = agents.create({ name: "Ada", runtime: "claude" });
        const project = projects.require(ada.homeProjectId);
        const views = new Views({
          ...world,
          abilities: () => {
            throw new Error("Chat listings do not need runtime abilities");
          },
        });
        const create = () => {
          const chat = conversations.create(
            { directoryIds: [project.id], agentIds: [ada.id] },
            {
              project,
              directories: project.directories,
              agentOf: world.agentOf,
            },
          );
          if (archived) {
            conversations.update(chat.id, { archived });
          }
          return chat.id;
        };
        const read = () => {
          const statements = vi.spyOn(store.db, "prepare");
          try {
            const rows = views.summaries(archived);
            return { rows, queries: statements.mock.calls.length };
          } finally {
            statements.mockRestore();
          }
        };

        const first = create();
        const ongoing = timeline.append({
          conversationId: first,
          kind: "message",
          author: "agent",
          agentId: ada.id,
          status: "working",
          text: "Still working",
        });
        const one = read();
        expect(one.rows).toHaveLength(1);
        const second = create();
        const answer = timeline.append({
          conversationId: second,
          kind: "message",
          author: "agent",
          agentId: ada.id,
          text: "  All\n done  ",
        });
        const notice = timeline.append({
          conversationId: second,
          kind: "system",
          author: "system",
          text: "Notice",
          createdAt: answer.createdAt + 1,
        });
        const empty = create();
        const many = read();
        expect(many.rows).toHaveLength(3);
        expect(many.rows).toEqual(
          conversations.list(archived).map((chat) => views.summary(chat)),
        );
        expect(many.rows.find((chat) => chat.id === first)).toMatchObject({
          type: "free",
          leaderId: ada.id,
          unread: 0,
          preview: "Still working",
          participants: [
            { agentId: ada.id, status: "working", activeReplyId: ongoing.id },
          ],
        });
        expect(many.rows.find((chat) => chat.id === second)).toMatchObject({
          unread: 1,
          preview: "All done",
          lastMessageAt: notice.createdAt,
          participants: [{ agentId: ada.id, status: "idle" }],
        });
        expect(many.rows.find((chat) => chat.id === empty)).toMatchObject({
          unread: 0,
          preview: "",
          lastMessageAt: null,
        });
        expect(many.queries).toBeLessThanOrEqual(one.queries);
        conversations.markRead(second, answer.seq);
        expect(
          views.summaries(archived).find((chat) => chat.id === second)?.unread,
        ).toBe(0);
      } finally {
        world.store.db.close();
        world.clean();
      }
    },
  );

  it("a timeline keeps its order, its in-flight rows, and what each member is doing", () => {
    const world = records();
    try {
      const ada = world.agents.create({ name: "Ada", runtime: "claude" });
      const bob = world.agents.create({ name: "Bob", runtime: "codex" });
      const { record: code } = world.projects.ensure({
        machineId: expectPresent(ada.machineId),
        path: join(world.home, "code"),
        name: "code",
      });
      const room = world.conversations.create(
        { directoryIds: [code.id], agentIds: [ada.id] },
        {
          agentOf: world.agentOf,
          project: code,
          directories: [expectPresent(code.directories[0])],
        },
      );
      const t = world.timeline;
      // Places are taken as rows arrive, and kept while a reply's text does.
      const first = t.append({
        conversationId: room.id,
        kind: "message",
        author: "user",
        text: "one",
        rootMessageId: "u1",
        id: "u1",
      });
      const a1 = t.reply(room.id, ada.id, first);
      const b1 = t.reply(room.id, bob.id, first);
      expect([first.seq, a1.seq, b1.seq]).toEqual([1, 2, 3]);
      expect(a1).toMatchObject({
        status: "queued",
        replyToId: "u1",
        rootMessageId: "u1",
        text: "",
        mentions: [],
      });
      expect(world.conversations.require(room.id).lastSeq).toBe(3);
      t.transition(a1.id, ["queued"], "working");
      // What each member is doing: the one working outranks the one still queued, and the reply
      // that can be stopped individually is named.
      expect([...t.memberActivity(room.id)]).toEqual([
        [ada.id, { status: "working", activeReplyId: a1.id }],
        [bob.id, { status: "queued" }],
      ]);
      expect([...t.agentStatuses()]).toEqual([[ada.id, "working"]]);
      // Not from a status it is not in.
      expect(t.transition(b1.id, ["working"], "waiting_for_input")).toBe(false);
      expect(t.get(b1.id)?.status).toBe("queued");
      t.transition(b1.id, ["queued"], "waiting_for_input");
      expect(t.memberActivity(room.id).get(bob.id)).toEqual({
        status: "waiting_for_input",
        activeReplyId: b1.id,
      });
      // Waiting on the user outranks working, wherever the rows were written.
      expect(Object.fromEntries(t.agentStatuses())).toEqual({
        [ada.id]: "working",
        [bob.id]: "waiting_for_input",
      });
      t.finish(a1.id, {
        status: "done",
        text: "Ada's answer",
        thinking: "hm",
        data: { ...a1.data, process: [] },
      });
      expect(t.get(a1.id)).toMatchObject({
        status: "done",
        text: "Ada's answer",
        thinking: "hm",
        revision: a1.revision + 2,
      });

      // Reading: everything after a mark, the newest window, a page, what a list shows.
      expect(t.after(room.id, 2).map((row) => row.seq)).toEqual([3]);
      expect(t.repliesTo("u1").map((row) => row.agentId)).toEqual([
        ada.id,
        bob.id,
      ]);
      expect(t.window(room.id, 2)).toMatchObject({
        hasMore: true,
        messages: [
          expect.objectContaining({ seq: 2 }),
          expect.objectContaining({ seq: 3 }),
        ],
      });
      expect(t.page(room.id, 3, 2)).toMatchObject({
        hasMore: false,
        messages: [
          expect.objectContaining({ seq: 1 }),
          expect.objectContaining({ seq: 2 }),
        ],
      });
      expect(t.page(room.id, undefined, 1)).toMatchObject({
        hasMore: true,
        messages: [expect.objectContaining({ seq: 3 })],
      });
      // Unread is what an agent said and finished saying, past the read mark.
      // When the last row was written, and the last thing said that is not the host's own word.
      expect(t.digest(room.id, 0)).toEqual({
        unread: 1,
        preview: "Ada's answer",
        lastMessageAt: b1.createdAt,
      });
      world.conversations.markRead(room.id, 2);
      expect(world.conversations.require(room.id).readSeq).toBe(2);
      expect(t.digest(room.id, 2).unread).toBe(0);

      // What one user message may wake is counted: only what a mention woke counts.
      expect(t.countWakes(room.id, "u1")).toBe(0);
      t.append({
        conversationId: room.id,
        kind: "message",
        author: "agent",
        agentId: ada.id,
        status: "queued",
        rootMessageId: "u1",
        replyToId: a1.id,
        data: { wokeBy: "mention" },
      });
      expect(t.countWakes(room.id, "u1")).toBe(1);
      expect(
        codeOf(() =>
          t.append({
            conversationId: "nope",
            kind: "message",
            author: "user",
            text: "x",
          }),
        ),
      ).toBe("unknown_conversation");
    } finally {
      world.clean();
    }
  });

  it("replies a dead process left in flight end as interrupted; one being stopped, as stopped", () => {
    const world = records();
    try {
      const ada = world.agents.create({ name: "Ada", runtime: "claude" });
      const { record: code } = world.projects.ensure({
        machineId: expectPresent(ada.machineId),
        path: join(world.home, "code"),
        name: "code",
      });
      const room = world.conversations.create(
        { directoryIds: [code.id], agentIds: [ada.id] },
        {
          agentOf: world.agentOf,
          project: code,
          directories: [expectPresent(code.directories[0])],
        },
      );
      const t = world.timeline;
      const u = t.append({
        conversationId: room.id,
        kind: "message",
        author: "user",
        text: "go",
        rootMessageId: "u",
        id: "u",
      });
      const working = t.reply(room.id, ada.id, u);
      t.transition(working.id, ["queued"], "working");
      const queued = t.append({
        conversationId: room.id,
        kind: "message",
        author: "user",
        text: "again",
        rootMessageId: "u2",
        id: "u2",
      });
      const waiting = t.reply(room.id, ada.id, queued);
      const stopping = t.append({
        conversationId: room.id,
        kind: "message",
        author: "user",
        text: "more",
        rootMessageId: "u3",
        id: "u3",
      });
      const told = t.reply(room.id, ada.id, stopping);
      t.transition(told.id, ["queued", "working"], "stopping");
      expect(t.failInterrupted("The host restarted.")).toEqual([room.id]);
      expect(t.get(working.id)).toMatchObject({
        status: "failed",
        text: "The host restarted.",
        data: { code: "restart" },
      });
      expect(t.get(waiting.id)?.status).toBe("failed");
      // One the user was stopping is what they asked for.
      expect(t.get(told.id)).toMatchObject({
        status: "stopped",
        data: { code: "restart" },
      });
      expect(t.active(room.id)).toEqual([]);
      expect(t.failInterrupted("again")).toEqual([]);
    } finally {
      world.clean();
    }
  });

  it("a reply ends once: what comes to end it again is nobody's", () => {
    const world = records();
    try {
      const ada = world.agents.create({ name: "Ada", runtime: "claude" });
      const { record: code } = world.projects.ensure({
        machineId: expectPresent(ada.machineId),
        path: join(world.home, "code"),
        name: "code",
      });
      const room = world.conversations.create(
        { directoryIds: [code.id], agentIds: [ada.id] },
        {
          agentOf: world.agentOf,
          project: code,
          directories: [expectPresent(code.directories[0])],
        },
      );
      const t = world.timeline;
      const first = t.append({
        conversationId: room.id,
        kind: "message",
        author: "user",
        text: "one",
        rootMessageId: "u1",
        id: "u1",
      });
      const a1 = t.reply(room.id, ada.id, first);
      t.transition(a1.id, ["queued"], "working");
      t.finish(a1.id, { status: "done", text: "Ada's answer" });
      const ended = t.get(a1.id);
      expect(ended).toMatchObject({ status: "done", text: "Ada's answer" });
      // The same turn settling a second time (the host closing under it, a late word of the run):
      // the row keeps the end it already has, with its words and its revision.
      t.finish(a1.id, {
        status: "failed",
        text: "too late",
        data: { code: "run_failed" },
      });
      expect(t.get(a1.id)).toEqual(ended);
      // A reply still in flight ends, from whichever status it is in.
      const a2 = t.reply(room.id, ada.id, first);
      t.transition(a2.id, ["queued"], "waiting_for_input");
      t.finish(a2.id, { status: "stopped" });
      expect(t.get(a2.id)).toMatchObject({ status: "stopped" });
      // A row that is not there ends nothing, and throws nothing.
      expect(() => {
        t.finish("nope", { status: "done" });
      }).not.toThrow();
    } finally {
      world.clean();
    }
  });
});
