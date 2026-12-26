import { expect, test } from "nsh/test";
import { chatColumnCap } from "../src/pages/tasks/reading-column";

test("the chat column cap follows the appearance setting", () => {
  expect(chatColumnCap("extra-narrow", false)).toBe(600);
  expect(chatColumnCap("compact", false)).toBe(640);
  expect(chatColumnCap("comfortable", false)).toBe(768 + 32);
  expect(chatColumnCap("comfortable", true, true)).toBe(768 + 16 + 64);
  expect(chatColumnCap("standard", false)).toBe(1120);
  expect(chatColumnCap("wide", false)).toBeUndefined();
});

test("the icon rail draws the standard chat one step in", () => {
  expect(chatColumnCap("standard", true)).toBe(960);
  expect(chatColumnCap("compact", true)).toBe(640);
});
