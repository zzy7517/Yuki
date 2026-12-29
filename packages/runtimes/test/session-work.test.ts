import { describe, expect, it, vi } from "vitest";
import {
  decideSessionWorkTransition,
  isSessionStatusBusy,
  SESSION_WORK_ACTIVITY_WINDOW_MS,
  SESSION_WORK_MAX_DESCRIPTION_CHARS,
  SessionWork,
  tracksSessionWorkRuntime,
} from "../src/session-work";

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

it("keeps busy true when the parent turn finishes first while a runtime task is still active", () => {
  const work = new SessionWork("claude");
  work.see({
    ...started,
    taskId: "bg-1",
    background: true,
    childSessionId: "child-1",
  });
  const statusSpy = vi.fn(() => ({
    value: {
      kind: "idle" as const,
      activity: { since: 0, lastEventAt: 0 },
    },
    seq: 10,
  }));
  const idleSession = { status: statusSpy };

  // Parent turn is already idle, but active background task keeps busy() true
  // without consulting session.status().
  expect(work.hasTasks).toBe(true);
  expect(work.busy(idleSession, 1_000_000)).toBe(true);
  expect(statusSpy).not.toHaveBeenCalled();

  // Non-task transcript events pass through unchanged and do not clear tasks.
  const textEvent = {
    kind: "text_delta" as const,
    sessionId: "root",
    agentPath: [],
    seq: 4,
    receivedAt: 2,
    text: "parent turn finished",
  };
  expect(work.see(textEvent)).toBe(textEvent);
  expect(work.hasTasks).toBe(true);

  work.see({
    ...ended,
    taskId: "bg-1",
    seq: 8,
  });
  expect(work.hasTasks).toBe(false);
  expect(work.busy(idleSession, 1_000_000)).toBe(false);
  expect(statusSpy).toHaveBeenCalledTimes(1);
});

it("ignores ambient updates, clears ambient on terminal, and protects reopened tasks until a terminal update", () => {
  const work = new SessionWork("claude");
  const update = {
    ...started,
    kind: "task_updated",
    status: "running",
    seq: 7,
  } as const;
  // Starting an ambient task removes any prior active entry for the same key.
  work.see(started);
  expect(work.hasTasks).toBe(true);
  work.see({ ...started, ambient: true });
  expect(work.hasTasks).toBe(false);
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

it("handles duplicate completions and all terminal update statuses idempotently", () => {
  const work = new SessionWork("codex");
  const child = { ...started, childSessionId: "child-dup" };
  work.see(child);
  // First completion via child thread
  const firstEnd = work.see({
    ...ended,
    sessionId: "child-dup",
    agentPath: [],
    seq: 6,
  });
  expect(firstEnd.sessionId).toBe("root");
  expect(work.hasTasks).toBe(false);

  // Duplicate completion via parent thread and via terminal task_updated
  work.see({ ...ended, seq: 7 });
  work.see({
    ...started,
    kind: "task_updated",
    status: "stopped",
    seq: 8,
  });
  work.see({
    ...started,
    kind: "task_updated",
    status: "completed",
    seq: 9,
  });
  work.see({
    ...started,
    kind: "task_updated",
    status: "failed",
    seq: 10,
  });
  // Unknown task completion is also a no-op
  work.see({ ...ended, taskId: "never-started", seq: 11 });
  expect(work.hasTasks).toBe(false);
  expect(work.before(12)).toEqual([]);

  // Thread association survives duplicate completions so a later child reopen still resolves to parent.
  const reopened = work.see({
    kind: "task_updated",
    seq: 12,
    receivedAt: 3,
    sessionId: "child-dup",
    agentPath: [],
    taskId: child.taskId,
    status: "running",
  });
  expect(reopened.sessionId).toBe("root");
  expect(work.hasTasks).toBe(true);
  expect(work.before(13)).toMatchObject([
    {
      kind: "task_started",
      sessionId: "root",
      seq: 3,
      childSessionId: "child-dup",
    },
  ]);
  work.see({ ...ended, seq: 13 });
  expect(work.hasTasks).toBe(false);
});

it("settles a Codex follow-up reported by its child thread across multiple reopen cycles", () => {
  const work = new SessionWork("codex");
  const child = { ...started, childSessionId: started.taskId };
  work.see(child);
  work.see(ended);
  expect(work.hasTasks).toBe(false);

  // Cycle 1 reopen with status: "running"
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
    { kind: "task_started", sessionId: "root", childSessionId: "same", seq: 3 },
  ]);
  // Subsequent active non-terminal update must not overwrite the original start metadata.
  work.see({
    kind: "task_updated",
    seq: 8,
    receivedAt: 3,
    sessionId: child.childSessionId,
    agentPath: [],
    taskId: child.taskId,
    status: "paused",
  });
  expect(work.before(8)).toMatchObject([{ kind: "task_started", seq: 3 }]);

  work.see({ ...ended, seq: 9 });
  expect(work.hasTasks).toBe(false);

  // Cycle 2 reopen via background: true (without status)
  work.see({
    kind: "task_updated",
    seq: 10,
    receivedAt: 4,
    sessionId: child.childSessionId,
    agentPath: [],
    taskId: child.taskId,
    background: true,
  });
  expect(work.hasTasks).toBe(true);
  work.see({ ...ended, seq: 11 });
  expect(work.hasTasks).toBe(false);

  // Update without status or background does not resurrect a completed task.
  work.see({
    kind: "task_updated",
    seq: 12,
    receivedAt: 5,
    sessionId: child.childSessionId,
    agentPath: [],
    taskId: child.taskId,
    description: "summary only",
  });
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
    const event = {
      kind: "task_started" as const,
      sessionId: "root",
      agentPath: [],
      seq: 10,
      receivedAt: 1,
      taskId: "call-1",
      toolCallId: "call-1",
      taskType: "agent" as const,
      background: true,
    };
    expect(work.see(event)).toBe(event);
    expect(work.hasTasks).toBe(false);
    expect(work.before(20)).toEqual([]);
    expect(
      work.busy(
        {
          status: () => ({ value: { kind: "idle" }, seq: 10 }),
        },
        100_000,
      ),
    ).toBe(false);
    expect(
      work.busy(
        {
          status: () => ({
            value: {
              kind: "running",
              sinceSeq: 1,
              phase: "thinking",
              lastEventAt: 1,
            },
            seq: 10,
          }),
        },
        100_000,
      ),
    ).toBe(true);
  }
});

it("clears and reopens a non-Codex task from its child thread while scoping nested paths and mismatched taskIds", () => {
  const work = new SessionWork("claude");
  const childStart = {
    ...started,
    agentPath: ["lead"],
    childSessionId: "child-session",
  } as const;
  work.see(childStart);
  expect(work.hasTasks).toBe(true);

  // Nested agentPath inside child-session does NOT rewrite to parent.
  const nestedEnd = work.see({
    ...ended,
    sessionId: "child-session",
    agentPath: ["grandchild"],
    seq: 5,
  });
  expect(nestedEnd.sessionId).toBe("child-session");
  expect(nestedEnd.agentPath).toEqual(["grandchild"]);
  expect(work.hasTasks).toBe(true);

  // Different taskId on child-session root does NOT rewrite to parent.
  const otherTaskEnd = work.see({
    ...ended,
    sessionId: "child-session",
    agentPath: [],
    taskId: "different-task",
    seq: 5,
  });
  expect(otherTaskEnd.sessionId).toBe("child-session");
  expect(work.hasTasks).toBe(true);

  // Matching root child-session + taskId rewrites to parent sessionId & agentPath.
  const resolved = work.see({
    ...ended,
    sessionId: "child-session",
    agentPath: [],
    seq: 6,
  });
  expect(resolved.sessionId).toBe("root");
  expect(resolved.agentPath).toEqual(["lead"]);
  expect(work.hasTasks).toBe(false);
  expect(work.before(7)).toEqual([]);

  // Reopening from child-session re-associates to parent ["lead"] and restores original start.
  const reopened = work.see({
    kind: "task_updated",
    sessionId: "child-session",
    agentPath: [],
    taskId: "same",
    status: "pending",
    seq: 7,
    receivedAt: 2,
  });
  expect(reopened.sessionId).toBe("root");
  expect(reopened.agentPath).toEqual(["lead"]);
  expect(work.hasTasks).toBe(true);
  expect(work.before(8)).toEqual([childStart]);
});

it("caps stored task descriptions at 4096 chars while returning the original event", () => {
  const work = new SessionWork("claude");
  const longDescription = "x".repeat(SESSION_WORK_MAX_DESCRIPTION_CHARS + 250);
  const startEvent = {
    ...started,
    description: longDescription,
  };
  const returned = work.see(startEvent);
  expect(returned).toBe(startEvent);
  const seeded = work.before(10);
  expect(seeded).toHaveLength(1);
  expect(seeded[0]?.description?.length).toBe(
    SESSION_WORK_MAX_DESCRIPTION_CHARS,
  );
});

it("ingests task events from frame RawEvents and ignores non-frame records", () => {
  const work = new SessionWork("claude");
  work.seeRecord({
    kind: "response",
    requestId: "req-1",
    sessionId: "root",
    agentPath: [],
    seq: 1,
    receivedAt: 10,
    body: { kind: "accepted" },
  });
  expect(work.hasTasks).toBe(false);

  work.seeRecord({
    kind: "frame",
    sessionId: "root",
    agentPath: ["sub"],
    seq: 2,
    receivedAt: 20,
    body: {
      type: "system/task",
      native: {},
      events: [
        { kind: "text_delta", text: "ignored" },
        { kind: "task_started", taskId: "t1", taskType: "agent" },
      ],
    },
  });
  expect(work.hasTasks).toBe(true);
  expect(work.before(3)).toMatchObject([
    {
      kind: "task_started",
      sessionId: "root",
      agentPath: ["sub"],
      seq: 2,
      receivedAt: 20,
      taskId: "t1",
    },
  ]);

  work.seeRecord({
    kind: "frame",
    sessionId: "root",
    agentPath: ["sub"],
    seq: 3,
    receivedAt: 30,
    body: {
      type: "system/task",
      native: {},
      events: [{ kind: "task_ended", taskId: "t1", status: "completed" }],
    },
  });
  expect(work.hasTasks).toBe(false);
});

describe("pure session-work predicates and deterministic busy clock", () => {
  it("evaluates runtime tracking eligibility and transition actions", () => {
    expect(tracksSessionWorkRuntime("claude")).toBe(true);
    expect(tracksSessionWorkRuntime("codex")).toBe(true);
    expect(tracksSessionWorkRuntime("antigravity")).toBe(false);
    expect(tracksSessionWorkRuntime("vibe")).toBe(false);

    expect(
      decideSessionWorkTransition({
        tracksWork: false,
        kind: "task_started",
        ambient: false,
        status: undefined,
        background: false,
        isActive: false,
        isAmbient: false,
      }),
    ).toBe("ignore");
    expect(
      decideSessionWorkTransition({
        tracksWork: true,
        kind: "task_started",
        ambient: true,
        status: undefined,
        background: false,
        isActive: true,
        isAmbient: false,
      }),
    ).toBe("mark_ambient");
    expect(
      decideSessionWorkTransition({
        tracksWork: true,
        kind: "task_updated",
        ambient: false,
        status: "running",
        background: false,
        isActive: false,
        isAmbient: false,
      }),
    ).toBe("reopen_active");
    expect(
      decideSessionWorkTransition({
        tracksWork: true,
        kind: "task_updated",
        ambient: false,
        status: "running",
        background: false,
        isActive: false,
        isAmbient: true,
      }),
    ).toBe("ignore");
  });

  it("checks the 60s activity window deterministically at exact boundaries", () => {
    const lastEventAt = 100_000;
    const idleWithActivity = {
      kind: "idle",
      activity: { lastEventAt },
    } as const;
    expect(
      isSessionStatusBusy(
        false,
        idleWithActivity,
        lastEventAt + SESSION_WORK_ACTIVITY_WINDOW_MS - 1,
      ),
    ).toBe(true);
    expect(
      isSessionStatusBusy(
        false,
        idleWithActivity,
        lastEventAt + SESSION_WORK_ACTIVITY_WINDOW_MS,
      ),
    ).toBe(false);
    expect(
      isSessionStatusBusy(
        false,
        { kind: "idle", pendingPrompt: { id: "p1" } },
        lastEventAt + 10 * SESSION_WORK_ACTIVITY_WINDOW_MS,
      ),
    ).toBe(true);
    expect(
      isSessionStatusBusy(
        true,
        { kind: "idle" },
        lastEventAt + 10 * SESSION_WORK_ACTIVITY_WINDOW_MS,
      ),
    ).toBe(true);
  });
});
