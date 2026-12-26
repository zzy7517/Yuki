import { expect, test } from "nsh/test";
import { chatColumnCap, chatWidths } from "../src/pages/tasks/reading-column";

test("the four widths account for gutters without taking the index out of the reading area", () => {
  expect(chatWidths).toEqual(["compact", "comfortable", "standard", "wide"]);
  for (const [width, text] of [
    ["compact", 600],
    ["comfortable", 720],
    ["standard", 960],
  ] as const) {
    expect(chatColumnCap(width, false)).toBe(text + 32);
    expect(chatColumnCap(width, true)).toBe(
      text + (width === "standard" ? 80 : 96),
    );
  }
  expect(chatColumnCap("wide", false)).toBeUndefined();
  expect(chatColumnCap("wide", true)).toBeUndefined();
});
