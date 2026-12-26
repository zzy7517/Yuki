import { describe, expect, it } from "vitest";
import {
  nextRunAfterClaim,
  scheduleAfterRun,
  scheduleConcurrency,
  scheduleOnStartup,
  scheduleTick,
} from "../src/schedule-progress";

const due = Date.parse("2026-06-01T09:00:00Z");
const day = 24 * 60 * 60_000;
const active = {
  status: "active",
  cron: "0 9 * * *",
  timezone: "UTC",
  maxRuns: 2,
  nextRunAt: due,
} as const;

describe("automatic schedule claims", () => {
  it.each([
    [undefined, 2],
    [0, 2],
    [0.9, 2],
    [Infinity, 2],
    [Number.NaN, 2],
    [1, 1],
    [3.9, 3],
  ] as const)("limits concurrency for %s", (value, expected) => {
    expect(scheduleConcurrency(value)).toBe(expected);
  });

  it.each([
    ["due", {}, 1, 1, { action: "run", scheduledFor: due }],
    ["at capacity", {}, 1, 2, { action: "full" }],
    ["future", { nextRunAt: due + day }, 1, 2, { action: "skip" }],
    ["paused", { status: "paused" }, 2, 2, { action: "skip" }],
    ["at limit", { nextRunAt: null }, 2, 2, { action: "complete" }],
  ] as const)(
    "decides a tick for a %s plan",
    (_, changes, completed, running, result) => {
      expect(
        scheduleTick(
          { ...active, ...changes },
          {
            completed,
            now: due + 1,
            running,
            limit: 2,
          },
        ),
      ).toEqual(result);
    },
  );

  it("skips missed slots and reserves no more after the last run", () => {
    const now = due + 3 * day;
    expect(nextRunAfterClaim(active, 0, due, now)).toBe(now + day);
    expect(nextRunAfterClaim(active, 1, due, now)).toBeNull();
  });

  it("advances only stale slots on restart and retires exhausted plans", () => {
    const future = { ...active, nextRunAt: due + day };
    expect(scheduleOnStartup(future, 1, due)).toBeUndefined();
    expect(scheduleOnStartup(future, 2, due)).toEqual({
      status: "completed",
      nextRunAt: null,
    });
    for (const nextRunAt of [due - day, due, null]) {
      expect(scheduleOnStartup({ ...active, nextRunAt }, 1, due)).toEqual({
        status: "active",
        nextRunAt: due + day,
      });
    }
  });
});

describe("finishing against the latest definition", () => {
  const finish = {
    claimed: active,
    trigger: "schedule",
    completed: 2,
    finishedAt: due + 1,
    claimFloor: due + 2 * day,
  } as const;

  it.each([
    ["limit reached", {}, "completed", null],
    ["raised limit", { maxRuns: 3 }, "active", finish.claimFloor],
    ["paused", { status: "paused", nextRunAt: null }, "paused", null],
    ["new cron", { maxRuns: null, cron: "1 9 * * *" }, "active", due + 60_000],
    [
      "new timezone",
      { maxRuns: null, timezone: "Asia/Tokyo" },
      "active",
      due + 15 * 60 * 60_000,
    ],
  ] as const)("%s", (_, changes, status, nextRunAt) => {
    expect(scheduleAfterRun({ ...active, ...changes }, finish)).toEqual({
      status,
      nextRunAt,
    });
  });

  it("does not advance a manual run even at the limit", () => {
    expect(scheduleAfterRun(active, { ...finish, trigger: "manual" })).toEqual({
      status: "active",
      nextRunAt: due,
    });
  });
});
