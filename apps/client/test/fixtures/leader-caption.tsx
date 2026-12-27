import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  MachineView,
  ProjectView,
} from "@yuki/client-contracts";
import { palette } from "../../src/components";
import { colorScheme, mount, signal, View, windowSize } from "nsh";

import { createTaskLinks } from "../../src/app/task-links";
import { ChatList } from "../../src/navigation/chat-list";
import { RuntimeButton } from "../../src/pages/settings/agents/runtime";
import { createHost, Host } from "../../src/services/host";
import { Field, type Layout, Button, Palette, row, sizes } from "../../src/ui";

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
  model: "codex:gpt-6.3-astra",
  thinkingLevel: "high",
  machineId: "m-dev",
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
  agent("ada", "Ada", {
    runtime: "codex",
    model: "codex:gpt-6.3-astra",
    machineId: "m-dev",
  }),
  agent("codex-lead", "codex · gpt-6.3-astra · high", { runtimeOnly: true }),
  agent("vibe-lead", "vibe · mistral-5-0-flash · max", {
    runtime: "vibe",
    runtimeOnly: true,
    model: "vibe:mistral-5-0-flash",
    thinkingLevel: "max",
  }),
  agent("gem", "Codex twin", {
    runtime: "acp.gemini",
    model: "acp.gemini:gemini-flash",
    thinkingLevel: null,
  }),
  agent("claude-lead", "claude", {
    runtime: "claude",
    runtimeOnly: true,
    model: null,
    thinkingLevel: "low",
  }),
  agent("long-lead", "codex · very-long", {
    runtimeOnly: true,
    model: "codex:a-very-long-model-name-that-must-ellipsize-in-the-sidebar",
  }),
];

const machines = [
  { id: "m-local", kind: "primary", name: "This computer", status: "online" },
  { id: "m-dev", kind: "ssh", name: "dev", status: "online" },
] as unknown as MachineView[];

const project = (
  id: string,
  name: string,
  leaderAgentId: string | null,
): ProjectView => ({
  id,
  machineId: "m-dev",
  path: `/workspace/${id}`,
  display: `~/workspace/${id}`,
  name,
  kind: "project",
  ownerAgentId: null,
  archived: false,
  leaderAgentId,
  createdAt: 0,
  updatedAt: 0,
});

const projects: ProjectView[] = [
  project("setsuna", "Setsuna", "codex-lead"),
  project("oar", "oar", "vibe-lead"),
  project("named", "named", "ada"),
  project("nologo", "nologo", "gem"),
  project("nomodel", "nomodel", "claude-lead"),
  project("long", "long", "long-lead"),
  project("bare", "bare", null),
  project("missing", "missing", "gone"),
];

const chat = (
  projectId: string,
  leaderId: string | null | undefined,
): ConversationSummary => ({
  id: `main-${projectId}`,
  projectId,
  kind: "group",
  // An unnamed chat is called after the agent a direct chat is with (`store.ts`'s fallback),
  // any other chat after its project.
  name:
    (leaderId && agents.find((one) => one.id === leaderId)?.name) ||
    (projects.find((one) => one.id === projectId)?.name ?? "") ||
    projectId,
  archived: false,
  stewardId: leaderId ?? null,
  type: "project",
  isMain: true,
  leaderId: leaderId ?? null,
  ...(leaderId !== undefined && leaderId !== null && leaderId !== ""
    ? { directAgentId: leaderId }
    : {}),
  participants:
    leaderId !== undefined && leaderId !== null && leaderId !== ""
      ? [{ agentId: leaderId, sessionId: null, lastSeq: 1, status: "idle" }]
      : [],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  preview: "",
  lastMessageAt: now,
  createdAt: 0,
  updatedAt: now,
});

const conversations = [
  ...projects.map((one) => chat(one.id, one.leaderAgentId)),
  {
    ...chat("setsuna", "ada"),
    id: "global-leader",
    projectId: "home-ada",
    name: "Leader",
    type: "free" as const,
    isMain: false,
  },
];

const task: BoardTaskView = {
  id: "task-codex",
  number: 150,
  title: "Codex row",
  status: "todo",
  createdBy: { kind: "user", agentId: null },
  assigneeAgentId: "ada",
  conversationId: "main-setsuna",
  projectId: "setsuna",
  runStatus: null,
  comments: 0,
  createdAt: now,
  updatedAt: now,
} as BoardTaskView;

function Fixture() {
  const host = createHost();
  const list = <T,>(items: T[]) => ({
    sections: { list: items },
    revisions: {},
    version: 0,
  });
  const people = signal(agents);
  const composer = signal("codex-lead");
  const draft = signal("Keep this draft");
  const opened = signal("");
  const selected = signal("main-setsuna");

  const sync = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "conversations.openProjectChat",
        "conversations.ensureGlobalLeader",
        "agents.resolveRuntime",
        "projects.setRuntime",
      ],
      targets: {
        ...state.targets,
        agents: list(people()),
        machines: list(machines),
        projects: {
          sections: { list: projects, singleLeader: true },
          revisions: {},
          version: 0,
        },
        conversations: {
          sections: {
            list: conversations,
            archiveCounts: { chat: 0, group: 0 },
            globalLeader: { conversationId: "global-leader", agentId: "ada" },
          },
          revisions: {},
          version: 0,
        },
        tasks: list([task]),
      },
    }));
  };
  sync();
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>() => undefined as T;

  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";

  return (
    <Palette.Provider value={() => palette(colorScheme())}>
      <Host.Provider value={host}>
        <View style={{ flex: 1 }}>
          <View style={{ ...row, gap: 8, padding: 8, flexShrink: 0 }}>
            <Button
              label="Use Vibe runtime"
              onPress={() => {
                composer.set("vibe-lead");
              }}
            />
            <Button
              label="Drop agents"
              onPress={() => {
                people.set([]);
                sync();
              }}
            />
          </View>
          <View testID="opened-project">
            <Button label={opened() || "none"} onPress={() => {}} />
          </View>
          <View testID="composer-runtime">
            <RuntimeButton
              markRuntime
              current={composer()}
              machineId="m-dev"
              onSelect={(id) => {
                composer.set(id);
              }}
            />
          </View>
          <View testID="settings-runtime">
            <RuntimeButton
              current={composer()}
              machineId="m-dev"
              onSelect={(id) => {
                composer.set(id);
              }}
            />
          </View>
          <Field label="Draft" value={draft()} onChange={draft.set} />
          <View
            style={{
              ...row,
              flex: 1,
              alignItems: "stretch",
              width: layout() === "desktop" ? sizes.sidebar : "100%",
            }}
          >
            <ChatList
              layout={layout()}
              width={layout() === "desktop" ? sizes.sidebar : undefined}
              selected={selected()}
              onConversation={selected.set}
              onCreate={() => {}}
              onArchived={() => {}}
              onPalette={() => {}}
              onOpenContact={(projectId, agentId) => {
                opened.set(`${projectId}:${agentId}`);
              }}
              taskLinks={createTaskLinks(host, () => {})}
            />
          </View>
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}

mount(() => <Fixture />);
