import { describe, expect, it } from "vitest";
import {
  decideClaimNextRun,
  decideScheduleAfterRun,
  decideScheduleStartup,
  nextRunAfterClaim,
  resolveScheduleSlot,
  scheduleAfterRun,
  scheduleConcurrency,
  scheduleOnStartup,
  scheduleTick,
} from "../src/schedule-progress";

const due = Date.parse("2026-06-01T09:00:00Z");
const day = 24 * 60 * 60_000;
const hour = 60 * 60_000;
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
    [-1, 2],
    [-Infinity, 2],
    [0.9, 2],
    [Infinity, 2],
    [Number.NaN, 2],
    [1, 1],
    [2, 2],
    [3.9, 3],
    [10, 10],
  ] as const)("limits concurrency for %s", (value, expected) => {
    expect(scheduleConcurrency(value)).toBe(expected);
  });

  it.each([
    ["due", {}, 1, 1, due + 1, { action: "run", scheduledFor: due }],
    ["exact due boundary", {}, 0, 0, due, { action: "run", scheduledFor: due }],
    ["one ms before due", {}, 0, 0, due - 1, { action: "skip" }],
    ["at capacity", {}, 1, 2, due + 1, { action: "full" }],
    ["over capacity", {}, 1, 3, due + 1, { action: "full" }],
    ["future", { nextRunAt: due + day }, 1, 2, due + 1, { action: "skip" }],
    [
      "null nextRunAt under limit",
      { nextRunAt: null },
      0,
      2,
      due + 1,
      { action: "skip" },
    ],
    [
      "paused at limit",
      { status: "paused" },
      2,
      2,
      due + 1,
      { action: "skip" },
    ],
    [
      "completed at limit",
      { status: "completed" },
      2,
      0,
      due + 1,
      { action: "skip" },
    ],
    [
      "at limit with null slot",
      { nextRunAt: null },
      2,
      2,
      due + 1,
      { action: "complete" },
    ],
    [
      "at limit with future slot and full capacity",
      { nextRunAt: due + day },
      2,
      2,
      due + 1,
      { action: "complete" },
    ],
    [
      "over limit (maxRuns lowered after runs)",
      { maxRuns: 1 },
      3,
      2,
      due + 1,
      { action: "complete" },
    ],
    [
      "zero maxRuns retires immediately",
      { maxRuns: 0 },
      0,
      0,
      due - day,
      { action: "complete" },
    ],
    [
      "unbounded maxRuns stays runnable",
      { maxRuns: null },
      100,
      1,
      due,
      { action: "run", scheduledFor: due },
    ],
  ] as const)(
    "decides a tick for a %s plan",
    (_, changes, completed, running, now, result) => {
      expect(
        scheduleTick(
          { ...active, ...changes },
          {
            completed,
            now,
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
    expect(nextRunAfterClaim(active, 2, due, now)).toBeNull();
    // Claiming exactly on the next scheduled slot must advance strictly past `now`.
    expect(
      nextRunAfterClaim({ ...active, maxRuns: null }, 0, due, due + day),
    ).toBe(due + 2 * day);
    // Impossible calendar cron (Feb 30) yields null.
    expect(
      nextRunAfterClaim(
        { ...active, maxRuns: null, cron: "0 9 30 2 *" },
        0,
        due,
        due + 1,
      ),
    ).toBeNull();
  });

  it("preserves IANA timezone and DST transitions when claiming the next slot", () => {
    // America/New_York spring forward: 2026-03-08 02:30 local does not exist.
    const beforeSpring = Date.parse("2026-03-07T07:30:00Z"); // 02:30 EST
    const springPlan = {
      status: "active" as const,
      cron: "30 2 * * *",
      timezone: "America/New_York",
      maxRuns: null,
      nextRunAt: beforeSpring,
    };
    expect(
      nextRunAfterClaim(springPlan, 0, beforeSpring, beforeSpring + 1000),
    ).toBe(Date.parse("2026-03-09T06:30:00Z")); // 02:30 EDT on Mar 9

    // America/New_York fall back: 2026-11-01 01:30 occurs once (EDT), not repeated in EST.
    const fallFirst = Date.parse("2026-11-01T05:30:00Z"); // 01:30 EDT
    const fallPlan = {
      status: "active" as const,
      cron: "30 1 * * *",
      timezone: "America/New_York",
      maxRuns: null,
      nextRunAt: fallFirst,
    };
    expect(nextRunAfterClaim(fallPlan, 0, fallFirst, fallFirst + 1000)).toBe(
      Date.parse("2026-11-02T06:30:00Z"), // 01:30 EST on Nov 2 (25h later, not 1h later)
    );
  });

  it("advances only stale slots on restart and retires exhausted or impossible plans", () => {
    const future = { ...active, nextRunAt: due + day };
    expect(scheduleOnStartup(future, 1, due)).toBeUndefined();
    expect(scheduleOnStartup(future, 2, due)).toEqual({
      status: "completed",
      nextRunAt: null,
    });
    expect(scheduleOnStartup(future, 5, due)).toEqual({
      status: "completed",
      nextRunAt: null,
    });
    for (const nextRunAt of [due - 10 * day, due - day, due, null]) {
      expect(scheduleOnStartup({ ...active, nextRunAt }, 1, due)).toEqual({
        status: "active",
        nextRunAt: due + day,
      });
    }
    // Paused and completed plans never mutate on restart, even if stale or at limit.
    for (const status of ["paused", "completed"] as const) {
      expect(
        scheduleOnStartup({ ...active, status, nextRunAt: null }, 2, due),
      ).toBeUndefined();
      expect(
        scheduleOnStartup({ ...active, status, nextRunAt: due - day }, 0, due),
      ).toBeUndefined();
    }
    // Stale active plan with an impossible cron retires cleanly.
    expect(
      scheduleOnStartup(
        { ...active, maxRuns: null, cron: "0 9 30 2 *", nextRunAt: due - day },
        0,
        due,
      ),
    ).toEqual({ status: "completed", nextRunAt: null });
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
    ["over limit", { maxRuns: 1 }, "completed", null],
    ["raised limit", { maxRuns: 3 }, "active", finish.claimFloor],
    [
      "unbounded preserves claimFloor",
      { maxRuns: null },
      "active",
      finish.claimFloor,
    ],
    ["paused", { status: "paused", nextRunAt: null }, "paused", null],
    [
      "already completed",
      { status: "completed", nextRunAt: null },
      "completed",
      null,
    ],
    ["new cron", { maxRuns: null, cron: "1 9 * * *" }, "active", due + 60_000],
    [
      "new timezone",
      { maxRuns: null, timezone: "Asia/Tokyo" },
      "active",
      due + 15 * hour,
    ],
    [
      "new cron respects latest.nextRunAt floor when later",
      { maxRuns: null, cron: "1 9 * * *", nextRunAt: due + 5 * day },
      "active",
      due + 5 * day,
    ],
    [
      "new cron with null latest.nextRunAt uses computed slot",
      { maxRuns: null, cron: "1 9 * * *", nextRunAt: null },
      "active",
      due + 60_000,
    ],
    [
      "impossible cron retires on completion",
      { maxRuns: null, cron: "0 9 30 2 *" },
      "completed",
      null,
    ],
  ] as const)("%s", (_, changes, status, nextRunAt) => {
    expect(scheduleAfterRun({ ...active, ...changes }, finish)).toEqual({
      status,
      nextRunAt,
    });
  });

  it("fast-forwards past missed slots when a run finishes after its claimFloor", () => {
    expect(
      scheduleAfterRun(
        { ...active, maxRuns: null },
        {
          claimed: active,
          trigger: "schedule",
          completed: 1,
          finishedAt: due + 4 * day + 1000,
          claimFloor: due + day,
        },
      ),
    ).toEqual({
      status: "active",
      nextRunAt: due + 5 * day,
    });
  });

  it("handles null claimFloor on same-cadence completion", () => {
    expect(
      scheduleAfterRun(
        { ...active, maxRuns: null },
        {
          claimed: active,
          trigger: "schedule",
          completed: 1,
          finishedAt: due + 1000,
          claimFloor: null,
        },
      ),
    ).toEqual({
      status: "active",
      nextRunAt: due + day,
    });
  });

  it("does not advance a manual run even at the limit or after cadence edits", () => {
    expect(scheduleAfterRun(active, { ...finish, trigger: "manual" })).toEqual({
      status: "active",
      nextRunAt: due,
    });
    expect(
      scheduleAfterRun(
        { ...active, cron: "1 9 * * *", nextRunAt: due + day },
        { ...finish, trigger: "manual" },
      ),
    ).toEqual({
      status: "active",
      nextRunAt: due + day,
    });
  });
});

describe("pure schedule progression boundaries (cron-free)", () => {
  it("classifies startup actions without invoking cron calculation", () => {
    expect(
      decideScheduleStartup(
        { status: "paused", maxRuns: 1, nextRunAt: null },
        1,
        due,
      ),
    ).toBe("unchanged");
    expect(
      decideScheduleStartup(
        { status: "active", maxRuns: 2, nextRunAt: due + day },
        1,
        due,
      ),
    ).toBe("unchanged");
    expect(
      decideScheduleStartup(
        { status: "active", maxRuns: 2, nextRunAt: due + day },
        2,
        due,
      ),
    ).toBe("complete");
    expect(
      decideScheduleStartup(
        { status: "active", maxRuns: 2, nextRunAt: due },
        1,
        due,
      ),
    ).toBe("advance");
    expect(
      decideScheduleStartup(
        { status: "active", maxRuns: null, nextRunAt: null },
        0,
        due,
      ),
    ).toBe("advance");
  });

  it("decides claim next slot and after-run floor purely from scalar inputs", () => {
    expect(decideClaimNextRun(2, 1, due + day, due + day, due)).toBeNull();
    expect(decideClaimNextRun(3, 1, due + day, due + 2 * day, due)).toBe(
      due + day,
    );
    expect(decideClaimNextRun(3, 1, due, due + day, due)).toBe(due + day);
    expect(decideClaimNextRun(null, 0, null, due + day, due)).toBe(due + day);

    expect(
      decideScheduleAfterRun(
        { status: "active", maxRuns: 2, nextRunAt: due },
        {
          trigger: "manual",
          sameCadence: true,
          completed: 2,
          claimFloor: due + day,
        },
      ),
    ).toEqual({ action: "keep" });
    expect(
      decideScheduleAfterRun(
        { status: "active", maxRuns: 2, nextRunAt: due },
        {
          trigger: "schedule",
          sameCadence: true,
          completed: 2,
          claimFloor: due + day,
        },
      ),
    ).toEqual({ action: "complete" });
    expect(
      decideScheduleAfterRun(
        { status: "active", maxRuns: 5, nextRunAt: due + 3 * day },
        {
          trigger: "schedule",
          sameCadence: true,
          completed: 2,
          claimFloor: due + day,
        },
      ),
    ).toEqual({ action: "advance", floor: due + day });
    expect(
      decideScheduleAfterRun(
        { status: "active", maxRuns: 5, nextRunAt: due + 3 * day },
        {
          trigger: "schedule",
          sameCadence: false,
          completed: 2,
          claimFloor: due + day,
        },
      ),
    ).toEqual({ action: "advance", floor: due + 3 * day });

    expect(resolveScheduleSlot(null, due + day)).toEqual({
      status: "completed",
      nextRunAt: null,
    });
    expect(resolveScheduleSlot(due + day, due + 2 * day)).toEqual({
      status: "active",
      nextRunAt: due + 2 * day,
    });
    expect(resolveScheduleSlot(due + 3 * day, due + 2 * day)).toEqual({
      status: "active",
      nextRunAt: due + 3 * day,
    });
    expect(resolveScheduleSlot(due + day, null)).toEqual({
      status: "active",
      nextRunAt: due + day,
    });
  });
});
