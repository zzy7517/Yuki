import type { RemoteScheduleRun } from "@yuki/client-contracts";
import { expect, it } from "vitest";
import { isRemoteScheduleRun } from "../src/schedule-run";

const legacy: RemoteScheduleRun = {
  id: "run",
  scheduleId: "plan",
  trigger: "schedule",
  scheduledFor: 100,
  startedAt: 110,
  finishedAt: null,
  status: "running",
  runtimeId: "claude",
  cwd: "/repo",
  nativeSessionId: null,
  output: null,
  error: null,
  targetGone: false,
  nextRunAt: 150,
  scheduleStatus: "active",
  runCount: 0,
};
const definition = {
  name: "Check",
  prompt: "Inspect",
  cwd: "/repo",
  cron: "0 9 * * *",
  timezone: "UTC",
  maxRuns: null,
  archiveOnFinish: false,
};
const owner = { projectId: "project", directoryId: "dir", agentId: null };

it("accepts a v1 receipt, an ownerless snapshot and a fully attributed run", () => {
  expect(isRemoteScheduleRun(legacy)).toBe(true);
  expect(isRemoteScheduleRun({ ...legacy, definition })).toBe(true);
  const finished: RemoteScheduleRun = {
    ...legacy,
    status: "succeeded",
    trigger: "manual",
    finishedAt: 120,
    nativeSessionId: "session",
    output: "done",
    scheduleStatus: "paused",
    nextRunAt: null,
    definition: { ...definition, owner },
  };
  expect(isRemoteScheduleRun({ ...finished, futureField: true })).toBe(true);
  expect(
    isRemoteScheduleRun({
      ...finished,
      status: "failed",
      error: "gone",
      targetGone: true,
      scheduleStatus: "completed",
      definition: {
        ...definition,
        maxRuns: 3,
        owner: { ...owner, agentId: "agent" },
      },
    }),
  ).toBe(true);
});

it.each([
  { id: undefined },
  { scheduleId: null },
  { status: "cancelled" },
  { trigger: "auto" },
  { scheduleStatus: "unknown" },
  { runCount: "3" },
  { startedAt: Number.NaN },
  { output: {} },
  { targetGone: "false" },
  { profileId: 42 },
  { definition: null },
  { definition: { ...definition, prompt: false } },
  { definition: { ...definition, owner: { ...owner, agentId: 3 } } },
])("rejects a malformed receipt without coercion (%j)", (changes) => {
  expect(isRemoteScheduleRun({ ...legacy, ...changes })).toBe(false);
});
