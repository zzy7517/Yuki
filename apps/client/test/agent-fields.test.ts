import type { AgentFields } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { changedAgentFields } from "../src/pages/settings/agents/form";

test("changedAgentFields computes an exhaustive diff across every AgentFields key", () => {
  const saved: Required<AgentFields> = {
    name: "Ada",
    instructions: "Be concise",
    persona: "",
    runtime: "claude",
    model: "claude:claude-sonnet-4-6",
    thinkingLevel: "medium",
    machineId: "m-local",
    profileId: null,
    plugins: ["alpha", "beta"],
  };
  expect(
    changedAgentFields(
      { ...saved, profileId: null, plugins: ["alpha", "beta"] },
      { ...saved, profileId: undefined },
    ),
  ).toEqual({});

  expect(
    changedAgentFields(
      {
        ...saved,
        name: "Bo",
        thinkingLevel: "high",
        plugins: ["alpha"],
      },
      saved,
    ),
  ).toEqual({
    name: "Bo",
    thinkingLevel: "high",
    plugins: ["alpha"],
  });
});
