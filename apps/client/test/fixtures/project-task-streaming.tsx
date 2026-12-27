import { Button, Palette, row } from "../../src/ui";
import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  InteractionView,
  ProjectView,
  TaskOutputEvent,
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
  runtime: AgentView["runtime"] = "antigravity",
  machineId: string | null = null,
): AgentView => ({
  id,
  name,
  instructions: "",
  persona: "",
  runtime,
  model: "fake:model",
  thinkingLevel: null,
  machineId,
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
});

const agents: AgentView[] = [
  agent("ada", "Ada", "codex"),
  agent("neon", "Neon", "antigravity", "ssh-dj"),
  agent("mira", "Mira", "claude"),
  agent("rex", "Rex", "cursor"),
];

const yukiProject: ProjectView = {
  id: "yuki",
  machineId: "ssh-dj",
  path: "/data/zzy/Yuki",
  display: "/data/zzy/Yuki",
  name: "Yuki",
  kind: "project",
  ownerAgentId: null,
  archived: false,
  leaderAgentId: "ada",
  createdAt: 0,
  updatedAt: 0,
};

const omiProject: ProjectView = {
  ...yukiProject,
  id: "omi",
  machineId: "primary",
  path: "/workspace/omi-backend",
  display: "~/workspace/omi-backend",
  name: "omi-backend",
  leaderAgentId: "mira",
};

const chats: ConversationSummary[] = [
  {
    id: "main-yuki",
    projectId: "yuki",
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
  },
  {
    id: "main-omi",
    projectId: "omi",
    kind: "group",
    name: "Mira",
    archived: false,
    stewardId: "mira",
    type: "project",
    isMain: true,
    leaderId: "mira",
    directAgentId: "mira",
    participants: [
      { agentId: "mira", sessionId: null, lastSeq: 1, status: "idle" },
    ],
    lastSeq: 1,
    readSeq: 1,
    unread: 0,
    preview: "",
    lastMessageAt: now - 1000,
    createdAt: 0,
    updatedAt: now - 1000,
  },
];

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
    status: "in_progress",
    createdBy: { kind: "user", agentId: null },
    assigneeAgentId: "ada",
    conversationId: "main-yuki",
    projectId: "yuki",
    runId: null,
    runStatus: null,
    comments: 0,
    createdAt: now - 3000,
    updatedAt: now - 3000,
    ...extra,
  }) as BoardTaskView;

const initialTasks: BoardTaskView[] = [
  // Executing local task (#219): running (thinking/tools/text).
  task("t219", 219, "Streaming task", {
    status: "in_progress",
    runId: "r219-1",
    runStatus: "running",
    assigneeAgentId: "ada",
    usage: {
      tokens: null,
      model: null,
      models: 0,
      runs: 1,
      runsWithoutData: 1,
      liveSessionId: "sess-219",
    },
  }),
  // Executing remote antigravity task (#228): starting/running on SSH host without text_delta yet.
  task("t228", 228, "Remote neon task", {
    status: "in_progress",
    runId: "r228-1",
    runStatus: "running",
    assigneeAgentId: "neon",
    machineId: "ssh-dj",
  }),
  // Starting task (#227): preparing worktree / opening remote session.
  task("t227", 227, "Starting neon task", {
    status: "in_progress",
    runId: "r227-1",
    runStatus: "starting",
    assigneeAgentId: "neon",
    machineId: "ssh-dj",
  }),
  // In-progress task whose run has already ended (#188): must show static TaskGlyph.
  task("t188", 188, "Stopped in-progress task", {
    status: "in_progress",
    runId: "r188-1",
    runStatus: "completed",
    assigneeAgentId: "ada",
  }),
  task("t187", 187, "Queued task", {
    status: "in_progress",
    runId: "r187-1",
    runStatus: "queued",
    assigneeAgentId: "rex",
  }),
  task("t186", 186, "Failed task", {
    status: "in_progress",
    runId: "r186-1",
    runStatus: "failed",
    assigneeAgentId: "mira",
  }),
  task("t185", 185, "Blocked task", {
    status: "blocked",
    runId: "r185-1",
    runStatus: "completed",
    assigneeAgentId: "rex",
  }),
  task("t184", 184, "Review task", {
    status: "in_review",
    runId: "r184-1",
    runStatus: "completed",
    assigneeAgentId: "ada",
  }),
  task("t183", 183, "Done task", {
    status: "done",
    runId: "r183-1",
    runStatus: "completed",
    assigneeAgentId: "ada",
  }),
  // Unopened task in another project (omi-backend).
  task("t220", 220, "Other project task", {
    projectId: "omi",
    conversationId: "main-omi",
    status: "in_progress",
    runId: "r220-1",
    runStatus: "running",
    assigneeAgentId: "mira",
  }),
];

const pendingQuestion219: InteractionView = {
  id: "ask-219",
  sessionId: "sess-219",
  questionId: "q-219",
  agentId: "ada",
  conversationId: "main-yuki",
  replyId: null,
  prompt: "Confirm target branch?",
  options: ["main", "develop"],
  multi: false,
  status: "pending",
  answer: null,
  revision: 1,
  createdAt: now,
  updatedAt: now,
};

function Fixture() {
  const host = createHost();
  const list = <T,>(items: T[]) => ({
    sections: { list: items },
    revisions: {},
    version: 0,
  });
  const work = signal(initialTasks);
  const inbox = signal<InteractionView[]>([]);
  const status = signal<"open" | "reconnecting">("open");
  const page = signal<Page>("chat");
  const selected = signal("main-yuki");
  const taskId = signal("");

  const sync = () => {
    host.state.update((state) => ({
      ...state,
      status: status(),
      ops: [
        "projects.add",
        "conversations.ensureGlobalLeader",
        "conversations.openProjectChat",
        "agents.resolveRuntime",
      ],
      targets: {
        ...state.targets,
        agents: list(agents),
        projects: {
          sections: {
            list: [yukiProject, omiProject],
            singleLeader: true,
          },
          revisions: {},
          version: 0,
        },
        conversations: list(chats),
        inbox: list(inbox()),
        tasks: list(work()),
      },
    }));
  };
  sync();
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>() => undefined as T;

  const emit = (event: TaskOutputEvent) => {
    host.receiveTaskOutput(event);
  };
  const patchTask = (id: string, patch: Partial<BoardTaskView>) => {
    work.update((items) =>
      items.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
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
            }}
            onCreate={() => {}}
            onArchived={() => {}}
            onPalette={() => {}}
            collapsed={false}
            onToggle={() => {}}
            taskId={taskId()}
            onOpenInboxTask={() => {}}
            taskLinks={createTaskLinks(host, (id) => {
              taskId.set(id);
              page.set("tasks");
            })}
          />
          <View style={{ flex: 1, alignItems: "flex-start" }}>
            <Button
              label="219 active r1"
              onPress={() => {
                emit({ taskId: "t219", runId: "r219-1", state: "active" });
              }}
            />
            <Button
              label="219 idle r1"
              onPress={() => {
                emit({ taskId: "t219", runId: "r219-1", state: "idle" });
              }}
            />
            <Button
              label="228 early question"
              onPress={() => {
                inbox.set([
                  {
                    ...pendingQuestion219,
                    taskId: "t228",
                    sessionId: "sess-228",
                  },
                ]);
                sync();
              }}
            />
            <Button
              label="219 ask question"
              onPress={() => {
                inbox.set([pendingQuestion219]);
                sync();
              }}
            />
            <Button
              label="219 answer question"
              onPress={() => {
                inbox.set([]);
                sync();
              }}
            />
            <Button
              label="219 complete run"
              onPress={() => {
                patchTask("t219", { runStatus: "completed" });
              }}
            />
            <Button
              label="219 rerun r2"
              onPress={() => {
                patchTask("t219", {
                  status: "in_progress",
                  runId: "r219-2",
                  runStatus: "running",
                });
              }}
            />
            <Button
              label="219 active r2"
              onPress={() => {
                emit({ taskId: "t219", runId: "r219-2", state: "active" });
              }}
            />
            <Button
              label="219 idle r2"
              onPress={() => {
                emit({ taskId: "t219", runId: "r219-2", state: "idle" });
              }}
            />
            <Button
              label="188 active stale"
              onPress={() => {
                emit({ taskId: "t188", runId: "r188-1", state: "active" });
              }}
            />
            <Button
              label="220 active r1"
              onPress={() => {
                emit({ taskId: "t220", runId: "r220-1", state: "active" });
              }}
            />
            <Button
              label="220 idle r1"
              onPress={() => {
                emit({ taskId: "t220", runId: "r220-1", state: "idle" });
              }}
            />
            <Button
              label="Disconnect"
              onPress={() => {
                status.set("reconnecting");
                sync();
              }}
            />
            <Button
              label="Reconnect"
              onPress={() => {
                status.set("open");
                sync();
              }}
            />
          </View>
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}

mount(() => <Fixture />);
