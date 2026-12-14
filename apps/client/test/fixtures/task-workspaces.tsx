import type { BoardTaskDetail, ProjectView } from "@eta/client-contracts";
import { mount, UrlScheme, View } from "nsh";
import { createTaskDetailState } from "../../src/pages/tasks/task-detail-state";
import { TaskRail } from "../../src/pages/tasks/task-fields";
import { createHost, Host } from "../../src/services/host";

// A task page's rail, over a task that works in two projects (in the first's worktree and the
// second's), a line a project with its name in front and the directory it is under it; with
// "local" in the URL, a task that works in the project's own directory, which says so and where
// that directory is; with "old" in the URL, a host that predates several projects: the one place
// it says, drawn as the page always has.
const now = Date.now();
const ada = { kind: "agent" as const, agentId: "ada" };

const project = (id: string, name: string, display: string): ProjectView => ({
  id,
  machineId: "m1",
  path: `/home/dev/${name.toLowerCase()}`,
  display,
  name,
  kind: "project",
  ownerAgentId: null,
  archived: false,
  git: true,
  description: "",
  tasks: { total: 0, done: 0 },
  lastActivityAt: now,
  createdAt: now,
  updatedAt: now,
});

const projects = [
  project("p-notes", "Notes", "~/notes"),
  project("p-site", "Site", "~/site"),
];

const worktree = (path: string, branch: string) => ({
  mode: "worktree" as const,
  base: { kind: "head" as const },
  path,
  branch,
});

/** A project that is no repository: its tasks work in its own directory, no worktree to make. */
const local = {
  mode: "local" as const,
  base: { kind: "head" as const },
  path: null,
  branch: null,
};

const task = (variant: string) => {
  const one = worktree("/home/dev/worktrees/notes-4", "yuki/task-4");
  const shared = {
    id: "t4",
    number: 4,
    title: "Build the login API",
    status: "todo",
    createdBy: ada,
    assigneeAgentId: "ada",
    conversationId: "group",
    runStatus: null,
    comments: 0,
    createdAt: now,
    updatedAt: now,
    description: "",
    artifacts: [],
    originConversationId: "group",
    runs: [],
  };
  if (variant.includes("old")) {
    return {
      ...shared,
      projectId: "p-notes",
      workspace: one,
    } as unknown as BoardTaskDetail;
  }
  if (variant.includes("local")) {
    return {
      ...shared,
      projectId: "p-notes",
      workspaceMode: "local",
      workspace: local,
      workspaces: [{ projectId: "p-notes", ...local }],
    } as unknown as BoardTaskDetail;
  }
  return {
    ...shared,
    projectId: "p-notes",
    projectIds: ["p-notes", "p-site"],
    workspace: one,
    workspaces: [
      { projectId: "p-notes", ...one },
      {
        projectId: "p-site",
        ...worktree("/home/dev/worktrees/site-4", "yuki/task-4-site"),
      },
    ],
  } as unknown as BoardTaskDetail;
};

function Page(props: { item: BoardTaskDetail }) {
  const state = createTaskDetailState({ id: "t4", layout: "desktop" });
  return (
    <View style={{ flex: 1, gap: 16 }}>
      <TaskRail item={props.item} state={state} onTask={() => {}} />
    </View>
  );
}

function Fixture() {
  const variant = UrlScheme.url() ?? "";
  const host = createHost();
  const item = task(variant);
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      projects: { version: 1, revisions: {}, sections: { list: projects } },
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "ada", name: "Ada" }] },
      },
      "tasks.t4": {
        version: 1,
        revisions: {},
        sections: { task: item, activity: [] },
      },
    },
  }));
  host.call = async <T,>() => undefined as T;
  return (
    <Host.Provider value={host}>
      <Page item={item} />
    </Host.Provider>
  );
}

mount(() => <Fixture />);
