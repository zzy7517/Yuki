/*
 * Baseline golden replay harness for Session event folding (Wave 1 Track S, Stage S1).
 *
 * Exercises `Fold.see`, `Fold.child`, `Fold.end`, `Fold.take`, `Fold.streaming`, `Live`
 * streaming preview / cursor resume, and `SessionStore` persistence end-to-end as the
 * behavioral oracle for the Stage S2 Blood action-model migration.
 *
 * Headless only; never touches `~/.yuki` or external networks.
 */
import {
  type AgentMessage,
  type AssistantMessage,
  type ToolResultMessage,
  splitReply,
} from "@yuki/client-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectPresent } from "../../../test/expect-present";
import { replyOf } from "../src/conversations/reply";
import { Fold } from "../src/sessions/fold";
import { Live } from "../src/sessions/live";
import type { SessionTaskOutputSignal } from "../src/tasks/output";
import { emptyUsage } from "../src/usage/counters";
import {
  BASE_TIME,
  type FakeSessionController,
  type ReplayStep,
  createFakeSession,
  insertReplaySession,
  isAssistant,
  isToolResult,
  makeEvent,
  openReplayStore,
  runReplay,
  stripTimestamps,
} from "./session-fold-replay-fixtures";

async function playSharedAdr0002Script(
  live: Live,
  fake: FakeSessionController,
  taskRunId: string | null,
) {
  const outcomePromise = live.prompt(
    "Implement feature X",
    undefined,
    [],
    undefined,
    taskRunId,
  );
  await Promise.resolve();
  fake.emit(
    { kind: "text_delta", text: "Starting ", messageId: "m1" },
    { spanId: "span-1" },
  );
  // Steer arrives mid-stream, cutting the open assistant message
  expect(await live.steer("Also add tests")).toBe(true);
  fake.emit(
    {
      kind: "tool_call_started",
      callId: "t1",
      tool: "finish_task",
      input: '{"summary":"Done with tests"}',
    },
    { spanId: "span-1" },
  );
  fake.emit(
    {
      kind: "tool_call_ended",
      callId: "t1",
      result: "ok",
      content: [{ type: "text", text: "recorded" }],
    },
    { spanId: "span-1" },
  );
  fake.emit(
    { kind: "text_delta", text: "All done.", messageId: "m2" },
    { spanId: "span-1" },
  );
  fake.emit(
    {
      kind: "usage",
      usage: { tokens: { input: 1000, output: 250, cacheRead: 200 } },
    },
    { spanId: "span-1" },
  );
  fake.emit(
    { kind: "turn_ended", outcome: { kind: "completed" } },
    { spanId: "span-1" },
  );
  return outcomePromise;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Session Fold golden replay oracle (S1)", () => {
  describe("core streaming preview and committed history", () => {
    it("captures per-event preview and final history across thinking, redacted/empty reasoning, text, tool args, mixed results, and final answer", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const replay = runReplay([
        { kind: "user", text: "Inspect the workspace." },
        {
          kind: "event",
          label: "reasoning-empty",
          body: { kind: "reasoning", content: { kind: "empty" } },
        },
        {
          kind: "event",
          label: "thinking-1",
          body: {
            kind: "reasoning",
            content: { kind: "text", text: "Step 1: " },
            messageId: "m1",
          },
        },
        {
          kind: "event",
          label: "thinking-2",
          body: {
            kind: "reasoning",
            content: { kind: "text", text: "list files." },
            messageId: "m1",
          },
        },
        {
          kind: "event",
          label: "thinking-redacted-1",
          body: {
            kind: "reasoning",
            content: { kind: "redacted" },
            messageId: "m1",
          },
        },
        {
          kind: "event",
          label: "thinking-redacted-2",
          body: {
            kind: "reasoning",
            content: { kind: "redacted" },
            messageId: "m1",
          },
        },
        {
          kind: "event",
          label: "thinking-after-redacted",
          body: {
            kind: "reasoning",
            content: { kind: "text", text: "visible tail" },
            messageId: "m1",
          },
        },
        {
          kind: "event",
          label: "text-pre-tool-1",
          body: { kind: "text_delta", text: "Checking ", messageId: "m1" },
        },
        {
          kind: "event",
          label: "text-pre-tool-2",
          body: { kind: "text_delta", text: "files.", messageId: "m1" },
        },
        {
          kind: "event",
          label: "tool-start",
          body: {
            kind: "tool_call_started",
            callId: "c1",
            tool: "Bash",
            input: '{"command":',
          },
        },
        {
          kind: "event",
          label: "tool-arg-delta-ignored-at-root",
          body: {
            kind: "tool_call_input_delta",
            callId: "c1",
            delta: '"ls -la"}',
          },
        },
        {
          kind: "event",
          label: "tool-arg-replace",
          body: {
            kind: "tool_call_input",
            callId: "c1",
            input: '{"command":"ls -la"}',
          },
        },
        {
          kind: "event",
          label: "tool-end",
          body: {
            kind: "tool_call_ended",
            callId: "c1",
            result: "ok",
            exitCode: 0,
            content: [
              { type: "text", text: "README.md" },
              { type: "image", mediaType: "image/png", data: "aGVsbG8=" },
              { type: "other", value: { mime: "custom", ok: true } },
            ],
          },
        },
        {
          kind: "event",
          label: "answer-1",
          body: { kind: "text_delta", text: "Found ", messageId: "m2" },
        },
        {
          kind: "event",
          label: "answer-2",
          body: { kind: "text_delta", text: "README.md.", messageId: "m2" },
        },
        { kind: "end", end: { status: "completed" } },
      ]);

      // Step 0: user briefing committed, no open preview
      expect(replay.steps[0]).toMatchObject({
        label: "user",
        committedRoles: ["user"],
        preview: { open: false, content: null },
      });

      // Step 1: empty reasoning does NOT open an assistant message
      expect(replay.steps[1]).toMatchObject({
        label: "reasoning-empty",
        committedRoles: [],
        preview: { open: false, content: null },
      });

      // Step 3: consecutive thinking text fragments merge into one block
      expect(replay.steps[3]?.preview.content).toEqual([
        { type: "thinking", thinking: "Step 1: list files." },
      ]);

      // Steps 4-6: redacted starts a new block each time; non-redacted appends to last thinking block
      expect(replay.steps[4]?.preview.content).toEqual([
        { type: "thinking", thinking: "Step 1: list files." },
        { type: "thinking", thinking: "", redacted: true },
      ]);
      expect(replay.steps[5]?.preview.content).toEqual([
        { type: "thinking", thinking: "Step 1: list files." },
        { type: "thinking", thinking: "", redacted: true },
        { type: "thinking", thinking: "", redacted: true },
      ]);
      expect(replay.steps[6]?.preview.content).toEqual([
        { type: "thinking", thinking: "Step 1: list files." },
        { type: "thinking", thinking: "", redacted: true },
        { type: "thinking", thinking: "visible tail", redacted: true },
      ]);

      // Step 9: tool_call_started with partial non-JSON falls back to { input }
      expect(replay.steps[9]?.preview.content?.at(-1)).toEqual({
        type: "toolCall",
        id: "c1",
        name: "Bash",
        arguments: { input: '{"command":' },
      });

      // Step 10: root tool_call_input_delta does NOT mutate root arguments
      expect(replay.steps[10]?.preview.content?.at(-1)).toEqual({
        type: "toolCall",
        id: "c1",
        name: "Bash",
        arguments: { input: '{"command":' },
      });

      // Step 11: tool_call_input replaces arguments wholesale
      expect(replay.steps[11]?.preview.content?.at(-1)).toEqual({
        type: "toolCall",
        id: "c1",
        name: "Bash",
        arguments: { command: "ls -la" },
      });

      // Step 12: tool_call_ended closes M1 (stopReason: toolUse) and commits [assistant, toolResult]
      expect(replay.steps[12]).toMatchObject({
        label: "tool-end",
        committedRoles: ["assistant", "toolResult"],
        preview: { open: false, content: null },
      });

      // Steps 13-14: answer streams in preview, then commits on end
      expect(replay.steps[13]?.preview.content).toEqual([
        { type: "text", text: "Found " },
      ]);
      expect(replay.steps[14]?.preview.content).toEqual([
        { type: "text", text: "Found README.md." },
      ]);
      expect(replay.steps[15]).toMatchObject({
        label: "end:completed",
        committedRoles: ["assistant"],
        preview: { open: false, content: null },
      });

      // Strict timestamp monotonicity across all committed rows
      for (let i = 1; i < replay.rows.length; i += 1) {
        expect(expectPresent(replay.rows[i]).timestamp).toBeGreaterThan(
          expectPresent(replay.rows[i - 1]).timestamp,
        );
      }

      // Exact final committed history oracle
      expect(stripTimestamps(replay.rows)).toEqual([
        { role: "user", content: "Inspect the workspace." },
        {
          role: "assistant",
          api: "oar-claude",
          provider: "claude",
          model: "claude-opus-5",
          stopReason: "toolUse",
          usage: emptyUsage(),
          content: [
            { type: "thinking", thinking: "Step 1: list files." },
            { type: "thinking", thinking: "", redacted: true },
            { type: "thinking", thinking: "visible tail", redacted: true },
            { type: "text", text: "Checking files." },
            {
              type: "toolCall",
              id: "c1",
              name: "Bash",
              arguments: { command: "ls -la" },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "Bash",
          isError: false,
          details: { exitCode: 0 },
          content: [
            { type: "text", text: "README.md" },
            { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
            {
              type: "text",
              text: JSON.stringify({
                type: "other",
                value: { mime: "custom", ok: true },
              }),
            },
          ],
        },
        {
          role: "assistant",
          api: "oar-claude",
          provider: "claude",
          model: "claude-opus-5",
          stopReason: "stop",
          usage: emptyUsage(),
          content: [{ type: "text", text: "Found README.md." }],
        },
      ]);

      // Preview-to-final consistency via client-contracts splitReply + host replyOf
      expect(replay.finalReply.text).toBe("Found README.md.");
      expect(replay.finalReply.activity).toEqual([
        {
          id: "c1",
          name: "Bash",
          input: { command: "ls -la" },
          output: `README.md\n${JSON.stringify({ type: "other", value: { mime: "custom", ok: true } })}`,
          status: "completed",
          details: { exitCode: 0 },
        },
      ]);
      expect(splitReply(replay.finalBlocks).answer).toMatchObject([
        { type: "text", text: "Found README.md." },
      ]);
    });

    it("isolates streaming() snapshot clones from live fold state", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const fold = new Fold("claude", "claude-opus-5", undefined);
      fold.see(
        makeEvent(
          { kind: "text_delta", text: "hello", messageId: "m1" },
          { sessionId: "s1", agentPath: [], seq: 1, receivedAt: BASE_TIME },
        ),
      );
      const preview = expectPresent(fold.streaming());
      const firstBlock = expectPresent(preview.content[0]);
      if (firstBlock.type === "text") {
        firstBlock.text = "MUTATED";
      }
      fold.end({ status: "completed" });
      const committed = expectPresent(fold.take()[0]);
      expect(isAssistant(committed)).toBe(true);
      if (isAssistant(committed)) {
        expect(committed.content).toEqual([{ type: "text", text: "hello" }]);
      }
    });

    it("normalizes Antigravity call_mcp_tool on start and late tool_call_input while isolating other runtimes", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const agy = runReplay(
        [
          {
            kind: "event",
            label: "start-empty",
            body: {
              kind: "tool_call_started",
              callId: "w1",
              tool: "call_mcp_tool",
            },
          },
          {
            kind: "event",
            label: "late-input",
            body: {
              kind: "tool_call_input",
              callId: "w1",
              input: JSON.stringify({
                ServerName: "yuki",
                ToolName: "show_widget",
                Arguments: { title: "Chart", widget_code: "<div>ok</div>" },
              }),
            },
          },
          {
            kind: "event",
            label: "end-call-no-explicit-result",
            body: {
              kind: "tool_call_ended",
              callId: "w1",
              content: [{ type: "text", text: "shown" }],
            },
          },
          { kind: "end", end: { status: "completed" } },
        ],
        { runtime: "antigravity", model: "gemini-4-neon-high" },
      );

      expect(agy.steps[0]?.preview.content).toEqual([
        { type: "toolCall", id: "w1", name: "call_mcp_tool", arguments: {} },
      ]);
      expect(agy.steps[1]?.preview.content).toEqual([
        {
          type: "toolCall",
          id: "w1",
          name: "mcp__yuki__show_widget",
          arguments: { title: "Chart", widget_code: "<div>ok</div>" },
        },
      ]);
      const agyResult = agy.rows[1];
      expect(isToolResult(agyResult)).toBe(true);
      if (isToolResult(agyResult)) {
        expect(agyResult.toolName).toBe("mcp__yuki__show_widget");
        expect(agyResult.isError).toBe(false);
      }

      // Non-Antigravity runtime leaves call_mcp_tool verbatim
      const claude = runReplay(
        [
          {
            kind: "event",
            body: {
              kind: "tool_call_started",
              callId: "w2",
              tool: "call_mcp_tool",
              input: JSON.stringify({
                ServerName: "yuki",
                ToolName: "show_widget",
                Arguments: { title: "Chart" },
              }),
            },
          },
          {
            kind: "event",
            body: { kind: "tool_call_ended", callId: "w2", result: "ok" },
          },
          { kind: "end", end: { status: "completed" } },
        ],
        { runtime: "claude", model: "claude-opus-5" },
      );
      const claudeResult = claude.rows[1];
      expect(isToolResult(claudeResult)).toBe(true);
      if (isToolResult(claudeResult)) {
        expect(claudeResult.toolName).toBe("call_mcp_tool");
      }
    });
  });

  describe("interleaved tool calls and duplicate IDs", () => {
    it("handles interleaved parallel tool calls ending out of order while a later assistant message is open", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const replay = runReplay([
        {
          kind: "event",
          label: "start-c1",
          body: {
            kind: "tool_call_started",
            callId: "c1",
            tool: "Read",
            input: '{"path":"a.ts"}',
          },
        },
        {
          kind: "event",
          label: "start-c2",
          body: {
            kind: "tool_call_started",
            callId: "c2",
            tool: "Read",
            input: '{"path":"b.ts"}',
          },
        },
        {
          kind: "event",
          label: "end-c2-first",
          body: {
            kind: "tool_call_ended",
            callId: "c2",
            result: "ok",
            content: [{ type: "text", text: "contents-b" }],
          },
        },
        {
          kind: "event",
          label: "open-m2-while-c1-pending",
          body: { kind: "text_delta", text: "Got b, ", messageId: "m2" },
        },
        {
          kind: "event",
          label: "late-input-for-closed-m1-call",
          body: {
            kind: "tool_call_input",
            callId: "c1",
            input: '{"path":"mutated.ts"}',
          },
        },
        {
          kind: "event",
          label: "end-c1-while-m2-open",
          body: {
            kind: "tool_call_ended",
            callId: "c1",
            result: "failed",
            exitCode: 1,
            content: [{ type: "text", text: "ENOENT" }],
          },
        },
        {
          kind: "event",
          label: "continue-m2",
          body: { kind: "text_delta", text: "a failed.", messageId: "m2" },
        },
        { kind: "end", end: { status: "completed" } },
      ]);

      // Ending c2 closes M1 (containing both c1 and c2) and emits toolResult(c2)
      expect(replay.steps[2]).toMatchObject({
        label: "end-c2-first",
        committedRoles: ["assistant", "toolResult"],
        preview: { open: false },
      });

      // Late tool_call_input for c1 after M1 closed does not alter M2 preview
      expect(replay.steps[4]?.preview.content).toEqual([
        { type: "text", text: "Got b, " },
      ]);

      // Ending c1 while M2 is open emits toolResult(c1) WITHOUT closing M2!
      expect(replay.steps[5]).toMatchObject({
        label: "end-c1-while-m2-open",
        committedRoles: ["toolResult"],
        preview: {
          open: true,
          content: [{ type: "text", text: "Got b, " }],
        },
      });

      // Final row order: M1 -> result(c2) -> result(c1) -> M2
      expect(replay.rows.map((row) => row.role)).toEqual([
        "assistant",
        "toolResult",
        "toolResult",
        "assistant",
      ]);
      expect(
        replay.rows
          .filter((row): row is ToolResultMessage => row.role === "toolResult")
          .map((row) => ({
            id: row.toolCallId,
            isError: row.isError,
            details: row.details,
          })),
      ).toEqual([
        { id: "c2", isError: false, details: undefined },
        { id: "c1", isError: true, details: { exitCode: 1 } },
      ]);
      const m2 = replay.rows[3];
      expect(isAssistant(m2)).toBe(true);
      if (isAssistant(m2)) {
        expect(m2.content).toEqual([
          { type: "text", text: "Got b, a failed." },
        ]);
        expect(m2.stopReason).toBe("stop");
      }
    });

    it("enforces messageId binding, splitting, post-close reuse, and mid-message model updates", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const replay = runReplay(
        [
          {
            kind: "event",
            label: "untagged-thinking",
            body: {
              kind: "reasoning",
              content: { kind: "text", text: "hmm" },
            },
          },
          {
            kind: "event",
            label: "bind-m1",
            body: { kind: "text_delta", text: "A", messageId: "m1" },
          },
          {
            kind: "event",
            label: "untagged-continues-m1",
            body: { kind: "text_delta", text: "B" },
          },
          {
            kind: "event",
            label: "same-m1-merges",
            body: { kind: "text_delta", text: "C", messageId: "m1" },
          },
          {
            kind: "event",
            label: "model-update-mid-m1",
            body: { kind: "model", model: "claude-opus-5-actual" },
          },
          {
            kind: "event",
            label: "m2-closes-m1",
            body: { kind: "text_delta", text: "D", messageId: "m2" },
          },
          {
            kind: "event",
            label: "m1-reused-opens-third",
            body: { kind: "text_delta", text: "E", messageId: "m1" },
          },
          { kind: "end", end: { status: "completed" } },
        ],
        { runtime: "claude", model: "asked-model" },
      );

      // Step 4: model event updates fold.model; open preview keeps initial model until close
      expect(replay.steps[4]?.model).toBe("claude-opus-5-actual");
      expect(replay.steps[4]?.preview.model).toBe("asked-model");

      // Step 5: switching to m2 closes m1 with updated model "claude-opus-5-actual"
      expect(replay.steps[5]).toMatchObject({
        committedRoles: ["assistant"],
        preview: {
          open: true,
          model: "claude-opus-5-actual",
          content: [{ type: "text", text: "D" }],
        },
      });

      // Step 6: reusing m1 after it already closed opens a NEW 3rd assistant message
      expect(replay.steps[6]).toMatchObject({
        committedRoles: ["assistant"],
        preview: {
          open: true,
          content: [{ type: "text", text: "E" }],
        },
      });

      expect(
        replay.rows
          .filter((row): row is AssistantMessage => row.role === "assistant")
          .map((row) => ({
            model: row.model,
            content: row.content,
            stopReason: row.stopReason,
          })),
      ).toEqual([
        {
          model: "claude-opus-5-actual",
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "hmm" },
            { type: "text", text: "ABC" },
          ],
        },
        {
          model: "claude-opus-5-actual",
          stopReason: "stop",
          content: [{ type: "text", text: "D" }],
        },
        {
          model: "claude-opus-5-actual",
          stopReason: "stop",
          content: [{ type: "text", text: "E" }],
        },
      ]);
    });

    it("captures exact baseline behavior for duplicate tool callIds, duplicate tool_call_ended, and unknown callIds", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const replay = runReplay([
        {
          kind: "event",
          label: "start-dup-1",
          body: {
            kind: "tool_call_started",
            callId: "dup-1",
            tool: "Read",
            input: '{"path":"first.ts"}',
          },
        },
        {
          kind: "event",
          label: "child-on-first-pending",
          agentPath: ["dup-1"],
          body: { kind: "text_delta", text: "lost-when-overwritten" },
        },
        {
          kind: "event",
          label: "start-dup-1-again",
          body: {
            kind: "tool_call_started",
            callId: "dup-1",
            tool: "Write",
            input: '{"path":"second.ts"}',
          },
        },
        {
          kind: "event",
          label: "input-updates-first-block-and-pending",
          body: {
            kind: "tool_call_input",
            callId: "dup-1",
            input: '{"path":"updated.ts"}',
          },
        },
        {
          kind: "event",
          label: "unknown-call-end-ignored",
          body: {
            kind: "tool_call_ended",
            callId: "never-started",
            result: "ok",
            content: [{ type: "text", text: "ghost" }],
          },
        },
        {
          kind: "event",
          label: "end-dup-1-once",
          body: {
            kind: "tool_call_ended",
            callId: "dup-1",
            result: "ok",
            content: [{ type: "text", text: "done-1" }],
          },
        },
        {
          kind: "event",
          label: "end-dup-1-duplicate",
          body: {
            kind: "tool_call_ended",
            callId: "dup-1",
            result: "ok",
            content: [{ type: "text", text: "done-2" }],
          },
        },
        { kind: "end", end: { status: "completed" } },
      ]);

      // Unknown callId end did NOT close the open message or emit a toolResult
      expect(replay.steps[4]).toMatchObject({
        label: "unknown-call-end-ignored",
        committedRoles: [],
        preview: { open: true },
      });

      // Second tool_call_ended for dup-1 is a no-op
      expect(replay.steps[6]).toMatchObject({
        label: "end-dup-1-duplicate",
        committedRoles: [],
        preview: { open: false },
      });

      // Exact oracle: two toolCall blocks in assistant message (first updated by findIndex with pending.rawName = "Write"),
      // one toolResult with overwritten pending entry (no children from the overwritten entry).
      expect(stripTimestamps(replay.rows)).toEqual([
        {
          role: "assistant",
          api: "oar-claude",
          provider: "claude",
          model: "claude-opus-5",
          stopReason: "toolUse",
          usage: emptyUsage(),
          content: [
            {
              type: "toolCall",
              id: "dup-1",
              name: "Write",
              arguments: { path: "updated.ts" },
            },
            {
              type: "toolCall",
              id: "dup-1",
              name: "Write",
              arguments: { path: "second.ts" },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "dup-1",
          toolName: "Write",
          isError: false,
          content: [{ type: "text", text: "done-1" }],
        },
      ]);
    });
  });

  describe("child session insertion and usage attribution", () => {
    it("flattens subagent agentPath steps onto parent toolResult, enforces 200-step and 4000-char caps, and attributes child usage without double-counting", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const longOutput = "z".repeat(4050);
      const steps: ReplayStep[] = [
        {
          kind: "event",
          label: "parent-start",
          body: {
            kind: "tool_call_started",
            callId: "sub-call",
            tool: "Agent",
            input: '{"prompt":"investigate"}',
          },
        },
        {
          kind: "event",
          label: "orphan-child-ignored",
          agentPath: ["non-existent"],
          body: { kind: "text_delta", text: "should be ignored" },
        },
        {
          kind: "event",
          label: "child-reasoning-ignored",
          agentPath: ["sub-call"],
          body: {
            kind: "reasoning",
            content: { kind: "text", text: "private child thought" },
          },
        },
        {
          kind: "event",
          label: "child-model",
          agentPath: ["sub-call"],
          body: { kind: "model", model: "claude-haiku-4" },
        },
        {
          kind: "event",
          label: "child-tool-start",
          agentPath: ["sub-call"],
          body: {
            kind: "tool_call_started",
            callId: "k1",
            tool: "Bash",
          },
        },
        {
          kind: "event",
          label: "child-tool-delta-1",
          agentPath: ["sub-call"],
          body: {
            kind: "tool_call_input_delta",
            callId: "k1",
            delta: '{"cmd":',
          },
        },
        {
          kind: "event",
          label: "child-tool-delta-2",
          agentPath: ["sub-call"],
          body: {
            kind: "tool_call_input_delta",
            callId: "k1",
            delta: '"echo hi"}',
          },
        },
        {
          kind: "event",
          label: "child-tool-replace",
          agentPath: ["sub-call"],
          body: {
            kind: "tool_call_input",
            callId: "k1",
            input: '{"cmd":"echo full"}',
          },
        },
        {
          kind: "event",
          label: "child-tool-end-truncated",
          agentPath: ["sub-call"],
          body: {
            kind: "tool_call_ended",
            callId: "k1",
            result: "ok",
            exitCode: 0,
            content: [{ type: "text", text: longOutput }],
          },
        },
        {
          kind: "event",
          label: "child-text-1",
          agentPath: ["sub-call"],
          body: { kind: "text_delta", text: "Inner " },
        },
        {
          kind: "event",
          label: "grandchild-text-flattens-and-merges",
          agentPath: ["sub-call", "k1"],
          body: { kind: "text_delta", text: "finding." },
        },
        {
          kind: "event",
          label: "child-usage",
          agentPath: ["sub-call"],
          body: {
            kind: "usage",
            usage: {
              tokens: { input: 1000, output: 200, cacheRead: 300 },
            },
          },
        },
      ];

      // Fill remaining 197 tool steps + 1 text step to hit MAX_CHILD_STEPS = 200
      for (let i = 0; i < 197; i += 1) {
        steps.push({
          kind: "event",
          agentPath: ["sub-call"],
          body: {
            kind: "tool_call_started",
            callId: `fill-${i}`,
            tool: "Read",
          },
        });
      }
      steps.push(
        {
          kind: "event",
          label: "step-200-text",
          agentPath: ["sub-call"],
          body: { kind: "text_delta", text: "tail-" },
        },
        {
          kind: "event",
          label: "step-201-dropped",
          agentPath: ["sub-call"],
          body: {
            kind: "tool_call_started",
            callId: "dropped-tool",
            tool: "Read",
          },
        },
        {
          kind: "event",
          label: "step-200-text-appended",
          agentPath: ["sub-call"],
          body: { kind: "text_delta", text: "merged" },
        },
        {
          kind: "event",
          label: "existing-step-still-updates",
          agentPath: ["sub-call"],
          body: {
            kind: "tool_call_ended",
            callId: "fill-0",
            result: "failed",
            exitCode: 2,
            content: [{ type: "text", text: "err" }],
          },
        },
        {
          kind: "event",
          label: "parent-end",
          body: {
            kind: "tool_call_ended",
            callId: "sub-call",
            result: "ok",
            content: [{ type: "text", text: "Summary from agent" }],
          },
        },
        {
          kind: "event",
          label: "root-and-total-usage",
          body: {
            kind: "usage",
            usage: {
              tokens: { input: 5000, output: 500, cacheRead: 1000 },
              total: { input: 7000, output: 900, cacheRead: 1300 },
            },
          },
        },
        { kind: "end", end: { status: "completed" } },
      );

      const replay = runReplay(steps);

      // Child events never directly emit rows into parent transcript before parent-end
      expect(replay.rows.map((row) => row.role)).toEqual([
        "assistant",
        "toolResult",
      ]);

      const toolResult = replay.rows[1];
      expect(isToolResult(toolResult)).toBe(true);
      if (isToolResult(toolResult)) {
        const details = toolResult.details;
        expect(details).toBeDefined();
        if (
          typeof details === "object" &&
          details !== null &&
          !Array.isArray(details)
        ) {
          const children = details.children;
          expect(Array.isArray(children)).toBe(true);
          if (Array.isArray(children)) {
            expect(children).toHaveLength(200);
            expect(children[0]).toEqual({
              kind: "tool",
              id: "k1",
              name: "Bash",
              input: '{"cmd":"echo full"}',
              status: "completed",
              output: "z".repeat(4000),
              outputTruncated: true,
              exitCode: 0,
            });
            expect(children[1]).toEqual({
              kind: "text",
              text: "Inner finding.",
            });
            expect(children[2]).toEqual({
              kind: "tool",
              id: "fill-0",
              name: "Read",
              status: "failed",
              output: "err",
              exitCode: 2,
            });
            expect(children[199]).toEqual({
              kind: "text",
              text: "tail-merged",
            });
          }
        }
      }

      // Usage requests: child (1200) + root (5500) + unattributed total remainder (7900 - 6700 = 1200)
      expect(
        replay.requests.map((req) => ({
          model: req.model,
          thread: req.thread,
          parent: req.parent,
          aggregate: req.aggregate,
          totalTokens: req.usage.totalTokens,
        })),
      ).toEqual([
        {
          model: "claude-haiku-4",
          thread: JSON.stringify(["sub-call"]),
          parent: "native-root-1",
          aggregate: false,
          totalTokens: 1200,
        },
        {
          model: "claude-opus-5",
          thread: "native-root-1",
          parent: null,
          aggregate: false,
          totalTokens: 5500,
        },
        {
          model: "claude-opus-5",
          thread: "native-root-1",
          parent: null,
          aggregate: true,
          totalTokens: 1200,
        },
      ]);

      // Trailing root + total excess after assistant closed arrives in extraUsage
      expect(replay.extraUsage).toHaveLength(1);
      expect(replay.extraUsage[0]?.usage.totalTokens).toBe(6700);
      expect(replay.chargedBaseline).toEqual({
        root: { input: 5000, output: 500, cacheRead: 1000 },
        children: {
          [JSON.stringify(["sub-call"])]: {
            input: 1000,
            output: 200,
            cacheRead: 300,
          },
        },
        total: { input: 7000, output: 900, cacheRead: 1300 },
      });
    });

    it("attributes derived Codex child sessions via Fold.child without polluting parent transcript", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const replay = runReplay(
        [
          {
            kind: "event",
            label: "root-text",
            sessionId: "codex-root",
            spanId: "turn-r1",
            body: {
              kind: "text_delta",
              text: "Spawning worker",
              messageId: "r1",
            },
          },
          {
            kind: "child",
            label: "codex-child-text-ignored",
            parent: "codex-root",
            sessionId: "codex-child-1",
            body: { kind: "text_delta", text: "child chatter" },
          },
          {
            kind: "child",
            label: "codex-child-model",
            parent: "codex-root",
            sessionId: "codex-child-1",
            body: { kind: "model", model: "gpt-5-mini" },
          },
          {
            kind: "child",
            label: "codex-child-usage",
            parent: "codex-root",
            sessionId: "codex-child-1",
            spanId: "turn-c1",
            body: {
              kind: "usage",
              usage: {
                tokens: { input: 400, output: 100, cacheRead: 50 },
              },
            },
          },
          {
            kind: "event",
            label: "root-usage",
            sessionId: "codex-root",
            spanId: "turn-r1",
            body: {
              kind: "usage",
              usage: {
                tokens: { input: 1000, output: 200, cacheRead: 200 },
              },
            },
          },
          { kind: "end", end: { status: "completed" } },
        ],
        { runtime: "codex", model: "gpt-5", sessionId: "codex-root" },
      );

      // Parent transcript only has root text (child chatter ignored)
      expect(replay.rows).toHaveLength(1);
      const rootMsg = replay.rows[0];
      expect(isAssistant(rootMsg)).toBe(true);
      if (isAssistant(rootMsg)) {
        expect(rootMsg.content).toEqual([
          { type: "text", text: "Spawning worker" },
        ]);
        expect(rootMsg.usage.totalTokens).toBe(1700);
      }

      expect(
        replay.requests.map((req) => ({
          model: req.model,
          thread: req.thread,
          parent: req.parent,
          turn: req.turn,
          totalTokens: req.usage.totalTokens,
        })),
      ).toEqual([
        {
          model: "gpt-5-mini",
          thread: "codex-child-1",
          parent: "codex-root",
          turn: "turn-c1",
          totalTokens: 500,
        },
        {
          model: "gpt-5",
          thread: "codex-root",
          parent: null,
          turn: "turn-r1",
          totalTokens: 1200,
        },
      ]);
      expect(replay.chargedBaseline).toEqual({
        root: { input: 1000, output: 200, cacheRead: 200 },
        children: {
          [JSON.stringify(["codex-child-1"])]: {
            input: 400,
            output: 100,
            cacheRead: 50,
          },
        },
      });
    });

    it("seeds billedSinceTotal from prior root+children baseline when total was previously absent, and governs zero trailing extraUsage", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      // Prior turn had root=1000/100 and child=300/50 but no total yet.
      // New turn reports total=1500/200 -> only excess (200/50 = 250) is billed.
      const withPrior = runReplay(
        [
          {
            kind: "event",
            body: {
              kind: "usage",
              usage: { total: { input: 1500, output: 200 } },
            },
          },
          { kind: "end", end: { status: "completed" } },
        ],
        {
          charged: {
            root: { input: 1000, output: 100 },
            children: { '["sub-1"]': { input: 300, output: 50 } },
          },
        },
      );
      expect(withPrior.extraUsage).toHaveLength(1);
      expect(withPrior.extraUsage[0]?.usage).toMatchObject({
        input: 200,
        output: 50,
        totalTokens: 250,
      });

      // Trailing zero usage when NO prior usage happened in turn IS emitted in extraUsage
      const firstZero = runReplay([
        {
          kind: "event",
          body: { kind: "usage", usage: { tokens: { input: 0, output: 0 } } },
        },
        { kind: "end", end: { status: "completed" } },
      ]);
      expect(firstZero.extraUsage).toHaveLength(1);
      expect(firstZero.extraUsage[0]?.usage.totalTokens).toBe(0);

      // Trailing zero usage AFTER an earlier message already committed usage IS suppressed
      const duplicateZero = runReplay([
        {
          kind: "event",
          body: { kind: "text_delta", text: "ok", messageId: "m1" },
        },
        {
          kind: "event",
          body: {
            kind: "usage",
            usage: { tokens: { input: 100, output: 10 } },
          },
        },
        {
          kind: "event",
          body: { kind: "tool_call_started", callId: "c1", tool: "Read" },
        },
        {
          kind: "event",
          body: { kind: "tool_call_ended", callId: "c1", result: "ok" },
        },
        {
          kind: "event",
          body: {
            kind: "usage",
            usage: { tokens: { input: 100, output: 10 } },
          },
        },
        { kind: "end", end: { status: "completed" } },
      ]);
      expect(duplicateZero.extraUsage).toHaveLength(0);
    });
  });

  describe("cancellation and abnormal termination", () => {
    it("aborts an open message with pending calls, preserves child steps on synthetic error results, and does not upgrade stopReason to toolUse", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const replay = runReplay([
        {
          kind: "event",
          body: {
            kind: "text_delta",
            text: "Running two tools",
            messageId: "m1",
          },
        },
        {
          kind: "event",
          body: {
            kind: "tool_call_started",
            callId: "c1",
            tool: "Agent",
            input: '{"task":"a"}',
          },
        },
        {
          kind: "event",
          agentPath: ["c1"],
          body: { kind: "text_delta", text: "partial subagent work" },
        },
        {
          kind: "event",
          body: {
            kind: "tool_call_started",
            callId: "c2",
            tool: "Bash",
            input: '{"cmd":"sleep 60"}',
          },
        },
        { kind: "end", end: { status: "aborted" } },
      ]);

      expect(replay.rows.map((row) => row.role)).toEqual([
        "assistant",
        "toolResult",
        "toolResult",
      ]);
      const assistant = replay.rows[0];
      expect(isAssistant(assistant)).toBe(true);
      if (isAssistant(assistant)) {
        expect(assistant.stopReason).toBe("aborted");
        expect(assistant.errorMessage).toBeUndefined();
      }
      expect(stripTimestamps(replay.rows.slice(1))).toEqual([
        {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "Agent",
          isError: true,
          details: {
            children: [{ kind: "text", text: "partial subagent work" }],
          },
          content: [
            { type: "text", text: "The call was stopped with the turn." },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "c2",
          toolName: "Bash",
          isError: true,
          content: [
            { type: "text", text: "The call was stopped with the turn." },
          ],
        },
      ]);
    });

    it("records error stopReason, errorMessage, synthetic failed tool results, and trailing usage status on abnormal failure", () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_TIME);

      const replay = runReplay([
        {
          kind: "event",
          body: {
            kind: "tool_call_started",
            callId: "c1",
            tool: "Bash",
            input: '{"cmd":"fail"}',
          },
        },
        {
          kind: "event",
          body: {
            kind: "tool_call_ended",
            callId: "c1",
            result: "ok",
            content: [{ type: "text", text: "ok" }],
          },
        },
        {
          kind: "event",
          body: {
            kind: "usage",
            usage: { tokens: { input: 500, output: 100 } },
          },
        },
        {
          kind: "end",
          end: {
            status: "failed",
            error: "auth: token rejected",
            failure: "auth",
            credential: "rejected",
          },
        },
      ]);

      expect(replay.extraUsage).toHaveLength(1);
      expect(replay.extraUsage[0]).toMatchObject({
        status: "error",
        error: "auth: token rejected",
        usage: { input: 500, output: 100, totalTokens: 600 },
      });

      const failedOpen = runReplay([
        {
          kind: "event",
          body: {
            kind: "tool_call_started",
            callId: "c-open",
            tool: "Bash",
          },
        },
        {
          kind: "end",
          end: {
            status: "failed",
            error: "provider: connection reset",
            failure: "provider",
          },
        },
      ]);
      const msg = failedOpen.rows[0];
      expect(isAssistant(msg)).toBe(true);
      if (isAssistant(msg)) {
        expect(msg.stopReason).toBe("error");
        expect(msg.errorMessage).toBe("provider: connection reset");
      }
      expect(stripTimestamps(failedOpen.rows.slice(1))).toEqual([
        {
          role: "toolResult",
          toolCallId: "c-open",
          toolName: "Bash",
          isError: true,
          content: [
            { type: "text", text: "The call ended with the failed turn." },
          ],
        },
      ]);
    });
  });

  describe("Live streaming notifications, cursor resume, cancellation, and ADR 0002 flows", () => {
    it("tracks #beforeOpen vs #remoteSeq and resumes a mid-message detached turn without duplicating rows or usage", async () => {
      const { database, db, store, sessions } = openReplayStore();
      try {
        const fake = createFakeSession("native-resume-1");
        const record = insertReplaySession(sessions, {
          id: "sess-resume",
          nativeId: "native-resume-1",
        });

        const previewTrace: (AgentMessage | undefined)[] = [];
        const live1 = new Live({
          record,
          session: fake.session,
          resumed: false,
          instructed: true,
          remote: true,
          warn: () => undefined,
          onCommit: (_live, rows, fold, remoteSeq, requests, taskRunId) => {
            sessions.append(record, rows, fold, remoteSeq, requests, taskRunId);
          },
          onChange: (live) => {
            previewTrace.push(live.core().streaming);
          },
          onIdle: () => undefined,
          onContext: (live, saved) => {
            sessions.saveContext(live.record, saved);
          },
        });

        const turn1 = live1.prompt("Check status");
        await Promise.resolve();

        // seq 10, 11: streaming text + tool start
        fake.emit(
          { kind: "text_delta", text: "Step ", messageId: "m1" },
          { seq: 10 },
        );
        fake.emit(
          { kind: "text_delta", text: "one", messageId: "m1" },
          { seq: 11 },
        );
        fake.emit(
          {
            kind: "tool_call_started",
            callId: "c1",
            tool: "Bash",
            input: '{"cmd":"pwd"}',
          },
          { seq: 12 },
        );

        // Preview notifications received incremental streaming state while still uncommitted
        expect(previewTrace.at(-1)).toMatchObject({
          role: "assistant",
          content: [
            { type: "text", text: "Step one" },
            {
              type: "toolCall",
              id: "c1",
              name: "Bash",
              arguments: { cmd: "pwd" },
            },
          ],
        });
        expect(record.lastSeq).toBe(1);

        // seq 13: tool_call_ended commits [assistant(m1), toolResult(c1)] and advances remoteSeq = 13
        fake.emit(
          {
            kind: "tool_call_ended",
            callId: "c1",
            result: "ok",
            content: [{ type: "text", text: "/tmp/work" }],
          },
          { seq: 13 },
        );
        expect(record.remoteSeq).toBe(13);
        expect(record.lastSeq).toBe(3);

        // seq 14 opens m2 (beforeOpen = 13); seq 15 reports usage -> commits usage (usageSeq = 15)
        // while keeping remoteSeq pinned at beforeOpen = 13!
        fake.emit(
          { kind: "text_delta", text: "All ", messageId: "m2" },
          { seq: 14 },
        );
        fake.emit(
          {
            kind: "usage",
            usage: { tokens: { input: 2000, output: 100, cacheRead: 500 } },
          },
          { seq: 15 },
        );
        expect(record.usageSeq).toBe(15);
        expect(record.remoteSeq).toBe(13);

        // Host detaches mid-message while daemon continues streaming seq 16..17
        live1.detach();
        const detachedOutcome = await turn1;
        expect(detachedOutcome.detached).toBe(true);
        expect(detachedOutcome.end).toEqual({ status: "aborted" });

        fake.emit(
          { kind: "text_delta", text: "good.", messageId: "m2" },
          { seq: 16 },
        );
        fake.emit(
          { kind: "turn_ended", outcome: { kind: "completed" } },
          { seq: 17 },
        );

        // Rejoin from persisted DB record with skipBefore = record.remoteSeq (13) and underWay = true
        const reloaded = expectPresent(sessions.get("sess-resume"));
        expect(reloaded.remoteSeq).toBe(13);
        expect(reloaded.usageSeq).toBe(15);

        const live2 = new Live({
          record: reloaded,
          session: fake.session,
          resumed: true,
          instructed: true,
          remote: true,
          skipBefore: reloaded.remoteSeq ?? -1,
          underWay: true,
          warn: () => undefined,
          onCommit: (_live, rows, fold, remoteSeq, requests, taskRunId) => {
            sessions.append(
              reloaded,
              rows,
              fold,
              remoteSeq,
              requests,
              taskRunId,
            );
          },
          onChange: () => undefined,
          onIdle: () => undefined,
          onContext: (live, saved) => {
            sessions.saveContext(live.record, saved);
          },
        });

        const rejoinedOutcome = await expectPresent(live2.rejoined);
        expect(rejoinedOutcome.end).toEqual({ status: "completed" });
        expect(reloaded.remoteSeq).toBe(17);

        // Transcript has exact 4 rows without duplicating m1/c1 or losing seq 14 ("All ")
        const transcript = sessions
          .transcript(reloaded)
          .messages.map((r) => r.message);
        expect(transcript.map((row) => row.role)).toEqual([
          "user",
          "assistant",
          "toolResult",
          "assistant",
        ]);
        const finalAssistant = transcript[3];
        expect(isAssistant(finalAssistant)).toBe(true);
        if (isAssistant(finalAssistant)) {
          expect(finalAssistant.content).toEqual([
            { type: "text", text: "All good." },
          ]);
        }

        // Usage seq 15 was NOT double-charged on replay
        const usageRows = store.all(
          "SELECT total FROM usage WHERE session_id = ? ORDER BY id ASC",
          reloaded.id,
        );
        expect(usageRows.map((row) => Number(row.total))).toEqual([2100]);

        await live2.release();
      } finally {
        db.close();
        database.cleanup();
      }
    });

    it("routes multi-hop derived Codex child session usage through Live into Fold.child and SQLite", async () => {
      const { database, db, store, sessions } = openReplayStore();
      try {
        const fake = createFakeSession("codex-root");
        fake.addEdge("codex-root", "codex-child");
        fake.addEdge("codex-child", "codex-grandchild");

        const record = insertReplaySession(sessions, {
          id: "sess-codex-tree",
          nativeId: "codex-root",
          runtime: "codex",
          model: "gpt-5",
        });

        const live = new Live({
          record,
          session: fake.session,
          resumed: false,
          instructed: true,
          warn: () => undefined,
          onCommit: (_live, rows, fold, remoteSeq, requests, taskRunId) => {
            sessions.append(record, rows, fold, remoteSeq, requests, taskRunId);
          },
          onChange: () => undefined,
          onIdle: () => undefined,
          onContext: () => undefined,
        });

        const turn = live.prompt("Delegate deeply");
        await Promise.resolve();
        fake.emit(
          { kind: "model", model: "gpt-5-mini" },
          { sessionId: "codex-grandchild" },
        );
        fake.emit(
          {
            kind: "usage",
            usage: { tokens: { input: 300, output: 100 } },
          },
          { sessionId: "codex-grandchild", spanId: "gc-span" },
        );
        fake.emit(
          { kind: "text_delta", text: "Delegated.", messageId: "r1" },
          { sessionId: "codex-root" },
        );
        fake.emit(
          { kind: "turn_ended", outcome: { kind: "completed" } },
          { sessionId: "codex-root" },
        );
        const outcome = await turn;
        expect(outcome.end).toEqual({ status: "completed" });

        const usageRow = store.get(
          "SELECT model, thread_id, parent_thread_id, turn_id, total FROM usage WHERE session_id = ?",
          record.id,
        );
        expect(usageRow).toEqual({
          model: "gpt-5-mini",
          thread_id: "codex-grandchild",
          parent_thread_id: "codex-child",
          turn_id: "gc-span",
          total: 400,
        });

        await live.release();
      } finally {
        db.close();
        database.cleanup();
      }
    });

    it("settles user-aborted live turns as aborted even if the process exits, and unexpected exits as failed", async () => {
      const { database, db, store, sessions } = openReplayStore();
      try {
        // Case A: user abort followed by process exit -> aborted (not failed)
        const fakeAbort = createFakeSession("native-abort-1");
        const recAbort = insertReplaySession(sessions, {
          id: "sess-abort",
          nativeId: "native-abort-1",
        });
        const liveAbort = new Live({
          record: recAbort,
          session: fakeAbort.session,
          resumed: false,
          instructed: true,
          warn: () => undefined,
          onCommit: (_live, rows, fold, remoteSeq, requests, taskRunId) => {
            sessions.append(
              recAbort,
              rows,
              fold,
              remoteSeq,
              requests,
              taskRunId,
            );
          },
          onEnd: async (_live, turn, end) => {
            sessions.finishUsage(recAbort.id, turn.fold.id, end);
          },
          onChange: () => undefined,
          onIdle: () => undefined,
          onContext: () => undefined,
        });

        const abortRun = liveAbort.prompt("Run long job");
        await Promise.resolve();
        fakeAbort.emit({
          kind: "tool_call_started",
          callId: "long-1",
          tool: "Bash",
        });
        fakeAbort.emit({
          kind: "usage",
          usage: { tokens: { input: 300, output: 50 } },
        });
        await liveAbort.abort();
        fakeAbort.emit({ kind: "exited", code: 137, reason: "SIGKILL" });

        const abortOutcome = await abortRun;
        expect(abortOutcome.end).toEqual({ status: "aborted" });
        expect(liveAbort.gone).toBe(true);
        const abortUsage = store.get(
          "SELECT status, error FROM usage WHERE session_id = ?",
          recAbort.id,
        );
        expect(abortUsage).toEqual({ status: "aborted", error: null });

        // Case B: unexpected exit without user abort -> failed
        const fakeCrash = createFakeSession("native-crash-1");
        const recCrash = insertReplaySession(sessions, {
          id: "sess-crash",
          nativeId: "native-crash-1",
        });
        const liveCrash = new Live({
          record: recCrash,
          session: fakeCrash.session,
          resumed: false,
          instructed: true,
          warn: () => undefined,
          onCommit: (_live, rows, fold, remoteSeq, requests, taskRunId) => {
            sessions.append(
              recCrash,
              rows,
              fold,
              remoteSeq,
              requests,
              taskRunId,
            );
          },
          onEnd: async (_live, turn, end) => {
            sessions.finishUsage(recCrash.id, turn.fold.id, end);
          },
          onChange: () => undefined,
          onIdle: () => undefined,
          onContext: () => undefined,
        });

        const crashRun = liveCrash.prompt("Crash mid-tool");
        await Promise.resolve();
        fakeCrash.emit({
          kind: "tool_call_started",
          callId: "crash-1",
          tool: "Bash",
        });
        fakeCrash.emit({
          kind: "usage",
          usage: { tokens: { input: 400, output: 20 } },
        });
        fakeCrash.emit({ kind: "exited", code: 1, reason: "OOM" });

        const crashOutcome = await crashRun;
        expect(crashOutcome.end).toEqual({
          status: "failed",
          error: "the runtime exited (code 1): OOM",
        });
        const crashUsage = store.get(
          "SELECT status, error FROM usage WHERE session_id = ?",
          recCrash.id,
        );
        expect(crashUsage).toEqual({
          status: "error",
          error: "the runtime exited (code 1): OOM",
        });

        await liveAbort.release();
        await liveCrash.release();
      } finally {
        db.close();
        database.cleanup();
      }
    });

    it("folds shared chat, project-shared spokeIn, and task execution flows identically per ADR 0002 while separating usage attribution and task signals", async () => {
      const { database, db, store, sessions } = openReplayStore();
      try {
        // 1. Ordinary chat session
        const chatFake = createFakeSession("native-chat-1");
        const chatRec = insertReplaySession(sessions, {
          id: "sess-chat",
          conversationId: "conv-chat",
          taskId: null,
          nativeId: "native-chat-1",
        });
        const chatLive = new Live({
          record: chatRec,
          session: chatFake.session,
          resumed: false,
          instructed: true,
          warn: () => undefined,
          onCommit: (_live, rows, fold, remoteSeq, requests, taskRunId) => {
            sessions.append(
              chatRec,
              rows,
              fold,
              remoteSeq,
              requests,
              taskRunId,
            );
          },
          onChange: () => undefined,
          onIdle: () => undefined,
          onContext: () => undefined,
        });
        const chatOutcome = await playSharedAdr0002Script(
          chatLive,
          chatFake,
          null,
        );

        // 2. Task execution session (ADR 0002: same engine/fold path, separate taskRunId/taskId)
        const taskFake = createFakeSession("native-task-1");
        const taskRec = insertReplaySession(sessions, {
          id: "sess-task",
          conversationId: "conv-task",
          taskId: "task-1",
          nativeId: "native-task-1",
          runtime: "codex",
          model: "gpt-5",
        });
        const taskSignals: SessionTaskOutputSignal[] = [];
        const linkedSpans: { thread: string; span: string; run: string }[] = [];
        const taskLive = new Live({
          record: taskRec,
          session: taskFake.session,
          resumed: false,
          instructed: true,
          warn: () => undefined,
          onCommit: (_live, rows, fold, remoteSeq, requests, taskRunId) => {
            sessions.append(
              taskRec,
              rows,
              fold,
              remoteSeq,
              requests,
              taskRunId,
            );
          },
          onSpan: (thread, span, run) => {
            linkedSpans.push({ thread, span, run });
            sessions.linkRun(taskRec.id, thread, span, run);
          },
          onTaskOutput: (signal) => {
            taskSignals.push(signal);
          },
          onChange: () => undefined,
          onIdle: () => undefined,
          onContext: () => undefined,
        });
        const taskOutcome = await playSharedAdr0002Script(
          taskLive,
          taskFake,
          "run-1",
        );

        // Structural folding and replyOf() outputs are identical across chat and task flows
        expect(chatOutcome.end).toEqual({ status: "completed" });
        expect(taskOutcome.end).toEqual({ status: "completed" });
        expect(chatOutcome.rows.map((row) => row.role)).toEqual(
          taskOutcome.rows.map((row) => row.role),
        );
        expect(chatOutcome.rows.map((row) => row.role)).toEqual([
          "user",
          "assistant",
          "user",
          "assistant",
          "toolResult",
          "assistant",
        ]);
        expect(replyOf(chatOutcome.rows)).toEqual(replyOf(taskOutcome.rows));
        expect(replyOf(chatOutcome.rows)).toEqual({
          text: "All done.",
          thinking: "",
          process: [
            { type: "text", text: "Starting " },
            { type: "steer" },
            { type: "tool", id: "t1" },
          ],
          activity: [
            {
              id: "t1",
              name: "finish_task",
              input: { summary: "Done with tests" },
              output: "recorded",
              status: "completed",
            },
          ],
        });

        // Task-specific signals & usage attribution live outside Fold
        expect(taskSignals[0]).toEqual({
          taskId: "task-1",
          runId: "run-1",
          state: "active",
        });
        expect(taskSignals.at(-1)).toEqual({
          taskId: "task-1",
          runId: "run-1",
          state: "idle",
        });
        expect(linkedSpans).toEqual([
          { thread: "native-task-1", span: "span-1", run: "run-1" },
        ]);

        const chatUsageRow = store.get(
          "SELECT conversation_id, task_id, task_run_id, total FROM usage WHERE session_id = ?",
          chatRec.id,
        );
        const taskUsageRow = store.get(
          "SELECT conversation_id, task_id, task_run_id, total FROM usage WHERE session_id = ?",
          taskRec.id,
        );
        expect(chatUsageRow).toEqual({
          conversation_id: "conv-chat",
          task_id: null,
          task_run_id: null,
          total: 1250,
        });
        expect(taskUsageRow).toEqual({
          conversation_id: "conv-task",
          task_id: "task-1",
          task_run_id: "run-1",
          total: 1250,
        });

        // Automation task-final-answer prompt omits synthetic user briefing row in Fold
        const finalAnswerPromise = taskLive.prompt(
          "Provide final answer",
          undefined,
          [],
          { kind: "automation", source: "task-final-answer" },
          "run-1",
        );
        await Promise.resolve();
        taskFake.emit({
          kind: "text_delta",
          text: "Final summary.",
          messageId: "m3",
        });
        taskFake.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
        const finalAnswerOutcome = await finalAnswerPromise;
        expect(finalAnswerOutcome.rows.map((row) => row.role)).toEqual([
          "assistant",
        ]);

        // 3. Project-shared session (conversationId: null, spokeIn: "conv-topic-b")
        const sharedFake = createFakeSession("native-shared-1");
        const sharedRec = insertReplaySession(sessions, {
          id: "sess-shared",
          conversationId: null,
          projectId: "proj-1",
          taskId: null,
          nativeId: "native-shared-1",
        });
        sharedRec.spokeIn = "conv-topic-b";
        const sharedLive = new Live({
          record: sharedRec,
          session: sharedFake.session,
          resumed: false,
          instructed: true,
          warn: () => undefined,
          onCommit: (_live, rows, fold, remoteSeq, requests, taskRunId) => {
            sessions.append(
              sharedRec,
              rows,
              fold,
              remoteSeq,
              requests,
              taskRunId,
            );
          },
          onChange: () => undefined,
          onIdle: () => undefined,
          onContext: () => undefined,
        });
        const sharedTurn = sharedLive.prompt("Topic B question");
        await Promise.resolve();
        sharedFake.emit({
          kind: "text_delta",
          text: "Topic B reply",
          messageId: "sb1",
        });
        sharedFake.emit({
          kind: "usage",
          usage: { tokens: { input: 600, output: 100 } },
        });
        sharedFake.emit({ kind: "turn_ended", outcome: { kind: "completed" } });
        await sharedTurn;

        const sharedUsageRow = store.get(
          "SELECT conversation_id, task_id, total FROM usage WHERE session_id = ?",
          sharedRec.id,
        );
        expect(sharedUsageRow).toEqual({
          conversation_id: "conv-topic-b",
          task_id: null,
          total: 700,
        });

        await chatLive.release();
        await taskLive.release();
        await sharedLive.release();
      } finally {
        db.close();
        database.cleanup();
      }
    });
  });
});
