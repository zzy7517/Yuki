import { Button, Palette, row } from "../../src/ui";
import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  ProjectView,
} from "@yuki/client-contracts";
import { encodeFrame, PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import type { Page } from "../../src/navigation/routes";
import { colorScheme, mount, signal, UrlScheme, View } from "nsh";
import { palette } from "../../src/components";
import { sidebarMode } from "../../src/navigation/group-sort-preference";
import { createTaskLinks } from "../../src/app/task-links";
import { DesktopSidebar } from "../../src/navigation/sidebar";
import { taskTabs } from "../../src/pages/chat/center-tabs-state";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();

const agent = (
  id: string,
  name: string,
  extra: Partial<AgentView> = {},
): AgentView => ({
  id,
  name,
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
  home: `/home/${id}`,
  homeProjectId: `home-${id}`,
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

const agents: AgentView[] = [
  agent("ada", "Ada", { runtime: "codex" }),
  agent("mira", "Mira", { runtime: "claude" }),
];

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

const task = (
  id: string,
  number: number,
  title: string,
  extra: Partial<BoardTaskView> = {},
): BoardTaskView =>
  ({
    id,
    number,
    title,
    status: "todo",
    createdBy: { kind: "user", agentId: null },
    assigneeAgentId: "ada",
    conversationId: "main-site",
    projectId: "site",
    runStatus: null,
    comments: 0,
    createdAt: now - 3000,
    updatedAt: now - 3000,
    ...extra,
  }) as BoardTaskView;

const initialTasks: BoardTaskView[] = [
  task("task-later-top", 409, "Investigate Windows tray icon", {
    status: "later",
    assigneeAgentId: "mira",
    updatedAt: now - 100,
  }),
  task("task-review", 407, "Review parked task status", {
    status: "in_review",
    assigneeAgentId: "ada",
    updatedAt: now - 200,
  }),
  task("task-later-running", 408, "Background later run", {
    status: "later",
    runStatus: "running",
    assigneeAgentId: "mira",
    updatedAt: now - 300,
  }),
  task(
    "task-later-long",
    402,
    "A very long parked task title that must ellipsize cleanly beside the right-aligned Later label",
    {
      status: "later",
      assigneeAgentId: "mira",
      updatedAt: now - 400,
    },
  ),
  task("task-todo", 406, "Add retry policy for schedules", {
    status: "todo",
    assigneeAgentId: "ada",
    updatedAt: now - 500,
  }),
];

const noop = () => {};
const op = (target: string, action: string) => ({
  name: `${target}.${action}`,
  target,
  action,
});

function Fixture() {
  // Use the real transport so a missing sidebar subscription drops the update.
  let receive: (frame: string) => void = noop;
  const host = createHost({
    openSocket: (_address, events) => {
      receive = events.message;
      events.open();
      return { send: noop, close: noop };
    },
  });
  const list = <T,>(items: T[]) => ({
    sections: { list: items },
    revisions: {},
  });
  const opened = signal("");
  const page = signal<Page>("chat");
  const selected = signal("main-site");
  const taskId = signal("");
  let version = 0;
  const setUnread = (unread: Record<string, number>) => {
    version += 1;
    receive(
      encodeFrame({
        type: "state",
        target: "taskChats",
        version,
        snapshot: {
          sections: { unread },
          revisions: { unread: String(version) },
        },
      }),
    );
  };

  host.start({ origin: "http://example.invalid" });
  receive(
    encodeFrame({
      type: "hello",
      protocolVersion: PROTOCOL_VERSION,
      mounted: [],
      ops: [
        op("projects", "add"),
        op("conversations", "ensureGlobalLeader"),
        op("conversations", "openProjectChat"),
        op("agents", "resolveRuntime"),
        op("tasks", "list"),
      ],
      state: {
        agents: list(agents),
        projects: {
          sections: {
            list: [project],
            singleLeader: true,
          },
          revisions: {},
        },
        conversations: list([conversation]),
        inbox: list([]),
        tasks: list(initialTasks),
        ...(UrlScheme.url()?.endsWith("/legacy") === true
          ? {}
          : {
              taskChats: {
                sections: { unread: { "task-later-running": 1 } },
                revisions: {},
              },
            }),
      },
    }),
  );

  return (
    <Palette.Provider value={() => palette(colorScheme())}>
      <Host.Provider value={host}>
        <View style={{ ...row, flex: 1, alignItems: "stretch" }}>
          <DesktopSidebar
            page={page()}
            onNavigate={page.set}
            selected={page() === "chat" ? selected() : ""}
            onConversation={(id) => {
              selected.set(id);
              page.set("chat");
              opened.set(id);
            }}
            onCreate={() => {}}
            onArchived={() => {}}
            onPalette={() => {}}
            collapsed={false}
            onToggle={() => {}}
            taskId={taskId()}
            taskLinks={createTaskLinks(host, (id) => {
              opened.set(id);
              taskId.set(id);
              page.set("tasks");
            })}
          />
          <View style={{ flex: 1, alignItems: "flex-start" }}>
            <Button
              label="Receive replies"
              onPress={() => {
                setUnread({ "task-review": 2, "task-later-long": 101 });
              }}
            />
            <Button
              label="Read replies"
              onPress={() => {
                setUnread({});
              }}
            />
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
            <Button
              label="Open later file tab"
              onPress={() => {
                taskTabs(host, "task-later-top").openFile({
                  target: { taskId: "task-later-top" },
                  path: "README.md",
                });
                taskId.set("task-later-top");
                page.set("tasks");
              }}
            />
          </View>
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}

mount(() => <Fixture />);
