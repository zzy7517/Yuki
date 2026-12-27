import { expectPresent } from "../../../test/expect-present";
import { expect, test } from "nsh/test";
import {
  indexTurns,
  tickWidth,
  turnExcerpt,
} from "../src/pages/chat/turn-index";

const prompts = ["first", "second", "third", "fourth"].map((id) => ({
  id,
  text: id,
  author: "user" as const,
  kind: "message" as const,
}));
const reply = {
  id: "a",
  author: "agent",
  text: "## A reply",
  kind: "message",
} as const;

test("a leading reply may be indexed but only prompts count towards the threshold", () => {
  expect(indexTurns([reply, ...prompts.slice(1)]).visible).toBe(false);
  const result = indexTurns([reply, ...prompts]);
  expect(result.visible).toBe(true);
  expect(result.turns.map((turn) => turn.number)).toEqual([0, 1, 2, 3, 4]);
  expect(result.turns[0]?.reply).toBe(reply.text);
});

test("the first visible answer or notice stays in its turn when older rows arrive", () => {
  const rows = [
    ...prompts,
    reply,
    { ...reply, id: "b", text: "also here" },
    {
      ...reply,
      id: "notice",
      author: "system" as const,
      kind: "system" as const,
    },
  ];
  for (const prefix of [[], [{ ...expectPresent(prompts[0]), id: "older" }]]) {
    const { turns, byRow } = indexTurns([...prefix, ...rows]);
    for (const id of ["fourth", "a", "b", "notice"]) {
      expect(turns[expectPresent(byRow.get(id))]?.id).toBe("fourth");
    }
    expect(turns.at(-1)?.reply).toBe(reply.text);
    expect(turns.at(-1)?.length).toBe("fourth## A replyalso here".length);
  }
});

test("ticks vary by prose length and emphasize the current and inspected turns", () => {
  const weights = [1, 700, 1500, 3000];
  expect(weights.map((n) => tickWidth(n, false, -1))).toEqual([10, 12, 16, 20]);
  expect(tickWidth(1, true, -1)).toBeGreaterThan(tickWidth(3000, false, -1));
  expect(tickWidth(1, false, 0)).toBeGreaterThan(tickWidth(3000, true, 1));
  expect(turnExcerpt("## **标题**\n\n[链接](path)")).toBe("标题 链接");
  expect(turnExcerpt("a".repeat(4000)).length).toBeLessThanOrEqual(320);
});
