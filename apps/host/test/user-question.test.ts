import { expect, it } from "vitest";
import { userQuestionOf } from "../src/sessions/oar-helpers";

const type = "item/tool/requestUserInput";
const choice = {
  id: "q",
  question: "Run?",
  options: [{ label: "Yes" }],
  isOther: false,
};

it("rejects the entire prompt if a question or choice cannot be read", () => {
  expect(userQuestionOf(type, { questions: [choice, null] })).toBeNull();
  for (const options of [[null], [{ label: "Yes" }, { label: " " }], "bad"]) {
    const questions = [{ ...choice, options }];
    expect(userQuestionOf(type, { questions })).toBeNull();
    expect(userQuestionOf("userInput/request", { questions })).toBeNull();
    expect(
      userQuestionOf("can_use_tool", {
        request: { tool_name: "AskUserQuestion", input: { questions } },
      }),
    ).toBeNull();
  }
});

it("distinguishes free text from a fixed choice in Codex", () => {
  expect(
    userQuestionOf(type, {
      questions: [choice, { id: "why", question: "Why?", options: null }],
    }),
  ).toMatchObject({
    questions: [
      { allowOther: false, options: choice.options },
      { allowOther: true },
    ],
  });
});
