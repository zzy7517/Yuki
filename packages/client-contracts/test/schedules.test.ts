import { expectPresent } from "../../../test/expect-present";
import { describe, expect, it } from "vitest";
import {
  advanceCronRunPast,
  computeNextCronRunAt,
  minCronIntervalMinutes,
  parseCronExpression,
  previewNextCronRuns,
  validateCronExpression,
  validateScheduleTimezone,
} from "../src/schedules";

describe("schedule cron engine", () => {
  it("parses standard 5-field expressions, ranges, steps, lists, and Sunday 7", () => {
    const parsed = parseCronExpression("0,30 9-17/2 1-5 1,6 7");
    expect([...parsed.minute.values]).toEqual([0, 30]);
    expect([...parsed.hour.values]).toEqual([9, 11, 13, 15, 17]);
    expect([...parsed.dayOfMonth.values]).toEqual([1, 2, 3, 4, 5]);
    expect([...parsed.month.values]).toEqual([1, 6]);
    expect([...parsed.dayOfWeek.values]).toEqual([0]);
  });

  it("rejects malformed cron expressions and invalid timezones", () => {
    expect(validateCronExpression("0 9 * *")).not.toBeNull();
    expect(validateCronExpression("60 9 * * *")).not.toBeNull();
    expect(validateCronExpression("*/0 * * * *")).not.toBeNull();
    expect(validateCronExpression("5/2 * * * *")).not.toBeNull();
    expect(validateCronExpression("0 9 * * *")).toBeNull();

    expect(validateScheduleTimezone("")).not.toBeNull();
    expect(validateScheduleTimezone("Not/A_Zone")).not.toBeNull();
    expect(validateScheduleTimezone("Asia/Shanghai")).toBeNull();
  });

  it("evaluates daily wall-clock time accurately in Asia/Shanghai and across DST in America/New_York", () => {
    const shanghai = computeNextCronRunAt(
      "0 9 * * *",
      "Asia/Shanghai",
      Date.parse("2026-06-01T00:59:30.000Z"),
    );
    expect(new Date(expectPresent(shanghai)).toISOString()).toBe(
      "2026-06-01T01:00:00.000Z",
    );

    const nyWinter = computeNextCronRunAt(
      "0 9 * * 1-5",
      "America/New_York",
      Date.parse("2026-01-05T13:59:30.000Z"),
    );
    expect(new Date(expectPresent(nyWinter)).toISOString()).toBe(
      "2026-01-05T14:00:00.000Z",
    );

    const nySummer = computeNextCronRunAt(
      "0 9 * * 1-5",
      "America/New_York",
      Date.parse("2026-07-06T12:59:30.000Z"),
    );
    expect(new Date(expectPresent(nySummer)).toISOString()).toBe(
      "2026-07-06T13:00:00.000Z",
    );
  });

  it("skips spring-forward DST gaps and fires fall-back repeated local times only once", () => {
    // 2026-03-08 02:30 does not exist in America/New_York (spring forward 02:00 -> 03:00)
    const afterSpring = computeNextCronRunAt(
      "30 2 * * *",
      "America/New_York",
      Date.parse("2026-03-08T06:59:00.000Z"),
    );
    expect(new Date(expectPresent(afterSpring)).toISOString()).toBe(
      "2026-03-09T06:30:00.000Z",
    );

    // 2026-11-01 01:30 occurs twice in America/New_York (05:30Z EDT and 06:30Z EST).
    // The schedule must fire once at the first occurrence, then advance to Nov 2.
    const firstFall = computeNextCronRunAt(
      "30 1 * * *",
      "America/New_York",
      Date.parse("2026-11-01T05:29:00.000Z"),
    );
    expect(new Date(expectPresent(firstFall)).toISOString()).toBe(
      "2026-11-01T05:30:00.000Z",
    );

    const nextFall = computeNextCronRunAt(
      "30 1 * * *",
      "America/New_York",
      expectPresent(firstFall),
    );
    expect(new Date(expectPresent(nextFall)).toISOString()).toBe(
      "2026-11-02T06:30:00.000Z",
    );

    // If afterMs lands inside the repeated 01:00 EST hour (after the 06:00Z fall-back),
    // computeNextCronRunAt must still skip the repeated 01:30 EST occurrence at 06:30Z.
    const fromInsideRepeated = computeNextCronRunAt(
      "30 1 * * *",
      "America/New_York",
      Date.parse("2026-11-01T06:05:00.000Z"),
    );
    expect(new Date(expectPresent(fromInsideRepeated)).toISOString()).toBe(
      "2026-11-02T06:30:00.000Z",
    );

    // Near UTC midnight fall-back (Asia/Jerusalem falls back +3 -> +2 at 2026-10-24T23:00Z,
    // repeating local 01:00..01:59 during 23:00Z..24:00Z).
    const jerusalemRepeated = computeNextCronRunAt(
      "30 1 * * *",
      "Asia/Jerusalem",
      Date.parse("2026-10-24T23:05:00.000Z"),
    );
    expect(new Date(expectPresent(jerusalemRepeated)).toISOString()).toBe(
      "2026-10-25T23:30:00.000Z",
    );

    // 2-hour fall-back (Antarctica/Troll falls back +2 -> 0 at 2026-10-25T01:00Z,
    // repeating local 01:00..02:59 during 01:00Z..03:00Z).
    const trollRepeated = computeNextCronRunAt(
      "30 2 * * *",
      "Antarctica/Troll",
      Date.parse("2026-10-25T02:05:00.000Z"),
    );
    expect(new Date(expectPresent(trollRepeated)).toISOString()).toBe(
      "2026-10-26T02:30:00.000Z",
    );
  });

  it("finds leap days and returns null for impossible calendar dates", () => {
    const leap = computeNextCronRunAt(
      "0 0 29 2 *",
      "UTC",
      Date.parse("2026-10-17T00:00:00.000Z"),
    );
    expect(new Date(expectPresent(leap)).toISOString()).toBe(
      "2028-02-29T00:00:00.000Z",
    );

    const impossible = computeNextCronRunAt(
      "0 0 30 2 *",
      "UTC",
      Date.parse("2026-01-01T00:00:00.000Z"),
    );
    expect(impossible).toBeNull();
  });

  it("fast-forwards missed slots strictly past now without replay", () => {
    const skipped = advanceCronRunPast(
      "0 9 * * *",
      "UTC",
      Date.parse("2026-01-01T09:00:00.000Z"),
      Date.parse("2026-01-05T10:00:00.000Z"),
    );
    expect(new Date(expectPresent(skipped)).toISOString()).toBe(
      "2026-01-06T09:00:00.000Z",
    );
  });

  it("previews multiple upcoming run times accurately including impossible dates", () => {
    const upcoming = previewNextCronRuns(
      "*/15 9 * * *",
      "UTC",
      Date.parse("2026-06-01T08:59:00.000Z"),
      5,
    );
    expect(upcoming.map((ts) => new Date(ts).toISOString())).toEqual([
      "2026-06-01T09:00:00.000Z",
      "2026-06-01T09:15:00.000Z",
      "2026-06-01T09:30:00.000Z",
      "2026-06-01T09:45:00.000Z",
      "2026-06-02T09:00:00.000Z",
    ]);
    expect(
      previewNextCronRuns(
        "0 0 30 2 *",
        "UTC",
        Date.parse("2026-01-01T00:00:00.000Z"),
        5,
      ),
    ).toEqual([]);
  });

  it("computes exact minimum interval in minutes across same-day, midnight wrap, and multi-day crons", () => {
    expect(minCronIntervalMinutes("* * * * *")).toBe(1);
    expect(minCronIntervalMinutes("*/4 * * * *")).toBe(4);
    expect(minCronIntervalMinutes("0,3,10 * * * *")).toBe(3);
    expect(minCronIntervalMinutes("*/5 * * * *")).toBe(5);
    expect(minCronIntervalMinutes("0 * * * *")).toBe(60);
    expect(minCronIntervalMinutes("0 9 * * *")).toBe(1440);
    expect(minCronIntervalMinutes("0 9 * * 1")).toBe(7 * 1440);
    // Midnight wrap on consecutive days: 23:59 -> 00:00 is 1 minute apart.
    expect(minCronIntervalMinutes("0,59 0,23 * * *")).toBe(1);
    // Monthly 1st-of-month never has consecutive days, so wrap does not shrink gap below 59 min.
    expect(minCronIntervalMinutes("0,59 0,23 1 * *")).toBe(59);
    // Leap day Feb 29 matches every 4 years minimum (1461 days).
    expect(minCronIntervalMinutes("0 0 29 2 *")).toBe(1461 * 1440);
    // Impossible date Feb 30 returns null.
    expect(minCronIntervalMinutes("0 0 30 2 *")).toBeNull();
  });
});
