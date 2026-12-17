import { expect, test } from "nsh/test";
import {
  agentAllowedOnMachine,
  agentsOnMachine,
} from "../src/services/agent-machine";

test("project mentions and task pickers agree for agents without a machine", () => {
  const agent = { runtime: "codex" } as const;
  for (const machine of ["local", "remote"]) {
    const mentioned = agentsOnMachine([agent], machine, "local");
    expect(agentAllowedOnMachine(agent, machine, "local")).toBe(
      mentioned.length === 1,
    );
  }
});

test("a pinned machine applies even without runtime metadata, except in unrestricted chats", () => {
  const agent = { machineId: "remote" };
  expect(agentAllowedOnMachine(agent, "local", "local")).toBe(false);
  expect(agentAllowedOnMachine(agent, "remote", "local")).toBe(true);
  expect(agentAllowedOnMachine(agent, undefined, "local")).toBe(true);
  expect(agentAllowedOnMachine({ machineId: null }, "local", "local")).toBe(
    true,
  );
});
