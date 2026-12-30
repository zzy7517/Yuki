import { describe, expect, it } from "vitest";
import { vibeTaskViews } from "../src/sessions/acp-children";

const listStart = {
  sessionUpdate: "tool_call",
  toolCallId: "list-1",
  title: "Listing subagents",
  status: "in_progress",
  _meta: { tool_name: "agents.list", effect_kind: "tool" },
};

const listEnd = {
  sessionUpdate: "tool_call_update",
  toolCallId: "list-1",
  status: "completed",
  content: [
    { type: "content", content: { type: "text", text: "Listed subagents" } },
  ],
  rawOutput: {
    type: "success",
    structured_content: {
      agents: [{ name: "scout", config_name: "explore", status: "idle" }],
    },
  },
  _meta: { tool_name: "agents.list", effect_kind: "tool" },
};

const spawnStart = {
  sessionUpdate: "tool_call",
  toolCallId: "spawn-1",
  title: "Starting scout",
  status: "in_progress",
  rawInput: { task: "Reply with pong.", agent: "explore" },
  _meta: {
    tool_name: "agents.spawn",
    effect_kind: "subagent",
    agent: "explore",
    task: "Reply with pong.",
  },
};

const spawnReady = {
  sessionUpdate: "tool_call_update",
  toolCallId: "spawn-1",
  title: "Starting scout",
  status: "completed",
  rawInput: { task: "Reply with pong.", agent: "explore" },
  _meta: {
    tool_name: "agents.spawn",
    effect_kind: "subagent",
    agent: "explore",
    task: "Reply with pong.",
    child_session_id: "child-1",
  },
};

describe("Vibe subagent task mapping", () => {
  it("does not treat a successful list, empty or not, as a started child", () => {
    expect(vibeTaskViews(listStart)).toEqual([]);
    expect(vibeTaskViews(listEnd)).toEqual([]);
    expect(
      vibeTaskViews({
        ...listEnd,
        rawOutput: { type: "success", structured_content: { agents: [] } },
      }),
    ).toEqual([]);
  });

  it("does not start a refused spawn that never became a subagent", () => {
    expect(
      vibeTaskViews({
        sessionUpdate: "tool_call",
        toolCallId: "spawn-bad",
        title: "agents.spawn",
        status: "failed",
        _meta: { tool_name: "agents.spawn", effect_kind: "tool" },
      }),
    ).toEqual([]);
  });

  it("starts a spawned child from structured spawn metadata, including the child session", () => {
    expect(vibeTaskViews(spawnStart)).toEqual([
      {
        kind: "task_started",
        taskId: "spawn-1",
        taskType: "agent",
        toolCallId: "spawn-1",
        background: true,
        nativeType: "explore",
        description: "Reply with pong.",
      },
    ]);
    expect(vibeTaskViews(spawnReady)).toEqual([
      {
        kind: "task_started",
        taskId: "spawn-1",
        taskType: "agent",
        toolCallId: "spawn-1",
        background: true,
        nativeType: "explore",
        description: "Reply with pong.",
        childSessionId: "child-1",
      },
    ]);
  });

  it("keeps concurrent spawns apart and ignores a title that only looks like a spawn", () => {
    expect(
      vibeTaskViews({
        ...spawnStart,
        toolCallId: "spawn-2",
        _meta: {
          tool_name: "agents.spawn",
          effect_kind: "subagent",
          agent: "explore",
          task: "Other work",
        },
      }),
    ).toMatchObject([{ taskId: "spawn-2", description: "Other work" }]);
    expect(
      vibeTaskViews({
        sessionUpdate: "tool_call",
        toolCallId: "looks-like",
        title: "Starting scout",
        status: "in_progress",
        _meta: { tool_name: "bash", effect_kind: "tool" },
      }),
    ).toEqual([]);
  });

  it("ends a started spawn only when that spawn itself fails or is cancelled", () => {
    expect(vibeTaskViews({ ...spawnReady, status: "failed" })).toEqual([
      { kind: "task_ended", taskId: "spawn-1", status: "failed" },
    ]);
    expect(vibeTaskViews({ ...spawnReady, status: "cancelled" })).toEqual([
      { kind: "task_ended", taskId: "spawn-1", status: "stopped" },
    ]);
    expect(
      vibeTaskViews(spawnReady).some((event) => event.kind === "task_ended"),
    ).toBe(false);
  });

  it("projects the child session identifier from a completed vibe launch", () => {
    expect(
      vibeTaskViews({
        sessionUpdate: "tool_call_update",
        toolCallId: "s1",
        status: "completed",
        _meta: {
          tool_name: "agents.spawn",
          effect_kind: "subagent",
          agent: "explore",
          task: "Scan repo",
          child_session_id: "vibe-child-1",
        },
      }),
    ).toEqual([
      {
        kind: "task_started",
        taskId: "s1",
        taskType: "agent",
        toolCallId: "s1",
        background: true,
        nativeType: "explore",
        description: "Scan repo",
        childSessionId: "vibe-child-1",
      },
    ]);
  });
});
