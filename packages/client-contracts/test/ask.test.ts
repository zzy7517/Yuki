import { expect, it } from "vitest";
import { parseChatAnswer } from "../src/ask";

it("preserves literal runtime question IDs and still validates every answer", () => {
  const answer = {
    kind: "answered",
    answers: {
      ["__proto__"]: { text: "one" },
      constructor: { selected: ["two"] },
    },
  };
  expect(parseChatAnswer(answer)).toEqual(answer);
  expect(
    parseChatAnswer({
      kind: "answered",
      answers: { ["__proto__"]: { text: 1 } },
    }),
  ).toBeUndefined();
});
