import type { ProjectView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  conversationProjectNames,
  conversationProjects,
  groupInProject,
  projectsOf,
  taskInProject,
} from "../src/services/bindings";

const now = 1_700_000_000_000;

function project(
  id: string,
  name: string,
  extra: Partial<ProjectView> = {},
): ProjectView {
  return {
    id,
    machineId: "m-local",
    path: `/work/${name}`,
    display: `~/work/${name}`,
    name,
    kind: "project",
    ownerAgentId: null,
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

const projects: ProjectView[] = [
  project("p-a", "Setsuna"),
  project("p-b", "Oar"),
  project("p-home", "Ada", { kind: "agent_home", ownerAgentId: "ada" }),
];

test("conversationProjectNames shows one project's name, not its path", () => {
  expect(
    conversationProjectNames(
      { projectId: "p-a", projectIds: ["p-a"] },
      projects,
    ),
  ).toBe("Setsuna");
  expect(conversationProjectNames({ projectId: "p-a" }, projects)).toBe(
    "Setsuna",
  );
});

test("conversationProjectNames joins all project names in order for multi-project chats", () => {
  expect(
    conversationProjectNames(
      { projectId: "p-a", projectIds: ["p-a", "p-b"] },
      projects,
    ),
  ).toBe("Setsuna · Oar");
  expect(
    conversationProjectNames(
      { projectId: "p-b", projectIds: ["p-b", "p-a"] },
      projects,
    ),
  ).toBe("Oar · Setsuna");
});

test("conversationProjectNames returns null for general chats (agent_home)", () => {
  expect(
    conversationProjectNames(
      { projectId: "p-home", projectIds: ["p-home"] },
      projects,
    ),
  ).toBe(null);
});

test("conversationProjects skips unknown project ids", () => {
  expect(
    conversationProjects(
      { projectId: "p-missing", projectIds: ["p-missing", "p-b"] },
      projects,
    ).map((one) => one.id),
  ).toEqual(["p-b"]);
  expect(conversationProjectNames({ projectId: "p-missing" }, projects)).toBe(
    "",
  );
});

test("projectsOf resolves project lists identically for conversations and tasks", () => {
  expect(projectsOf({ projectId: "p-a", projectIds: ["p-a", "p-b"] })).toEqual([
    "p-a",
    "p-b",
  ]);
  expect(projectsOf({ projectId: "p-a", projectIds: [] })).toEqual(["p-a"]);
  expect(projectsOf({ projectId: "p-a" })).toEqual(["p-a"]);
  expect(projectsOf({ projectId: null, projectIds: [] })).toEqual([]);
  expect(projectsOf({})).toEqual([]);
  expect(groupInProject({ projectId: "p-a", projectIds: ["p-b"] }, "p-b")).toBe(
    true,
  );
  expect(taskInProject({ projectId: null, projectIds: ["p-a"] }, "p-a")).toBe(
    true,
  );
  expect(taskInProject({ projectId: null }, "p-a")).toBe(false);
});
