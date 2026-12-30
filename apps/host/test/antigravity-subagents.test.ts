import { describe, expect, it } from "vitest";
import { antigravityTaskViews } from "../src/sessions/acp-children";

const invokeStart = {
  sessionUpdate: "tool_call",
  toolCallId: "call_13428793775734185927",
  name: "invoke_subagent",
  title: "Run invoke_subagent",
  kind: "other",
  status: "in_progress",
  args: {
    Prompt: "Audit Pipe/Wire transport in task-314.",
    Role: "Pipe Relay Client Auditor",
    TypeName: "research",
  },
  rawInput: {
    Prompt: "Audit Pipe/Wire transport in task-314.",
    Role: "Pipe Relay Client Auditor",
    TypeName: "research",
  },
};

const invokeReady = {
  ...invokeStart,
  sessionUpdate: "tool_call_update",
  status: "completed",
};

describe("Antigravity subagent task mapping", () => {
  it("ignores define_subagent, send_message, manage_subagents list, and spoofed titles", () => {
    expect(
      antigravityTaskViews({
        sessionUpdate: "tool_call_update",
        toolCallId: "def-1",
        name: "define_subagent",
        status: "completed",
        rawInput: { Name: "auditor", Description: "Read-only auditor" },
      }),
    ).toEqual([]);
    expect(
      antigravityTaskViews({
        sessionUpdate: "tool_call_update",
        toolCallId: "msg-1",
        name: "send_message",
        status: "completed",
        rawInput: { Recipient: "child-uuid-1", Message: "Please hurry." },
      }),
    ).toEqual([]);
    expect(
      antigravityTaskViews({
        sessionUpdate: "tool_call_update",
        toolCallId: "list-1",
        name: "manage_subagents",
        status: "completed",
        rawInput: { Action: "list" },
      }),
    ).toEqual([]);
    expect(
      antigravityTaskViews({
        sessionUpdate: "tool_call_update",
        toolCallId: "fake-1",
        name: "run_command",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { CommandLine: "echo invoke_subagent" },
      }),
    ).toEqual([]);
  });

  it("emits task_started only when invoke_subagent confirms creation, not while in_progress", () => {
    expect(antigravityTaskViews(invokeStart)).toEqual([]);
    expect(antigravityTaskViews(invokeReady)).toEqual([
      {
        kind: "task_started",
        taskId: "call_13428793775734185927",
        taskType: "agent",
        toolCallId: "call_13428793775734185927",
        background: true,
        nativeType: "research",
        description: "Pipe Relay Client Auditor",
      },
    ]);
    expect(
      antigravityTaskViews(invokeReady).some(
        (event) => event.kind === "task_ended",
      ),
    ).toBe(false);
  });

  it("extracts childSessionId from rawOutput, content, or _meta and skips Model=inherit", () => {
    expect(
      antigravityTaskViews({
        ...invokeReady,
        toolCallId: "call-with-content",
        rawInput: {
          Prompt: "Line 1 of prompt\nLine 2 of prompt",
          TypeName: "self",
          Model: "inherit",
        },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: 'Created the following subagent:\n{\n  "conversationId": "e84b9d8f-30a5-4d18-b441-00c4c1808f91",\n  "logAbsoluteUri": "file:///tmp/log"\n}',
            },
          },
        ],
      }),
    ).toEqual([
      {
        kind: "task_started",
        taskId: "e84b9d8f-30a5-4d18-b441-00c4c1808f91",
        taskType: "agent",
        toolCallId: "call-with-content",
        background: true,
        nativeType: "self",
        description: "Line 1 of prompt",
        childSessionId: "e84b9d8f-30a5-4d18-b441-00c4c1808f91",
      },
    ]);

    expect(
      antigravityTaskViews({
        ...invokeReady,
        toolCallId: "call-with-model",
        rawInput: {
          Role: "Fast Researcher",
          TypeName: "research",
          Model: "flash",
        },
        rawOutput: {
          conversationId: "ff31e3cc-ff8f-4288-9cd1-201c56b48281",
        },
      }),
    ).toEqual([
      {
        kind: "task_started",
        taskId: "ff31e3cc-ff8f-4288-9cd1-201c56b48281",
        taskType: "agent",
        toolCallId: "call-with-model",
        background: true,
        nativeType: "research",
        description: "Fast Researcher",
        model: "flash",
        childSessionId: "ff31e3cc-ff8f-4288-9cd1-201c56b48281",
      },
    ]);
  });

  it("returns no events for failed, cancelled, or isError invoke_subagent updates (zero orphan rows)", () => {
    expect(
      antigravityTaskViews({
        ...invokeReady,
        status: "failed",
        rawOutput: { error: "Unknown subagent type" },
      }),
    ).toEqual([]);
    expect(
      antigravityTaskViews({
        ...invokeReady,
        status: "cancelled",
      }),
    ).toEqual([]);
    expect(
      antigravityTaskViews({
        ...invokeReady,
        rawOutput: { isError: true, message: "Permission denied" },
      }),
    ).toEqual([]);
  });

  it("ends targeted subagents on completed manage_subagents kill and ignores in_progress/failed kills", () => {
    expect(
      antigravityTaskViews({
        sessionUpdate: "tool_call",
        toolCallId: "kill-1",
        name: "manage_subagents",
        status: "in_progress",
        rawInput: { Action: "kill", ConversationIds: ["child-a"] },
      }),
    ).toEqual([]);
    expect(
      antigravityTaskViews({
        sessionUpdate: "tool_call_update",
        toolCallId: "kill-1",
        name: "manage_subagents",
        status: "failed",
        rawInput: { Action: "kill", ConversationIds: ["child-a"] },
      }),
    ).toEqual([]);
    expect(
      antigravityTaskViews({
        sessionUpdate: "tool_call_update",
        toolCallId: "kill-1",
        name: "manage_subagents",
        status: "completed",
        rawInput: {
          Action: "kill",
          ConversationIds: ["child-a", "child-b", "child-a", ""],
        },
      }),
    ).toEqual([
      { kind: "task_ended", taskId: "child-a", status: "stopped" },
      { kind: "task_ended", taskId: "child-b", status: "stopped" },
    ]);
  });

  it("projects the child session identifier from a completed antigravity launch", () => {
    expect(
      antigravityTaskViews({
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        name: "invoke_subagent",
        status: "completed",
        rawInput: { Role: "Auditor", TypeName: "research" },
        rawOutput: { conversationId: "child-1" },
      }),
    ).toEqual([
      {
        kind: "task_started",
        taskId: "child-1",
        taskType: "agent",
        toolCallId: "c1",
        background: true,
        nativeType: "research",
        description: "Auditor",
        childSessionId: "child-1",
      },
    ]);
  });
});
