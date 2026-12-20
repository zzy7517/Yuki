import { it, expect } from "vitest";
import type { EventBody } from "@botiverse/oar";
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
