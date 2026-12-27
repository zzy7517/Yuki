import { Button, Label, Palette, row, Screen } from "../../src/ui";
import {
  type AgentView,
  type BoardTaskDetail,
  type BoardTaskView,
  type ConversationSummary,
  type ProjectView,
  isTaskPinnable,
} from "@yuki/client-contracts";

import type { Page } from "../../src/navigation/routes";
import { colorScheme, computed, mount, signal, UrlScheme, View } from "nsh";
import { palette } from "../../src/components";
import { sidebarMode } from "../../src/navigation/group-sort-preference";
import { createTaskLinks } from "../../src/app/task-links";
import { DesktopSidebar } from "../../src/navigation/sidebar";
import { LeaderTasks } from "../../src/pages/chat/leader-tasks";
import { partitionLeaderTasks } from "../../src/pages/chat/leader-tasks-model";
import { TaskChatLayout } from "../../src/pages/tasks/task-chat-layout";
import { createTaskDetailState } from "../../src/pages/tasks/task-detail-state";
import { TaskWorkspaceList } from "../../src/pages/tasks/workspace-list";
import { TaskWorkspaceOverview } from "../../src/pages/tasks/workspace-overview";
import type { OverviewFilter } from "../../src/pages/tasks/overview-model";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();

const agent: AgentView = {
  id: "ada",
  name: "Ada",
  instructions: "",
  persona: "",
  runtime: "codex",
  model: "fake:model",
  thinkingLevel: null,
  machineId: null,
  plugins: [],
  skippedPlugins: [],
  systemRole: null,
  avatarSeed: null,
  avatarSeeds: [],
  home: "/home/ada",
  homeProjectId: "home-ada",
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
};

const project: ProjectView = {
  id: "site",
  machineId: "primary",
  path: "/workspace/site",
  display: "~/workspace/site",
  name: "Setsuna",
  kind: "project",
  ownerAgentId: null,
  archived: false,
  leaderAgentId: "ada",
  createdAt: 0,
  updatedAt: 0,
};

const conversation: ConversationSummary = {
  id: "main-site",
  projectId: "site",
  kind: "group",
  name: "Ada",
  archived: false,
  stewardId: "ada",
  type: "project",
  isMain: true,
  leaderId: "ada",
  directAgentId: "ada",
  participants: [
    { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  preview: "",
  lastMessageAt: now,
  createdAt: 0,
  updatedAt: now,
};

const makeTask = (
  id: string,
  number: number,
  title: string,
  extra: Partial<BoardTaskView> = {},
): BoardTaskView => ({
  id,
  number,
  title,
  status: "todo",
  createdBy: { kind: "agent", agentId: "ada" },
  assigneeAgentId: "ada",
  conversationId: "main-site",
  originConversationId: "main-site",
  projectId: "site",
  runStatus: null,
  comments: 0,
  createdAt: now - 10_000,
  updatedAt: now - 10_000,
  pinned: false,
  ...extra,
});

const detailOf = (task: BoardTaskView): BoardTaskDetail => ({
  ...task,
  projectId: task.projectId ?? null,
  originConversationId: task.originConversationId ?? null,
  description: "",
  artifacts: [],
  workspace: {
    mode: "local",
    base: null,
    path: "/workspace/site",
    branch: null,
  },
  runs: [],
});

const initialTasks: BoardTaskView[] = [
  makeTask("t-recent", 201, "Recent unpinned task", {
    status: "in_progress",
    runStatus: "running",
    updatedAt: now - 100,
    lastActivityAt: now - 100,
  }),
  makeTask("t-pinned", 202, "Older pinned task", {
    status: "in_progress",
    runStatus: "starting",
    updatedAt: now - 5000,
    lastActivityAt: now - 5000,
    pinned: true,
  }),
  makeTask("t-parent", 203, "Parent with pinned child", {
    status: "in_progress",
    subtasks: { total: 1, done: 0 },
    updatedAt: now - 8000,
    lastActivityAt: now - 8000,
    pinned: false,
  }),
  makeTask("t-child", 204, "Pinned child task", {
    parentId: "t-parent",
    status: "todo",
    updatedAt: now - 7000,
    lastActivityAt: now - 7000,
    pinned: true,
  }),
  makeTask("t-later", 205, "Later task", {
    status: "later",
    updatedAt: now - 200,
    lastActivityAt: now - 200,
    pinned: false,
  }),
  makeTask("t-done", 206, "Done task", {
    status: "done",
    updatedAt: now - 300,
    lastActivityAt: now - 300,
    completedAt: now - 300,
    pinned: false,
  }),
  makeTask("t-archived", 207, "Archived task", {
    status: "todo",
    updatedAt: now - 400,
    lastActivityAt: now - 400,
    archivedAt: now - 100,
    pinned: false,
  }),
];

function TaskHeaderHarness(props: {
  id: string;
  layout: "desktop" | "phone";
  docked?: boolean;
}) {
  const state = createTaskDetailState({
    id: props.id,
    layout: props.layout,
  });
  return (
    <TaskChatLayout
      id={props.id}
      state={state}
      layout={props.layout}
      docked={props.docked}
      onBack={() => {}}
    >
      {(header) => <View style={{ flex: 1 }}>{header()}</View>}
    </TaskChatLayout>
  );
}

function Fixture() {
  const rawUrl = UrlScheme.url() ?? "";
  const queryStart = rawUrl.indexOf("?");
  const params =
    queryStart === -1
      ? new URLSearchParams()
      : new URLSearchParams(rawUrl.slice(queryStart + 1));
  const viewMode = params.get("view") ?? "sidebar";
  const layoutMode = params.get("layout") === "phone" ? "phone" : "desktop";
  const canUpdate = params.get("canUpdate") !== "0";
  const initialTaskId = params.get("taskId") ?? "t-recent";

  const host = createHost();
  const tasks = signal<BoardTaskView[]>(initialTasks);
  const lastRpc = signal("");
  const page = signal<Page>("chat");
  const selected = signal("main-site");
  const activeTaskId = signal(initialTaskId);
  const overviewFilter = signal<OverviewFilter>("all");
  const statistics = signal(false);
  const foldedParents = signal<string[]>([]);
  const groupByParent = signal(true);

  const syncTargets = (next: BoardTaskView[]) => {
    const taskTargets: Record<
      string,
      {
        sections: Record<string, unknown>;
        revisions: Record<string, number>;
        version: number;
      }
    > = {};
    for (const item of next) {
      taskTargets[`tasks.${item.id}`] = {
        sections: { task: detailOf(item), activity: [] },
        revisions: {},
        version: 0,
      };
    }
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "projects.add",
        "conversations.ensureGlobalLeader",
        "conversations.openProjectChat",
        "agents.resolveRuntime",
        "tasks.list",
        ...(canUpdate ? ["tasks.update"] : []),
      ],
      targets: {
        ...state.targets,
        agents: { sections: { list: [agent] }, revisions: {}, version: 0 },
        projects: {
          sections: { list: [project], singleLeader: true },
          revisions: {},
          version: 0,
        },
        conversations: {
          sections: { list: [conversation] },
          revisions: {},
          version: 0,
        },
        inbox: { sections: { items: [], list: [] }, revisions: {}, version: 0 },
        tasks: {
          sections: {
            list: next.filter((t) => t.archivedAt == null),
            archived: next.filter((t) => t.archivedAt != null),
          },
          revisions: {},
          version: 0,
        },
        ...taskTargets,
      },
    }));
  };

  syncTargets(tasks());
  host.address.set({ origin: "http://example.invalid" });
  host.call = (async (target: string, op: string, rawArgs?: unknown) => {
    const args =
      rawArgs && typeof rawArgs === "object"
        ? (rawArgs as Record<string, unknown>)
        : undefined;
    lastRpc.set(`${target}.${op}:${JSON.stringify(args ?? {})}`);
    if (target === "tasks" && op === "update" && args) {
      const id = String(args.taskId ?? "");
      const next = tasks().map((item) => {
        if (item.id !== id) {
          return item;
        }
        const nextStatus =
          (args.status as BoardTaskView["status"] | undefined) ?? item.status;
        const requestedPinned =
          typeof args.pinned === "boolean" ? args.pinned : item.pinned === true;
        return {
          ...item,
          status: nextStatus,
          pinned:
            requestedPinned &&
            isTaskPinnable({ status: nextStatus, archivedAt: item.archivedAt }),
        };
      });
      tasks.set(next);
      syncTargets(next);
    }
    return undefined;
  }) as typeof host.call;

  const projectNames = new Map([[project.id, project.name]]);
  const partitions = computed(() =>
    partitionLeaderTasks({
      tasks: host.tasks(),
      archived: [],
      conversationId: "main-site",
      inboxItems: [],
      pendingInteractions: [],
    }),
  );

  return (
    <Screen.Provider value={() => layoutMode}>
      <Palette.Provider value={() => palette(colorScheme())}>
        <Host.Provider value={host}>
          <View style={{ flex: 1 }}>
            <View testID="rpc-log">
              <Label variant="caption">{lastRpc()}</Label>
            </View>
            <If when={viewMode === "sidebar"}>
              <View style={{ ...row, flex: 1, alignItems: "stretch" }}>
                <DesktopSidebar
                  page={page()}
                  onNavigate={page.set}
                  selected={page() === "chat" ? selected() : ""}
                  onConversation={(id) => {
                    selected.set(id);
                    page.set("chat");
                  }}
                  onCreate={() => {}}
                  onArchived={() => {}}
                  onPalette={() => {}}
                  collapsed={false}
                  onToggle={() => {}}
                  taskId={activeTaskId()}
                  onOpenInboxTask={() => {}}
                  taskLinks={createTaskLinks(host, (id) => {
                    activeTaskId.set(id);
                    page.set("tasks");
                  })}
                />
                <View style={{ flex: 1, alignItems: "flex-start" }}>
                  <Button
                    label="Classic mode"
                    onPress={() => {
                      sidebarMode.set("classic");
                    }}
                  />
                  <Button
                    label="Tasks mode"
                    onPress={() => {
                      sidebarMode.set("tasks");
                    }}
                  />
                </View>
              </View>
            </If>
            <If when={viewMode === "header"}>
              <View style={{ flex: 1 }}>
                <View style={{ ...row }}>
                  <Button
                    label="Select recent"
                    onPress={() => {
                      activeTaskId.set("t-recent");
                    }}
                  />
                  <Button
                    label="Select later"
                    onPress={() => {
                      activeTaskId.set("t-later");
                    }}
                  />
                  <Button
                    label="Select done"
                    onPress={() => {
                      activeTaskId.set("t-done");
                    }}
                  />
                  <Button
                    label="Select archived"
                    onPress={() => {
                      activeTaskId.set("t-archived");
                    }}
                  />
                </View>
                <Each of={[activeTaskId()]} key={(id) => id}>
                  {(id) => <TaskHeaderHarness id={id()} layout={layoutMode} />}
                </Each>
              </View>
            </If>
            <If when={viewMode === "overview"}>
              <TaskWorkspaceOverview
                filter={overviewFilter}
                hidden={false}
                statistics={statistics}
                items={host.tasks()}
                archived={[]}
                names={projectNames}
                layout="desktop"
                filters={() => <View />}
                activeFilters={[]}
                clearFilters={() => {}}
                query=""
                onQuery={() => {}}
                onOpen={() => {}}
              />
            </If>
            <If when={viewMode === "leader"}>
              <LeaderTasks
                layout="desktop"
                partitions={partitions()}
                onTask={() => {}}
              />
            </If>
            <If when={viewMode === "list"}>
              <View style={{ flex: 1 }}>
                <View style={{ ...row }}>
                  <Button
                    label="By parent"
                    onPress={() => {
                      groupByParent.set(true);
                    }}
                  />
                  <Button
                    label="By status"
                    onPress={() => {
                      groupByParent.set(false);
                    }}
                  />
                </View>
                <TaskWorkspaceList
                  layout="desktop"
                  items={host.tasks()}
                  groupByParent={groupByParent()}
                  foldedParents={foldedParents}
                  expanded={[]}
                  onFoldStatus={() => {}}
                  onOpen={() => {}}
                />
              </View>
            </If>
          </View>
        </Host.Provider>
      </Palette.Provider>
    </Screen.Provider>
  );
}

mount(() => <Fixture />);
