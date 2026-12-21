import { expect, test } from "nsh/test";
import {
  isReplayAnswer,
  isTerminalData,
  REPLAY_ANSWERS_MS,
  sizeParams,
  unseenSlice,
} from "../src/pages/chat/terminal-session";

// The terminal tab's pure decisions: joining a replay to live events without drawing twice,
// telling an emulator's own answers apart from the person's keys. Each is a function of what it is given.

test("unseenSlice draws only what is past what the screen has", () => {
  // A chunk that ends where the screen already is: a replayed event, drawn once already.
  expect(unseenSlice({ text: "abc", end: 3 }, 3)).toBeUndefined();
  expect(unseenSlice({ text: "abc", end: 3 }, 5)).toBeUndefined();
  // A chunk that starts before the screen and ends past it: only the unseen tail is drawn.
  expect(unseenSlice({ text: "abcdef", end: 6 }, 3)).toEqual({
    text: "def",
    nextShown: 6,
  });
  // A chunk entirely past the screen is drawn whole.
  expect(unseenSlice({ text: "xy", end: 8 }, 6)).toEqual({
    text: "xy",
    nextShown: 8,
  });
});

test("isReplayAnswer catches an emulator's own answer only just after a replay", () => {
  const deviceAttributes = "\x1b[?62;22c";
  const cursorReport = "\x1b[24;80R";
  const plain = "ls\n";
  const at = 1_000_000;
  expect(isReplayAnswer(deviceAttributes, at, at + 100)).toBe(true);
  expect(isReplayAnswer(cursorReport, at, at + REPLAY_ANSWERS_MS - 1)).toBe(
    true,
  );
  // Past the guard window the same bytes are the person's keys again.
  expect(isReplayAnswer(deviceAttributes, at, at + REPLAY_ANSWERS_MS + 1)).toBe(
    false,
  );
  // Ordinary typing is never an answer.
  expect(isReplayAnswer(plain, at, at + 100)).toBe(false);
  expect(isReplayAnswer("a\x1b[?62;22c", at, at + 100)).toBe(false);
});

test("sizeParams sends a size only when both dimensions are positive", () => {
  expect(sizeParams(80, 24)).toEqual({ cols: 80, rows: 24 });
  expect(sizeParams(0, 24)).toEqual({});
  expect(sizeParams(80, 0)).toEqual({});
});

test("isTerminalData reads the event payload and refuses the rest", () => {
  expect(isTerminalData({ text: "x", end: 1 })).toBe(true);
  expect(isTerminalData({ text: "x" })).toBe(false);
  expect(isTerminalData({ end: 1 })).toBe(false);
  expect(isTerminalData(null)).toBe(false);
  expect(isTerminalData("x")).toBe(false);
  expect(isTerminalData({ text: 1, end: 1 })).toBe(false);
});
