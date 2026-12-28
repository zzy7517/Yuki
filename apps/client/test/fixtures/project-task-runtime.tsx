import { Button, Palette, row } from "../../src/ui";
import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  ProjectView,
} from "@yuki/client-contracts";
import type { Page } from "../../src/navigation/routes";
import { colorScheme, mount, signal, View } from "nsh";
import { palette } from "../../src/components";
import { createTaskLinks } from "../../src/app/task-links";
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
  homeProjectId: `home-${id}`,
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
  agent("unknown", "Codex", { runtime: "acp.unknown" }),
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
  task("task-gemini", 143, "Gemini row", {
    assigneeAgentId: "gem",
  }),
  task("task-nologo", 141, "No logo row", {
    assigneeAgentId: "unknown",
  }),
  task(
    "task-long",
    142,
    "A very long task title that must ellipsize in a narrow sidebar without covering the status mark",
    { assigneeAgentId: "ada" },
  ),
];

const mirror = {
  ...project,
  id: "mirror",
  path: "/workspace/mirror",
  display: "~/workspace/mirror",
};
const reply = (
  status: ConversationSummary["participants"][number]["status"],
): ConversationSummary => ({
  ...conversation,
  id: "chat-mirror",
  projectId: mirror.id,
  name: "Review",
  participants: [
    { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
    { agentId: "rex", sessionId: "session", lastSeq: 1, status },
  ],
});

function Fixture() {
  const host = createHost();
  const list = <T,>(items: T[]) => ({
    sections: { list: items },
    revisions: {},
    version: 0,
  });
  const people = signal(agents);
  const work = signal(initialTasks);
  const chats = signal([conversation]);
  const opened = signal("");
  const page = signal<Page>("chat");
  const selected = signal("main-site");
  const collapsed = signal(false);
  const taskId = signal("");

  const sync = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "projects.add",
        "conversations.ensureGlobalLeader",
        "conversations.openProjectChat",
        "agents.resolveRuntime",
      ],
      targets: {
        ...state.targets,
        agents: list(people()),
        projects: {
          sections: {
            list: [
              project,
              mirror,
              { ...project, id: "quiet", name: "Idle project" },
            ],
            singleLeader: true,
          },
          revisions: {},
          version: 0,
        },
        conversations: list(chats()),
        inbox: list([]),
        tasks: list(work()),
      },
    }));
  };
  sync();
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>() => undefined as T;

  const reassign = (assigneeAgentId: string) => {
    work.update((tasks) =>
      tasks.map((item) =>
        item.id === "task-codex" ? { ...item, assigneeAgentId } : item,
      ),
    );
    sync();
  };
  const start = () => {
    people.set(agents.map((person) => ({ ...person, avatarSeed: null })));
    work.set([
      ...initialTasks,
      task("second", 151, "Deploy", {
        projectId: mirror.id,
        conversationId: null,
        status: "in_progress",
        runStatus: "starting",
      }),
      task("third", 152, "Publish", {
        projectId: mirror.id,
        status: "in_progress",
        runStatus: "running",
        assigneeAgentId: "mira",
      }),
      task("binding", 153, "Build", {
        status: "in_progress",
        runStatus: "running",
        assigneeAgentId: "bind-claude",
      }),
    ]);
    chats.set([conversation, reply("working")]);
    sync();
  };
  const stop = () => {
    work.set([
      ...initialTasks.map(
        (item): BoardTaskView =>
          item.id === "task-codex"
            ? { ...item, runStatus: "interrupted" }
            : item,
      ),
      task("queued", 151, "Queued", {
        status: "in_progress",
        runStatus: "queued",
      }),
      task("review", 152, "Finished", {
        status: "in_review",
        runStatus: "completed",
      }),
      task("unknown", 153, "Unknown", {
        status: "in_progress",
        runStatus: "running",
        assigneeAgentId: "unknown",
      }),
    ]);
    chats.set([
      conversation,
      reply("queued"),
      { ...reply("working"), id: "free", type: "free" },
    ]);
    sync();
  };
  const many = () => {
    const crowd = Array.from({ length: 24 }, (_, i) =>
      agent(`worker-${i}`, `Worker ${i}`),
    );
    people.set(crowd);
    work.set(
      crowd.map((person, i) =>
        task(`job-${i}`, 200 + i, "Job", {
          status: "in_progress",
          runStatus: "running",
          assigneeAgentId: person.id,
        }),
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
            onCreate={() => {
              opened.set("created");
            }}
            onArchived={() => {}}
            onPalette={() => {}}
            collapsed={collapsed()}
            onToggle={() => {
              collapsed.set(!collapsed());
            }}
            taskId={taskId()}
            taskLinks={createTaskLinks(host, (id) => {
              opened.set(id);
              taskId.set(id);
              page.set("tasks");
            })}
          />
          <View style={{ flex: 1, alignItems: "flex-start" }}>
            <Button
              label="Reassign Codex task"
              onPress={() => {
                reassign("mira");
              }}
            />
            <Button
              label="Assign to Rex"
              onPress={() => {
                reassign("rex");
              }}
            />
            <Button label="Drop agents" onPress={dropAgents} />
            <Button label="Start work" onPress={start} />
            <Button label="Stop work" onPress={stop} />
            <Button label="Many workers" onPress={many} />
            <View testID="opened-task">
              <Button label={opened() || "none"} onPress={() => {}} />
            </View>
          </View>
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}

mount(() => <Fixture />);
