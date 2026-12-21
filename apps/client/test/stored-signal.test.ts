import { Storage } from "nsh";
import { expect, test } from "nsh/test";
import { createStoredSignal } from "../src/services/stored";
import {
  elapsedMinutesSeconds,
  shortDateTime,
  shortMonthDay,
} from "../src/services/time-format";

test("createStoredSignal prevents slow storage reads from overwriting a newer set()", async () => {
  const key = "yuki.test.stored-signal-race";
  await Storage.setItem(key, "stale-from-disk");

  const pref = createStoredSignal<string>({
    key,
    initial: "default",
    parse: (raw) => raw,
  });

  // Trigger lazy hydration, then immediately overwrite before Storage.getItem resolves.
  expect(pref.get()).toBe("default");
  pref.set("user-choice");
  expect(pref.get()).toBe("user-choice");
  expect(pref.loaded()).toBe(true);

  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(pref.get()).toBe("user-choice");
  expect(await Storage.getItem(key)).toBe("user-choice");
});

test("time-format helpers format compact dates and durations consistently", () => {
  expect(elapsedMinutesSeconds(10_000, 75_000)).toBe("1:05");
  expect(elapsedMinutesSeconds(10_000, 5_000)).toBe("0:00");
  expect(shortDateTime(null)).toBe("");
  expect(shortDateTime("not-a-date")).toBe("");
  expect(shortMonthDay(new Date(2026, 2, 7).getTime())).toBe("03-07");
});
