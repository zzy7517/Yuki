import { expect, it } from "vitest";
import { SessionWork } from "../src/session-work";

const started = {
  kind: "task_started",
  sessionId: "root",
  agentPath: [],
  seq: 3,
  receivedAt: 1,
  taskId: "same",
  taskType: "agent",
} as const;
const ended = {
  ...started,
  seq: 6,
  kind: "task_ended",
  status: "completed",
} as const;

it("keeps outstanding starts outside the replay, scoped to the exact session and path", () => {
  const work = new SessionWork("claude");
  work.see(started);
  work.see({ ...started, agentPath: ["nested"] });
  work.see({ ...ended, sessionId: "another" });
  work.see({ ...ended, agentPath: ["nested"] });
  expect(work.before(3)).toEqual([]);
  expect(work.before(4)).toEqual([started]);
  work.see(ended);
  expect(work.hasTasks).toBe(false);
  expect(work.before(7)).toEqual([]);
});

it("ignores ambient updates and protects reopened tasks until a terminal update", () => {
  const work = new SessionWork("claude");
  const update = {
    ...started,
    kind: "task_updated",
    status: "running",
    seq: 7,
  } as const;
  work.see({ ...started, ambient: true });
  work.see(update);
  expect(work.hasTasks).toBe(false);
  work.see(ended);
  work.see(update);
  expect(work.hasTasks).toBe(true);
  work.see({ ...update, status: "failed" });
  expect(work.hasTasks).toBe(false);
  expect(
    work.busy({
      status() {
        throw new Error("unreadable");
      },
    }),
  ).toBe(true);
});

it("settles a Codex follow-up reported by its child thread when the parent ends it", () => {
  const work = new SessionWork("codex");
  const child = { ...started, childSessionId: started.taskId };
  work.see(child);
  work.see(ended);
  expect(work.hasTasks).toBe(false);
  work.see({
    kind: "task_updated",
    seq: 7,
    receivedAt: 2,
    sessionId: child.childSessionId,
    agentPath: [],
    taskId: child.taskId,
    status: "running",
  });
  expect(work.hasTasks).toBe(true);
  expect(work.before(8)).toMatchObject([
    { kind: "task_started", sessionId: "root", childSessionId: "same" },
  ]);
  work.see({ ...ended, seq: 8 });
  expect(work.hasTasks).toBe(false);
});

it("settles a Codex thread reopened after resume without its original start", () => {
  const work = new SessionWork("codex");
  work.see({
    kind: "task_updated",
    taskId: "child",
    sessionId: "child",
    agentPath: [],
    status: "running",
    seq: 1,
    receivedAt: 1,
  });
  expect(work.hasTasks).toBe(true);
  work.see({ ...ended, taskId: "child" });
  expect(work.hasTasks).toBe(false);
});

it("settles Antigravity subagents by childSessionId on kill and clears all on manage_subagents kill_all", () => {
  const work = new SessionWork("antigravity");
  work.see({
    kind: "task_started",
    sessionId: "root",
    agentPath: [],
    seq: 10,
    receivedAt: 1,
    taskId: "call-1",
    toolCallId: "call-1",
    childSessionId: "child-uuid-1",
    taskType: "agent",
    background: true,
  });
  work.see({
    kind: "task_started",
    sessionId: "root",
    agentPath: [],
    seq: 11,
    receivedAt: 2,
    taskId: "call-2",
    toolCallId: "call-2",
    taskType: "agent",
    background: true,
  });
  expect(work.hasTasks).toBe(true);
  // Targeted kill references childSessionId rather than launch toolCallId.
  work.see({
    kind: "task_ended",
    sessionId: "root",
    agentPath: [],
    seq: 12,
    receivedAt: 3,
    taskId: "child-uuid-1",
    status: "stopped",
  });
  expect(work.hasTasks).toBe(true);
  expect(work.before(20)).toMatchObject([{ taskId: "call-2" }]);

  // Failed kill_all does not clear remaining tasks.
  work.see({
    kind: "tool_call_started",
    sessionId: "root",
    agentPath: [],
    seq: 13,
    receivedAt: 4,
    callId: "manage-fail",
    tool: "manage_subagents",
    input: JSON.stringify({ Action: "kill_all" }),
  });
  work.see({
    kind: "tool_call_ended",
    sessionId: "root",
    agentPath: [],
    seq: 14,
    receivedAt: 5,
    callId: "manage-fail",
    result: "failed",
  });
  expect(work.hasTasks).toBe(true);

  // Completed kill_all settles all remaining active Antigravity subagents.
  work.see({
    kind: "tool_call_started",
    sessionId: "root",
    agentPath: [],
    seq: 15,
    receivedAt: 6,
    callId: "manage-ok",
    tool: "manage_subagents",
    input: JSON.stringify({ Action: "kill_all" }),
  });
  work.see({
    kind: "tool_call_ended",
    sessionId: "root",
    agentPath: [],
    seq: 16,
    receivedAt: 7,
    callId: "manage-ok",
    result: "ok",
  });
  expect(work.hasTasks).toBe(false);
  expect(work.before(20)).toEqual([]);
});
