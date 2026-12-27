import { motion } from "../src/ui";
import { expectPresent } from "../../../test/expect-present";
import {
  type Wheel,
  retarget,
  turn,
  wheelsAt,
  wrap,
} from "../src/ui/rolling-number";
import { expect, open, test } from "nsh/test";

// A rolling number: where each wheel turns to (pure), and the number as drawn, on a manual clock
// (the wheels turn on the engine, docs/DESIGN.md §12).

const fixture = "./fixtures/rolling-number.tsx";

test("a digit's offset from the wheel is the short way round the ring", () => {
  expect(wrap(1 - 9)).toBe(2);
  expect(wrap(9 - 1)).toBe(-2);
  expect(wrap(5)).toBe(-5);
  expect(wrap(0)).toBe(0);
});

test("a wheel turns the way the value went, never back the other way", () => {
  expect(turn(9, 0, true)).toBe(1);
  expect(turn(8, 1, true)).toBe(3);
  expect(turn(8, 1, false)).toBe(-7);
  expect(turn(0, 9, false)).toBe(-1);
  expect(turn(4, 4, true)).toBe(0);
});

/** What each wheel is told, the highest place first: `place→target after delay`. */
const told = (wheels: Wheel[]) =>
  wheels
    .map((wheel) => `${wheel.place}→${wheel.target}+${wheel.delay}`)
    .join(" ");

test("38 → 41: the ones turn to 11 at once, the tens to 4 one stagger later", () => {
  const wheels = retarget(wheelsAt(38), 38, 41);
  expect(told(wheels)).toBe(`1→4+${motion.counter.stagger} 0→11+0`);
});

test("38 → 39: the tens stay still, only the ones turn", () => {
  const [tens, ones] = retarget(wheelsAt(38), 38, 39);
  expect(expectPresent(tens).target).toBe(3);
  expect(expectPresent(tens).delay).toBe(0);
  expect(expectPresent(ones).target).toBe(9);
});

test("9 → 10: the ones turn up through 0 and the tens come in from nothing", () => {
  const [tens, ones] = retarget(wheelsAt(9), 9, 10);
  expect(expectPresent(ones).target).toBe(10);
  expect(expectPresent(tens).target).toBe(1);
  expect(expectPresent(tens).present).toBe(1);
  expect(expectPresent(tens).entering).toBe(true);
  expect(expectPresent(ones).entering).toBe(false);
});

test("98 → 3: the wheels turn down and the tens' place is lost", () => {
  const [tens, ones] = retarget(wheelsAt(98), 98, 3);
  expect(expectPresent(ones).target).toBe(3);
  expect(expectPresent(tens).target).toBe(0);
  expect(expectPresent(tens).present).toBe(0);
});

test("a new value mid-turn changes only where the wheels are going", () => {
  let wheels = retarget(wheelsAt(38), 38, 41);
  wheels = retarget(wheels, 41, 45);
  const [tens, ones] = wheels;
  expect(expectPresent(ones).target).toBe(15);
  expect(expectPresent(tens).target).toBe(4);
  expect(expectPresent(tens).delay).toBe(0);
});

test("a wheel that changes is a new object, so its row follows it", () => {
  const before = wheelsAt(38);
  const after = retarget(before, 38, 39);
  expect(after[1]).not.toBe(before[1]);
  // The tens did not change: the same object does.
  expect(after[0]).toBe(before[0]);
});

test("the number rolls to each value it is set to", async () => {
  const app = await open(fixture, { width: 800, height: 300, clock: {} });
  // One digit drawn per place of the value; mid-turn the headless engine lands a spring at once,
  // so the ring it draws while turning is seen in a browser, not here.
  const digits = () => app.texts().filter((text) => /^\d$/u.test(text));
  const shown = () => digits().join("");
  expect(shown()).toBe("38");
  await app.press("label:Set 41");
  await expectPresent(app.clock).runFor(50);
  expect(shown()).toBe("41");
  await app.press("label:Set 10");
  await expectPresent(app.clock).runFor(4000);
  expect(shown()).toBe("10");
  await app.press("label:Set 3");
  await expectPresent(app.clock).runFor(4000);
  expect(shown()).toBe("3");
  await app.press("label:Set 120");
  await expectPresent(app.clock).runFor(4000);
  expect(shown()).toBe("120");
});

test("with less motion asked for, the number lands on each new value", async () => {
  const app = await open(fixture, {
    width: 800,
    height: 300,
    clock: {},
    reducedMotion: true,
  });
  const shown = () =>
    app
      .texts()
      .filter((text) => /^\d$/u.test(text))
      .join("");
  await app.press("label:Set 120");
  expect(shown()).toBe("120");
  await app.press("label:Set 9");
  expect(shown()).toBe("9");
  await app.press("label:Set 41");
  expect(shown()).toBe("41");
});
