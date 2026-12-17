import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  ProjectView,
} from "@eta/client-contracts";
import type { Page } from "../../src/navigation/routes";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { row } from "../../src/components";
import { DesktopSidebar } from "../../src/navigation/sidebar";
import { tasksSectionFolded } from "../../src/navigation/tasks-section";
import { createHost, Host } from "../../src/services/host";

// The desktop sidebar on its own: with a Leader the Chat row is gone, and Tasks
// lists the two most recently touched unarchived tasks. `late` starts empty and
// the tasks arrive afterwards, without the task page ever having opened.

const now = Date.now();
const mode = UrlScheme.url()?.split("/").pop() ?? "leader";
const withLeader = mode !== "legacy";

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
  homeProjectId: "project",
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
};

const project: ProjectView = {
  id: "project",
  machineId: "primary",
  path: "/workspace/eta",
  display: "eta",
  name: "eta",
  kind: "project",
  ownerAgentId: null,
  archived: false,
  createdAt: 0,
  updatedAt: 0,
};

const leaderChat: ConversationSummary = {
  id: "leader-chat",
  projectId: "project",
  kind: "group",
  name: "Ada",
  archived: false,
  stewardId: "ada",
  participants: [
    { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  preview: "Ready.",
  lastMessageAt: now,
  createdAt: 0,
  updatedAt: now,
};

function task(
  id: string,
  number: number,
  title: string,
  updatedAt: number,
  extra: Partial<BoardTaskView> = {},
): BoardTaskView {
  return {
    id,
    number,
    title,
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "leader-chat",
    runStatus: null,
    comments: 0,
    createdAt: updatedAt,
    updatedAt,
    ...extra,
  };
}

const many = [
  task("older", 1, "Older", now - 30_000),
  task("middle", 2, "Middle", now - 20_000),
  task("newest", 3, "Newest", now - 10_000),
  task("filed", 9, "Filed", now, { archivedAt: now, status: "done" }),
];
const tied = [
  task("low", 10, "Low", now),
  task("mid", 20, "Mid", now),
  task("high", 30, "High", now),
];

function initialTasks(): BoardTaskView[] {
  if (mode === "none" || mode === "late") return [];
  if (mode === "one") return [task("only", 7, "Only one", now)];
  if (mode === "tie") return tied;
  return many;
}

function Fixture() {
  // Each window starts expanded. Folding is what a person does after that.
  tasksSectionFolded.set(false);
  const host = createHost();
  const tasks = signal(initialTasks());
  const publish = (list: BoardTaskView[]) => {
    tasks.set(list);
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        tasks: { sections: { list }, revisions: {}, version: 1 },
      },
    }));
  };
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: withLeader ? ["conversations.ensureGlobalLeader"] : [],
    targets: {
      ...state.targets,
      agents: {
        sections: { list: [agent] },
        revisions: {},
        version: 1,
      },
      projects: {
        sections: { list: [project] },
        revisions: {},
        version: 1,
      },
      conversations: {
        sections: {
          list: [leaderChat],
          globalLeader: { conversationId: "leader-chat", agentId: "ada" },
        },
        revisions: {},
        version: 1,
      },
      tasks: {
        sections: { list: tasks() },
        revisions: {},
        version: 1,
      },
    },
  }));
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>() => undefined as T;

  const page = signal<Page>("chat");
  const opened = signal("");
  const collapsed = signal(false);

  return (
    <Host.Provider value={host}>
      <View style={{ ...row, flex: 1, alignItems: "stretch" }}>
        <DesktopSidebar
          page={page()}
          onNavigate={page.set}
          selected={page() === "chat" ? "leader-chat" : ""}
          onConversation={(id) => {
            page.set("chat");
            opened.set(id);
          }}
          onGlobalLeader={() => {
            page.set("chat");
            opened.set("leader-chat");
          }}
          onOpenTask={(id) => {
            page.set("tasks");
            opened.set(id);
          }}
          onCreate={() => {}}
          onArchived={() => {}}
          onPalette={() => {}}
          collapsed={collapsed()}
          onToggle={() => collapsed.set(!collapsed())}
          taskId={page() === "tasks" ? opened() : ""}
          onOpenInboxTask={() => {}}
        />
        <View style={{ flex: 1, padding: 16 }}>
          <Text>{`nav:${page()}`}</Text>
          <Text>{`opened:${opened()}`}</Text>
          <View
            role="button"
            accessibilityLabel="Touch older"
            onPress={() =>
              publish(
                tasks().map((item) =>
                  item.id === "older"
                    ? { ...item, updatedAt: now + 60_000 }
                    : item,
                ),
              )
            }
          >
            <Text>Touch older</Text>
          </View>
          <View
            role="button"
            accessibilityLabel="Deliver tasks"
            onPress={() => publish(many)}
          >
            <Text>Deliver tasks</Text>
          </View>
        </View>
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
