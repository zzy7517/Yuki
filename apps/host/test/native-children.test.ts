import { it, expect } from "vitest";
import { antigravityTaskViews, type EventBody } from "@botiverse/oar";
import { vibeTaskViews } from "@botiverse/oar/community";
import { NativeChildren } from "../src/sessions/native-children";

function fixture() {
  const children = new NativeChildren();
  const see = (body: EventBody, agentPath: string[] = [], sessionId = "root") =>
    children.see(
      { ...body, agentPath, sessionId, seq: 1, receivedAt: 1 },
      "root",
    );
  return { children, see };
}

it("follows native child sessions across parent turns and handles a reopened task", () => {
  const { children, see } = fixture();
  see({
    kind: "task_started",
    taskType: "agent",
    taskId: "t",
    childSessionId: "c",
    model: "start",
    background: true,
  });
  expect(see({ kind: "text_delta", text: "unrelated" }, [], "other")).toBe(
    false,
  );
  see({ kind: "model", model: "actual" }, [], "c");
  see({ kind: "task_ended", taskId: "t", status: "completed" });
  see({ kind: "text_delta", text: "late " }, [], "c");
  see({ kind: "text_delta", text: "output" }, [], "c");
  expect(children.view()).toMatchObject([
    {
      status: "completed",
      model: "actual",
      output: "late output",
      background: true,
    },
  ]);
  see({ kind: "task_updated", taskId: "t", status: "running" });
  expect(children.view()[0]?.output).toBeUndefined();
  see({ kind: "task_ended", taskId: "t", status: "failed", output: "reason" });
  see({ kind: "text_delta", text: "other" }, [], "c");
  expect(children.view()).toMatchObject([
    { status: "failed", output: "reason" },
  ]);
});

it("joins exact agent paths, excludes ambient tasks and keeps parent tool output separate", () => {
  const { children, see } = fixture();
  see({ kind: "task_started", taskType: "agent", taskId: "a", ambient: true });
  see({ kind: "task_started", taskType: "shell", taskId: "cmd" });
  see({
    kind: "task_started",
    taskType: "agent",
    taskId: "t",
    toolCallId: "one",
  });
  see(
    { kind: "task_started", taskType: "agent", taskId: "t", toolCallId: "one" },
    ["one"],
  );
  see({ kind: "text_delta", text: "first" }, ["one"]);
  see({ kind: "text_delta", text: "second" }, ["one", "one"]);
  see({ kind: "task_ended", taskId: "t", status: "stopped" }, ["one"]);
  see({
    kind: "task_started",
    taskType: "agent",
    taskId: "other",
    toolCallId: "two",
  });
  see({
    kind: "tool_call_ended",
    callId: "two",
    content: [{ type: "text", text: "report" }],
  });
  expect(children.view()).toMatchObject([
    { status: "running", output: "first" },
    { status: "stopped", output: "second" },
    { output: "report" },
  ]);
});

it("shows Vibe children mapped from spawn metadata and ignores a list query", () => {
  const { children, see } = fixture();
  for (const update of [
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "list-1",
      status: "completed",
      _meta: { tool_name: "agents.list", effect_kind: "tool" },
      rawOutput: {
        structured_content: {
          agents: [{ name: "scout", status: "idle" }],
        },
      },
    },
    {
      sessionUpdate: "tool_call",
      toolCallId: "spawn-1",
      status: "in_progress",
      _meta: {
        tool_name: "agents.spawn",
        effect_kind: "subagent",
        agent: "explore",
        task: "Reply with pong.",
      },
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "spawn-1",
      status: "completed",
      _meta: {
        tool_name: "agents.spawn",
        effect_kind: "subagent",
        agent: "explore",
        task: "Reply with pong.",
        child_session_id: "child-1",
      },
    },
  ]) {
    for (const body of vibeTaskViews(update)) see(body);
  }
  expect(children.view()).toMatchObject([
    { name: "Reply with pong.", status: "running", background: true },
  ]);
});

it("tracks concurrent Antigravity invoke_subagent calls with sanitized prompt summary, ignores failed launches, and settles kills", () => {
  const children = new NativeChildren("antigravity");
  let seq = 1;
  const feed = (body: EventBody) =>
    children.observeAll(
      {
        ...body,
        agentPath: [],
        sessionId: "root",
        seq: seq++,
        receivedAt: seq,
      },
      "root",
    );

  // Failed/refused invoke_subagent leaves no ghost entry.
  feed({
    kind: "tool_call_started",
    callId: "call-denied",
    tool: "invoke_subagent",
    input: JSON.stringify({
      Role: "Refused Worker",
      TypeName: "self",
      Prompt: "Should not appear",
    }),
  });
  feed({ kind: "tool_call_ended", callId: "call-denied", result: "failed" });
  for (const body of antigravityTaskViews({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-denied",
    name: "invoke_subagent",
    status: "failed",
    rawInput: { Role: "Refused Worker", TypeName: "self" },
  })) {
    feed(body);
  }
  expect(children.view()).toEqual([]);

  // Launch two concurrent subagents (one with childSessionId in content, one opaque like agy 1.6.2).
  feed({
    kind: "tool_call_started",
    callId: "call-a",
    tool: "invoke_subagent",
    input: JSON.stringify({
      Role: "Pipe Relay Client Auditor",
      TypeName: "research",
      Prompt: "Audit transport with token sk-secret1234567890abcdef",
    }),
  });
  feed({ kind: "tool_call_ended", callId: "call-a", result: "ok" });
  for (const body of antigravityTaskViews({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-a",
    name: "invoke_subagent",
    status: "completed",
    rawInput: {
      Role: "Pipe Relay Client Auditor",
      TypeName: "research",
      Prompt: "Audit transport with token sk-secret1234567890abcdef",
    },
    content: [
      {
        type: "content",
        content: {
          type: "text",
          text: 'Created the following subagent:\n{"conversationId":"child-conv-a"}',
        },
      },
    ],
  })) {
    feed(body);
  }

  feed({
    kind: "tool_call_started",
    callId: "call-b",
    tool: "invoke_subagent",
    input: JSON.stringify({
      Role: "Tasks LayerFS Auditor",
      TypeName: "self",
      Prompt: "Audit LayerFS invariants",
    }),
  });
  feed({ kind: "tool_call_ended", callId: "call-b", result: "ok" });
  for (const body of antigravityTaskViews({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-b",
    name: "invoke_subagent",
    status: "completed",
    rawInput: {
      Role: "Tasks LayerFS Auditor",
      TypeName: "self",
      Prompt: "Audit LayerFS invariants",
    },
  })) {
    feed(body);
  }

  const running = children.view();
  expect(running).toHaveLength(2);
  expect(running[0]).toMatchObject({
    name: "Pipe Relay Client Auditor",
    status: "running",
    background: true,
    capability: "summary_only",
    noTerminalEvent: true,
    runtime: "antigravity",
  });
  expect(running[0]?.summary).toContain("[research] Audit transport");
  expect(running[0]?.summary).not.toContain("sk-secret1234567890abcdef");
  expect(running[1]).toMatchObject({
    name: "Tasks LayerFS Auditor",
    status: "running",
    background: true,
    capability: "summary_only",
    noTerminalEvent: true,
    runtime: "antigravity",
    summary: "[self] Audit LayerFS invariants",
  });

  // Targeted kill by childSessionId stops only child A.
  for (const body of antigravityTaskViews({
    sessionUpdate: "tool_call_update",
    toolCallId: "kill-a",
    name: "manage_subagents",
    status: "completed",
    rawInput: { Action: "kill", ConversationIds: ["child-conv-a"] },
  })) {
    feed(body);
  }
  expect(children.view().map((item) => [item.name, item.status])).toEqual([
    ["Pipe Relay Client Auditor", "stopped"],
    ["Tasks LayerFS Auditor", "running"],
  ]);

  // manage_subagents kill_all stops remaining running children.
  feed({
    kind: "tool_call_started",
    callId: "kill-all-1",
    tool: "manage_subagents",
    input: JSON.stringify({ Action: "kill_all" }),
  });
  const changes = feed({
    kind: "tool_call_ended",
    callId: "kill-all-1",
    result: "ok",
  });
  expect(changes).toHaveLength(1);
  expect(children.view().map((item) => [item.name, item.status])).toEqual([
    ["Pipe Relay Client Auditor", "stopped"],
    ["Tasks LayerFS Auditor", "stopped"],
  ]);
});
