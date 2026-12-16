import { expect, test } from "nsh/test";
import {
  directChatArgs,
  pickDefaultAgent,
  planDirectChat,
} from "../src/pages/chat/start-chat";
import { taskGroups } from "../src/pages/tasks/task-place";

const local = {
  machineId: "local" as string | null,
  runtime: "codex" as const,
};
const agents = [
  { id: "zoe", name: "Zoe", ...local },
  { id: "ada", name: "Ada", ...local },
  { id: "lin", name: "Lin", machineId: "far", runtime: "claude" as const },
  { id: "bea", name: "Bea", machineId: null, runtime: "codex" as const },
];

test("the default agent is the one last used to open a chat, else the first by name on this machine", () => {
  const here = { machineId: "local", primaryId: "local" };
  expect(pickDefaultAgent(agents, "zoe", here)?.id).toBe("zoe");
  // A remembered agent that is gone, or that runs on another machine, is skipped.
  expect(pickDefaultAgent(agents, "missing", here)?.id).toBe("ada");
  expect(pickDefaultAgent(agents, "lin", here)?.id).toBe("ada");
  // No memory: Ada, Bea, Zoe — Bea has no machine of her own, so she counts as this computer.
  expect(pickDefaultAgent(agents, undefined, here)?.id).toBe("ada");
  expect(
    pickDefaultAgent(agents, undefined, {
      machineId: "far",
      primaryId: "local",
    })?.id,
  ).toBe("lin");
});

test("a machine with no agent opens the creator, and an unknown list waits", () => {
  expect(
    planDirectChat({
      agents: [],
      agentsKnown: true,
      machinesKnown: true,
      primaryId: "local",
    }).kind,
  ).toBe("need-agent");
  expect(
    planDirectChat({
      agents: [],
      agentsKnown: false,
      machinesKnown: false,
    }).kind,
  ).toBe("wait");
  expect(
    planDirectChat({
      agents,
      rememberedId: "ada",
      agentsKnown: true,
      machinesKnown: true,
      primaryId: "local",
    }),
  ).toEqual({ kind: "create", agentId: "ada" });
});

test("a chat from a project page stays bound to that project; one from the sidebar does not name a project", () => {
  expect(directChatArgs("ada", "proj-1")).toEqual({
    projectId: "proj-1",
    projectIds: ["proj-1"],
    agentIds: ["ada"],
    stewardId: "ada",
  });
  expect(directChatArgs("ada")).toEqual({
    agentIds: ["ada"],
    stewardId: "ada",
  });
  expect(
    planDirectChat({
      agents,
      agentsKnown: true,
      machinesKnown: true,
      primaryId: "local",
      projectMachineId: "far",
      rememberedId: "ada",
    }),
  ).toEqual({ kind: "create", agentId: "lin" });
});

test("a task's place lists only open group chats of two or more", () => {
  const row = (
    id: string,
    members: number,
    extra: { archived?: boolean; kind?: string; projectId?: string } = {},
  ) => ({
    id,
    kind: extra.kind ?? "group",
    archived: extra.archived ?? false,
    projectId: extra.projectId ?? "proj",
    participants: Array.from({ length: members }, () => ({})),
  });
  const listed = taskGroups([
    row("group", 2),
    row("solo", 1),
    row("empty", 0),
    row("archived", 3, { archived: true }),
    row("other", 2, { projectId: "other" }),
  ]);
  expect(listed.map((item) => item.id)).toEqual(["group", "other"]);
  expect(
    taskGroups(
      [row("group", 2), row("other", 2, { projectId: "other" })],
      "proj",
    ).map((item) => item.id),
  ).toEqual(["group"]);
});

test("the host default wins over a local choice only for new free chats", () => {
  const base = {
    agents: agents.map((a) => ({ ...a, isDefault: a.id === "lin" })),
    rememberedId: "zoe",
    primaryId: "local",
    agentsKnown: true,
    machinesKnown: true,
  };
  expect(planDirectChat(base)).toEqual({ kind: "create", agentId: "lin" });
  expect(planDirectChat({ ...base, projectMachineId: "local" })).toEqual({
    kind: "create",
    agentId: "zoe",
  });
});
