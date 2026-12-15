import type {
  BoardTaskDetail,
  WorkspaceDiffView,
  WorkspaceStatusView,
} from "@eta/client-contracts";
import { WireError } from "@eta/client-contracts/wire";
import type { Layout } from "../../src/components";
import { mount, signal, Storage, Text, View, windowSize } from "nsh";
import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";

/*
 * One running task on its page, with a worktree a run has made, for the workspace panel beside
 * its chat. The host answers `taskWorkspace.*` as the scenario says (storage `scenario`):
 *
 * "changes" (the default)  three files changed, one of them with a very long line;
 * "clean"                  nothing changed;
 * "failed"                 the workspace cannot be read;
 * "refused"                the workspace reads, but the host will not make the commit;
 * "unmade"                 the task has not started: there is no worktree yet;
 * "plain"                  the task works in `local`, in a folder that is no repository.
 *
 * Every call is written to the "Sent:" line.
 */
const start = Date.UTC(2026, 10, 21, 9, 0);

/** A line far longer than the panel is wide. */
export const longLine = `  const policy = "${"allow ".repeat(70)}";`;

const status: WorkspaceStatusView = {
  isGit: true,
  branch: "yuki/task-2",
  path: "/w/task-2",
  changes: [
    {
      path: "README.md",
      from: null,
      change: "modified",
      staged: false,
      plus: 1,
      minus: 1,
    },
    {
      path: "src/login.ts",
      from: null,
      change: "modified",
      staged: false,
      plus: 2,
      minus: 1,
    },
    {
      path: "src/policy.ts",
      from: null,
      change: "modified",
      staged: true,
      plus: 1,
      minus: 0,
    },
    {
      path: "src/new.ts",
      from: null,
      change: "untracked",
      staged: false,
      plus: 3,
      minus: 0,
    },
  ],
  plus: 7,
  minus: 2,
  truncated: false,
};

const loginDiff: WorkspaceDiffView = {
  path: "src/login.ts",
  from: null,
  change: "modified",
  binary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      heading: "the handler",
      lines: [
        { kind: "context", text: "export async function handler(req) {" },
        { kind: "del", text: "  return login(req.body.user);" },
        { kind: "add", text: "  const user = await check(req.body.user);" },
        { kind: "add", text: "  return login(user);" },
        { kind: "context", text: "}" },
      ],
    },
  ],
  plus: 2,
  minus: 1,
};

const policyDiff: WorkspaceDiffView = {
  path: "src/policy.ts",
  from: null,
  change: "modified",
  binary: false,
  truncated: false,
  hunks: [
    {
      oldStart: 3,
      oldLines: 1,
      newStart: 3,
      newLines: 2,
      heading: "",
      lines: [
        { kind: "context", text: 'export const name = "policy";' },
        { kind: "add", text: longLine },
      ],
    },
  ],
  plus: 1,
  minus: 0,
};

/** The folder of the "plain" scenario, as the host says of it: no repository, so no branch. */
const plainStatus: WorkspaceStatusView = {
  isGit: false,
  branch: null,
  path: "/w/notes",
  changes: [],
  plus: 0,
  minus: 0,
  truncated: false,
};

function taskOf(scenario: string): BoardTaskDetail {
  const path =
    scenario === "unmade"
      ? null
      : scenario === "plain"
        ? "/w/notes"
        : "/w/task-2";
  const place = {
    mode: scenario === "plain" ? ("local" as const) : ("worktree" as const),
    base: null,
    path,
    branch: path === null || scenario === "plain" ? null : "yuki/task-2",
  };
  return {
    executionConversationId: "execution",
    id: "t2",
    number: 2,
    title: "Build the login API",
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "group",
    runStatus: null,
    comments: 0,
    createdAt: start,
    updatedAt: start,
    description: "Add POST /api/login.",
    artifacts: [],
    projectId: "p1",
    workspace: place,
    workspaces: [{ projectId: "p1", ...place }],
    originConversationId: "group",
    runs: [],
  } as unknown as BoardTaskDetail;
}

function layoutOf(width: number): Layout {
  return width >= 1200 ? "desktop" : width >= 700 ? "tablet" : "phone";
}

function Fixture(props: { scenario: string }) {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const scenario = props.scenario || "changes";
  const task = taskOf(scenario);
  const sent = signal<string[]>([]);
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "ada", name: "Ada" }] },
      },
      tasks: {
        version: 1,
        revisions: {},
        sections: { list: [task] },
      },
      "tasks.t2": {
        version: 1,
        revisions: {},
        sections: { task, activity: [] },
      },
      "conversations.execution": {
        version: 1,
        revisions: {},
        sections: {
          members: [
            { agentId: "ada", status: "idle", sessionId: null, lastSeq: 0 },
          ],
          info: {
            id: "execution",
            kind: "group",
            stewardId: "ada",
            projectId: "p1",
            projectIds: ["p1"],
          },
          timeline: { messages: [], hasMore: false, held: [] },
        },
      },
    },
  }));
  host.call = (async (target: string, action: string, args: unknown) => {
    const call = args as { path?: string; from?: string; message?: string };
    sent.set([
      ...sent(),
      `${target}.${action} ${call.path ?? call.message ?? ""}`.trim(),
    ]);
    if (target !== "taskWorkspace") return undefined;
    if (action === "status") {
      if (scenario === "failed") throw new Error("the host is busy");
      if (scenario === "plain") return plainStatus;
      return scenario === "clean"
        ? { ...status, changes: [], plus: 0, minus: 0 }
        : status;
    }
    if (action === "diff") {
      // Nothing has a change to read where there is no repository.
      if (scenario === "plain")
        throw new WireError("server", "not_a_repository", {
          code: "not_a_repository",
        });
      return call.path === "src/policy.ts" ? policyDiff : loginDiff;
    }
    if (action === "file")
      return {
        path: call.path,
        kind: "text",
        lines: ["// the file, as it is on disk", "export const read = true;"],
        truncated: false,
      };
    if (action === "tree")
      return {
        // One file of the tree that nothing changed in: `src/util.ts`.
        files:
          scenario === "plain"
            ? ["README.md", "notes/todo.md"]
            : [
                "README.md",
                "src/login.ts",
                "src/policy.ts",
                "src/new.ts",
                "src/util.ts",
              ],
        truncated: false,
      };
    if (action === "commit") {
      // The host refuses a commit by a code the client translates.
      if (scenario === "refused")
        throw new WireError("server", "nothing_to_commit", {
          code: "nothing_to_commit",
        });
      if (scenario === "plain")
        throw new WireError("server", "not_a_repository", {
          code: "not_a_repository",
        });
      return { commit: "abc1234" };
    }
    return undefined;
  }) as typeof host.call;
  const noop = () => {};
  const layout = () => layoutOf(windowSize().width);
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", gap: 8, padding: 4 }}>
          <Text style={{ flex: 1 }}>{`Sent: ${sent().join(", ")}`}</Text>
        </View>
        <TaskDetail id="t2" layout={layout()} onClose={noop} onTask={noop} />
      </View>
    </Host.Provider>
  );
}

void Storage.getItem("scenario").then((scenario) =>
  mount(() => <Fixture scenario={scenario ?? "changes"} />),
);
