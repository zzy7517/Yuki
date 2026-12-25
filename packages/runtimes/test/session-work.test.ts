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

it("does not pin hasTasks or busy forever for Antigravity and Vibe spawns that lack terminal ACP events", () => {
  for (const runtime of ["antigravity", "vibe"]) {
    const work = new SessionWork(runtime);
    work.see({
      kind: "task_started",
      sessionId: "root",
      agentPath: [],
      seq: 10,
      receivedAt: 1,
      taskId: "call-1",
      toolCallId: "call-1",
      taskType: "agent",
      background: true,
    });
    expect(work.hasTasks).toBe(false);
    expect(work.before(20)).toEqual([]);
    expect(
      work.busy({
        status: () => ({ value: { kind: "idle" }, seq: 10 }),
      }),
    ).toBe(false);
    expect(
      work.busy({
        status: () => ({
          value: {
            kind: "running",
            sinceSeq: 1,
            phase: "thinking",
            lastEventAt: 1,
          },
          seq: 10,
        }),
      }),
    ).toBe(true);
  }
});

it("clears a non-Codex task ended from its child thread", () => {
  const work = new SessionWork("claude");
  const childStart = {
    ...started,
    childSessionId: "child-session",
  } as const;
  work.see(childStart);
  expect(work.hasTasks).toBe(true);
  const resolved = work.see({
    ...ended,
    sessionId: "child-session",
    agentPath: [],
  });
  expect(resolved.sessionId).toBe("root");
  expect(work.hasTasks).toBe(false);
  expect(work.before(7)).toEqual([]);
});
