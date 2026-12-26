import { expect, it } from "vitest";
import {
  compareTaskPinned,
  executorOf,
  isActiveRunStatus,
  isExecutingRunStatus,
  isTaskPinnable,
  TASK_STATUSES,
} from "../src/index";

it("only queued runs are active without executing", () => {
  for (const status of ["starting", "running"] as const) {
    expect(isActiveRunStatus(status)).toBe(true);
    expect(isExecutingRunStatus(status)).toBe(true);
  }
  expect(isActiveRunStatus("queued")).toBe(true);
  expect(isExecutingRunStatus("queued")).toBe(false);
  for (const status of [
    undefined,
    null,
    "completed",
    "failed",
    "interrupted",
  ] as const) {
    expect(isActiveRunStatus(status)).toBe(false);
    expect(isExecutingRunStatus(status)).toBe(false);
  }
});

it("prefers the assignee, falls back to the creator, and allows no executor", () => {
  const createdBy = { agentId: "creator" };
  expect(executorOf({ assigneeAgentId: "worker", createdBy })).toBe("worker");
  expect(executorOf({ assigneeAgentId: null, createdBy })).toBe("creator");
  expect(executorOf({ createdBy: { agentId: null } })).toBeNull();
  expect(executorOf({})).toBeNull();
});

it("only allows pinning unarchived active tasks outside later, done, and cancelled", () => {
  const unpinnable = new Set(["later", "done", "cancelled"]);
  for (const status of TASK_STATUSES) {
    const expected = !unpinnable.has(status);
    expect(isTaskPinnable({ status })).toBe(expected);
    expect(isTaskPinnable({ status, archivedAt: null })).toBe(expected);
    expect(isTaskPinnable({ status, archivedAt: 1_700_000_000_000 })).toBe(
      false,
    );
  }
});

it("orders pinned tasks before unpinned tasks and treats equal pin states as tied", () => {
  expect(compareTaskPinned({ pinned: true }, { pinned: false })).toBeLessThan(
    0,
  );
  expect(compareTaskPinned({ pinned: true }, {})).toBeLessThan(0);
  expect(
    compareTaskPinned({ pinned: false }, { pinned: true }),
  ).toBeGreaterThan(0);
  expect(compareTaskPinned({}, { pinned: true })).toBeGreaterThan(0);
  expect(compareTaskPinned({ pinned: true }, { pinned: true })).toBe(0);
  expect(compareTaskPinned({ pinned: false }, { pinned: false })).toBe(0);
  expect(compareTaskPinned({}, { pinned: false })).toBe(0);
});
