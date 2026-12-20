import { expect, test } from "nsh/test";
import { taskExecutorRuntime } from "../src/navigation/project-work";

const agents = new Map([
  ["ada", { runtime: "codex" }],
  ["mira", { runtime: "claude" }],
  ["bind-claude", { runtime: "claude" }],
]);
const agent = (id: string) => agents.get(id);

test("named agents and runtime bindings both give the executor's runtime", () => {
  expect(
    taskExecutorRuntime(
      {
        assigneeAgentId: "mira",
        createdBy: { kind: "user", agentId: null },
      },
      agent,
    ),
  ).toBe("claude");
  expect(
    taskExecutorRuntime(
      {
        assigneeAgentId: "bind-claude",
        createdBy: { kind: "user", agentId: null },
      },
      agent,
    ),
  ).toBe("claude");
});

test("a runtime: assignee is read as that runtime when no agent record exists", () => {
  expect(
    taskExecutorRuntime(
      {
        assigneeAgentId: "runtime:cursor",
        createdBy: { kind: "user", agentId: null },
      },
      agent,
    ),
  ).toBe("cursor");
});

test("missing, unassigned and unknown executors do not invent a runtime", () => {
  expect(
    taskExecutorRuntime(
      {
        assigneeAgentId: null,
        createdBy: { kind: "user", agentId: null },
      },
      agent,
    ),
  ).toBeUndefined();
  expect(
    taskExecutorRuntime(
      {
        assigneeAgentId: "gone",
        createdBy: { kind: "user", agentId: null },
      },
      agent,
    ),
  ).toBeUndefined();
  expect(
    taskExecutorRuntime(
      {
        assigneeAgentId: "runtime:",
        createdBy: { kind: "user", agentId: null },
      },
      agent,
    ),
  ).toBeUndefined();
});

test("the maker is the executor only when no assignee was named", () => {
  expect(
    taskExecutorRuntime(
      {
        assigneeAgentId: null,
        createdBy: { kind: "agent", agentId: "ada" },
      },
      agent,
    ),
  ).toBe("codex");
});
