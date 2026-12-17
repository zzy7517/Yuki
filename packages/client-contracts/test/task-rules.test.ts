import { expect, it } from "vitest";
import {
  executorOf,
  isActiveRunStatus,
  isExecutingRunStatus,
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
