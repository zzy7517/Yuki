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
  const work = new SessionWork();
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
  const work = new SessionWork();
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
