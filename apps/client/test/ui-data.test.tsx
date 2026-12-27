import { expectPresent } from "../../../test/expect-present";
import { expect, open, test } from "nsh/test";
import { meterPercent } from "../src/ui/meter";

const fixture = "./fixtures/ui-data.tsx";
test("descriptions align values on desktop and give each value the phone's full width", async () => {
  const desktop = await open(fixture, { width: 800, height: 640 });
  expect(expectPresent(desktop.layout("text:North")).x).toBe(
    expectPresent(desktop.layout("text:work/north")).x,
  );
  expect(expectPresent(desktop.layout("text:North")).x).toBeGreaterThan(
    expectPresent(desktop.layout("text:Project")).x,
  );
  const phone = await open(fixture, { width: 390, height: 640 });
  expect(expectPresent(phone.layout("text:North")).x).toBe(
    expectPresent(phone.layout("text:Project")).x,
  );
  expect(expectPresent(phone.layout("text:North")).y).toBeGreaterThan(
    expectPresent(phone.layout("text:Project")).y,
  );
});

test("a folded log shows the tail and copies the entire source including its original line endings", async () => {
  const app = await open(fixture, { width: 390, height: 640, locale: "en-US" });
  expect(app.texts().join("\n")).not.toContain("first");
  expect(app.texts().join("\n")).toContain("second");
  expect(app.texts().join("\n")).toContain("last");
  await app.press("label:Copy log");
  expect(app.clipboard()).toBe("first\r\nsecond\r\nlast\r\n");
  await app.press("label:Show all 3 lines");
  expect(app.texts().join("\n")).toContain("first");
  await app.press("label:Show latest 2 lines");
  expect(app.texts().join("\n")).not.toContain("first");
});

test("meters distinguish zero from a small share and stay inside the track", () => {
  expect(meterPercent(0, 30)).toBe(0);
  expect(meterPercent(1, 2000)).toBe(2);
  expect(meterPercent(1, 3)).toBe(33);
  expect(meterPercent(12, 8)).toBe(100);
  expect(meterPercent(12, 0)).toBe(0);
  expect(meterPercent(NaN, 5)).toBe(0);
});
