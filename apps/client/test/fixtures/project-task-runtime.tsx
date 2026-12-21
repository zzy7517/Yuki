import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  ProjectView,
} from "@yuki/client-contracts";
import type { Page } from "../../src/navigation/routes";
import { colorScheme, mount, signal, View } from "nsh";
import { Button, palette, Palette, row } from "../../src/components";
import { DesktopSidebar } from "../../src/navigation/sidebar";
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
  homeProjectId: "home-" + id,
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});

const agents: AgentView[] = [
  agent("ada", "Ada", { avatarSeed: "char:🦊" }),
  agent("mira", "Mira", { runtime: "claude" }),
  agent("rex", "Rex", { runtime: "cursor" }),
  agent("bind-claude", "claude", {
    runtime: "claude",
    runtimeOnly: true,
  }),
  agent("gem", "Codex twin", { runtime: "acp.gemini" }),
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
  // An unnamed direct chat is called after its agent, as the host's fallback names it.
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
  task("task-codex", 150, "Codex row", {
    status: "in_progress",
    runStatus: "running",
    assigneeAgentId: "ada",
  }),
  task("task-claude", 149, "Claude row", {
    status: "in_progress",
    runStatus: "failed",
    assigneeAgentId: "mira",
  }),
  task("task-cursor", 148, "Cursor row", {
    status: "blocked",
    assigneeAgentId: "rex",
  }),
  task("task-direct", 147, "Direct runtime row", {
    status: "in_review",
    assigneeAgentId: "bind-claude",
  }),
  task("task-prefix", 146, "Runtime prefix row", {
    assigneeAgentId: "runtime:cursor",
  }),
  task("task-none", 145, "Unassigned row", {
    assigneeAgentId: null,
  }),
  task("task-missing", 144, "Missing agent row", {
    assigneeAgentId: "gone",
  }),
  task("task-nologo", 143, "No logo row", {
    assigneeAgentId: "gem",
  }),
  task(
    "task-long",
    142,
    "A very long task title that must ellipsize in a narrow sidebar without covering the status mark",
    { assigneeAgentId: "ada" },
  ),
];

function Fixture() {
  const host = createHost();
  const list = <T,>(items: T[]) => ({
    sections: { list: items },
    revisions: {},
    version: 0,
  });
  const people = signal(agents);
  const work = signal(initialTasks);
  const opened = signal("");
  const page = signal<Page>("chat");
  const selected = signal("main-site");
  const collapsed = signal(false);
  const taskId = signal("");

  const sync = () =>
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "projects.add",
        "conversations.openProjectChat",
        "agents.resolveRuntime",
      ],
      targets: {
        ...state.targets,
        agents: list(people()),
        projects: {
          sections: { list: [project], singleLeader: true },
          revisions: {},
          version: 0,
        },
        conversations: list([conversation]),
        tasks: list(work()),
      },
    }));
  sync();
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>() => undefined as T;

  const reassign = () => {
    work.update((tasks) =>
      tasks.map((item) =>
        item.id === "task-codex" ? { ...item, assigneeAgentId: "mira" } : item,
      ),
    );
    sync();
  };
  const dropAgents = () => {
    people.set([]);
    sync();
  };

  return (
    <Palette.Provider value={() => palette(colorScheme())}>
      <Host.Provider value={host}>
        <View style={{ flex: 1 }}>
          <View style={{ ...row, gap: 8, padding: 8, flexShrink: 0 }}>
            <Button label="Reassign Codex task" onPress={reassign} />
            <Button label="Drop agents" onPress={dropAgents} />
          </View>
          <View testID="opened-task">
            <Button label={opened() || "none"} onPress={() => {}} />
          </View>
          <View style={{ ...row, flex: 1, alignItems: "stretch" }}>
            <DesktopSidebar
              page={page()}
              onNavigate={page.set}
              selected={page() === "chat" ? selected() : ""}
              onConversation={selected.set}
              onCreate={() => {}}
              onArchived={() => {}}
              onPalette={() => {}}
              collapsed={collapsed()}
              onToggle={() => collapsed.set(!collapsed())}
              taskId={taskId()}
              onOpenInboxTask={() => {}}
              onOpenTask={(id) => {
                opened.set(id);
                taskId.set(id);
                page.set("tasks");
              }}
            />
            <View style={{ flex: 1 }} />
          </View>
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}

mount(() => <Fixture />);
