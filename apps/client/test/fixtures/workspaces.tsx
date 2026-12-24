import type {
  WorkspaceCleanupSettings,
  WorkspaceView,
  WorkspacesRemoveInput,
  WorkspacesRemoveResult,
} from "@yuki/client-contracts";
import type { Wire } from "@yuki/client-contracts/wire";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { WorkspaceSettings } from "../../src/pages/settings/workspaces";
import { createHost, Host } from "../../src/services/host";

// Settings > Workspaces against a host that decides as the real one does (`tasks/cleanup.ts`): a
// removal is refused without the user's word for work not committed, for ignored files the
// project has no copy of while that protection is on, and for a directory git cannot read. The
// last call is shown under "Sent:"; whether any call was made is asked of `Calls:`.
const ROOT = "/data/worktrees/p1";
const clean = { staged: 0, unstaged: 0, untracked: 0 };
const nothing = { count: 0, samplePaths: [] as string[], complete: true };

/** A task's worktree, by the task's number unless the case says the path or the branch. */
const task = (over: Partial<WorkspaceView>): WorkspaceView => {
  const number = over.number ?? 1;
  const branch = `yuki/task-${number}`;
  return {
    key: `task:${over.taskId}:${over.projectId ?? "p1"}`,
    kind: "task",
    taskId: "t",
    number,
    title: "Untitled",
    status: "done",
    archived: false,
    projectId: "p1",
    projectName: "Repo",
    machineId: "local",
    machineName: "This computer",
    path: `${ROOT}/task-${number}`,
    branch,
    updatedAt: 1_800_000_000_000,
    facts: {
      state: "present",
      branch,
      changes: clean,
      ahead: 0,
      atRisk: nothing,
      sizeBytes: 12_000,
    },
    checkedAt: 1_800_000_000_000,
    verdict: { action: "remove", rule: "finished" },
    ...over,
  };
};

const cleanRow = task({ taskId: "t1", number: 12, title: "Fix the leak" });
const dirtyRow = task({
  taskId: "t2",
  number: 13,
  title: "Rough edges",
  facts: {
    state: "present",
    branch: "yuki/task-13",
    changes: { staged: 1, unstaged: 0, untracked: 2 },
    ahead: 3,
    atRisk: nothing,
    sizeBytes: 48_000,
    layerfsOverlayBytes: 1024,
  },
  checkedAt: 1_800_000_000_000,
  verdict: { action: "keep", cause: "uncommitted", rule: "finished" },
});
const secretRow = task({
  taskId: "t3",
  number: 14,
  title: "Local config",
  facts: {
    state: "present",
    branch: "yuki/task-14",
    changes: clean,
    ahead: 0,
    atRisk: { count: 1, samplePaths: [".env"], complete: true },
    sizeBytes: 4_000,
    layerfsOverlayBytes: null,
  },
  checkedAt: 1_800_000_000_000,
  verdict: { action: "keep", cause: "ignored-files", rule: "finished" },
});
const deadRow: WorkspaceView = {
  key: `leftover:local:${ROOT}/task-9`,
  kind: "leftover",
  taskId: null,
  number: null,
  title: null,
  status: null,
  archived: false,
  projectId: "p1",
  projectName: "Repo",
  machineId: "local",
  machineName: "This computer",
  path: `${ROOT}/task-9`,
  branch: null,
  updatedAt: null,
  facts: {
    state: "unreadable",
    branch: null,
    changes: null,
    ahead: null,
    atRisk: null,
    sizeBytes: 1_024,
  },
  checkedAt: 1_800_000_000_000,
  // The rules keep one git cannot read before they ask who claims it (`verdictOf`).
  verdict: { action: "keep", cause: "unreadable" },
};

const defaults: WorkspaceCleanupSettings = {
  finished: true,
  merged: 1,
  idle: null,
  keepIgnoredFiles: true,
  deleteMergedBranch: false,
};

function Fixture() {
  const host = createHost();
  const filter = signal(
    UrlScheme.url()?.endsWith("/remote") ? "remote" : undefined,
  );
  const sent = signal<string[]>([]);
  const watching = signal<string[]>([]);
  const settings = signal<WorkspaceCleanupSettings>({ ...defaults });
  const list = signal<WorkspaceView[]>([
    cleanRow,
    dirtyRow,
    secretRow,
    deadRow,
    ...(UrlScheme.url()?.endsWith("/remote")
      ? [
          task({
            taskId: "t4",
            number: 15,
            title: "Remote fix",
            machineId: "remote",
            machineName: "devbox",
          }),
        ]
      : []),
  ]);
  // A stand-in for the live wire: follow() asks it to watch `workspaces`, or the page keeps the
  // hello snapshot and never sees a scan or a new worktree.
  host.subscriptionWire.set({
    subscribe: (target: string) => {
      watching.set([...watching(), target]);
      return () => watching.set(watching().filter((one) => one !== target));
    },
  } as Wire);
  const publish = () =>
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "workspaces.setSettings",
        "workspaces.scan",
        "workspaces.remove",
        "workspaces.runNow",
      ],
      targets: {
        ...state.targets,
        workspaces: {
          version: 1,
          revisions: {},
          sections: {
            list: [...list()],
            settings: { ...settings() },
            report: {
              running: false,
              nextRunAt: null,
              runs: UrlScheme.url()?.endsWith("/history")
                ? [
                    {
                      id: "second",
                      startedAt: 1800000000000,
                      finishedAt: 1800000004000,
                      trigger: "hourly",
                      counts: { removed: 0, kept: 0, failed: 1 },
                      rows: [
                        {
                          key: "task:2",
                          outcome: "failed",
                          error: "Directory busy",
                        },
                      ],
                    },
                    {
                      id: "first",
                      startedAt: 1799900000000,
                      finishedAt: 1799900003000,
                      trigger: "hourly",
                      counts: { removed: 1, kept: 0, failed: 0 },
                      rows: [{ key: "task:1", outcome: "removed" }],
                    },
                  ]
                : [],
              scan: { going: false, done: 0, total: 0, at: null },
            },
          },
        },
      },
    }));
  publish();
  host.call = (async (target: string, action: string, args: unknown) => {
    sent.set([...sent(), `${target}.${action} ${JSON.stringify(args)}`]);
    if (action === "setSettings") {
      settings.set({ ...settings(), ...(args as object) });
      publish();
      return { settings: settings() };
    }
    if (action === "remove") {
      const asked = args as WorkspacesRemoveInput;
      const rows = asked.keys.map((key) => {
        const view = list().find((one) => one.key === key);
        if (view === undefined)
          return { key, outcome: "kept", cause: "missing" };
        if (view === dirtyRow && asked.discardChanges !== true)
          return { key, outcome: "kept", cause: "uncommitted" };
        if (
          view === secretRow &&
          settings().keepIgnoredFiles &&
          asked.discardIgnoredFiles !== true
        )
          return { key, outcome: "kept", cause: "ignored-files" };
        if (view === deadRow && asked.discardChanges !== true)
          return { key, outcome: "kept", cause: "unreadable" };
        list.set(list().filter((one) => one.key !== key));
        publish();
        return { key, outcome: "removed", branch: "none" };
      }) as WorkspacesRemoveResult["rows"];
      return { rows };
    }
    return {};
  }) as typeof host.call;
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{`Calls: ${sent().length}`}</Text>
        <Text>{`Sent: ${sent().at(-1) ?? "none"}`}</Text>
        <Text>{`Watching: ${watching().join(",") || "none"}`}</Text>
        <WorkspaceSettings
          machineId={filter()}
          onViewAll={() => filter.set(undefined)}
        />
      </View>
    </Host.Provider>
  );
}

mount(Fixture);
