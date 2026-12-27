import { Label, Fonts, Palette, row } from "../../src/ui";
import type {
  AgentView,
  BoardTaskView,
  CaptainIdentitySection,
  CaptainOperationView,
  ConversationSummary,
  InboxItemView,
  ProjectView,
  RoutineSummary,
} from "@yuki/client-contracts";
import type { Page } from "../../src/navigation/routes";
import { colorScheme, mount, signal, Storage, UrlScheme, View } from "nsh";
import { storedPalette } from "../../src/app/appearance-preferences";
import { palette } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { createTaskLinks } from "../../src/app/task-links";
import { DesktopSidebar } from "../../src/navigation/sidebar";
import { Pending } from "../../src/pages/chat/pending";
import { createHost, Host } from "../../src/services/host";
import { inboxSectionFolded } from "../../src/services/inbox/view";
import { answerInbox } from "./inbox-actions";

// A desktop window with the sidebar expanded and the inbox page beside it: the rows are the
// sidebar's section and the page asks which one to open. Opened on `…/many` the inbox has thirty
// rows instead of three, to see what the section does to the rest of the sidebar. Storage
// `yuki.appearance.palette` picks the skin (default `default`). Nothing here waits for a host:
// both draw from the state they were given, and inbox actions update that state in place.

const now = Date.now();
const url = UrlScheme.url() ?? "";
const many = url.endsWith("/many");
const singleLeader = url.endsWith("/single-leader");

const agent = (
  id: string,
  name: string,
  systemRole: "captain" | null,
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
  systemRole,
  avatarSeed: null,
  avatarSeeds: [],
  home: `/home/${id}`,
  homeProjectId: "project",
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
});
const agents: AgentView[] = [
  agent("captain", "Captain", "captain"),
  agent("ada", "Ada", null),
];

const projects: ProjectView[] = [
  {
    id: "project",
    machineId: "primary",
    path: "/workspace/site",
    display: "site",
    name: "site",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
  },
];

const chat = (
  id: string,
  kind: "captain" | "group",
  name: string,
  lastMessageAt: number,
): ConversationSummary => ({
  id,
  projectId: "project",
  kind,
  name,
  archived: false,
  stewardId: kind === "captain" ? "captain" : "ada",
  participants: [
    {
      agentId: kind === "captain" ? "captain" : "ada",
      sessionId: null,
      lastSeq: 1,
      status: "idle",
    },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  preview: "",
  lastMessageAt,
  createdAt: 0,
  updatedAt: lastMessageAt,
});
const captainChat = chat("captain-chat", "captain", "Captain", now - 60_000);
const conversations: ConversationSummary[] = [
  captainChat,
  chat("group-1", "group", "Core team", now),
  chat("group-2", "group", "Design review", now - 29 * 60_000),
];
// Push the chat linked to inbox tasks below the fold to exercise navigation in a long list.
if (many) {
  for (let i = 1; i <= 30; i++) {
    conversations.push(chat("extra-" + i, "group", "Extra " + i, now + i));
  }
}
const captainIdentity: CaptainIdentitySection = {
  agentId: "captain",
  name: "Captain",
  home: "/home/captain",
  model: "fake:model",
  conversationId: "captain-chat",
  createdAt: 0,
  conversation: captainChat,
};

const tasks: BoardTaskView[] = [
  {
    id: "task-1",
    number: 480,
    title: "Row 1",
    status: "in_review",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "group-1",
    runStatus: "completed",
    comments: 0,
    createdAt: now - 10 * 60_000,
    updatedAt: now - 10 * 60_000,
  },
];

const inboxRow = (
  index: number,
  extra: Partial<InboxItemView> = {},
): InboxItemView => ({
  id: `task-${index}`,
  taskId: `task-${index}`,
  kind: "review",
  unread: index === 1,
  archived: false,
  snoozeUntil: null,
  held: 0,
  woke: null,
  title: `Row ${index}`,
  number: 479 + index,
  detail: "",
  status: "in_review",
  actorAgentId: "ada",
  conversationId: "group-1",
  messageId: null,
  at: now - index * 60_000,
  surfacedAt: now - index * 60_000,
  ...extra,
});
const inbox: InboxItemView[] = many
  ? Array.from({ length: 30 }, (_, index) =>
      inboxRow(index + 1, { unread: index < 3 }),
    )
  : [
      inboxRow(1),
      inboxRow(2, {
        kind: "comment",
        detail: "looks good to me",
        unread: false,
      }),
      inboxRow(3, { kind: "created", unread: false }),
      inboxRow(9, { archived: true, unread: false, title: "Filed" }),
    ];

if (url.endsWith("/reports")) {
  inbox.unshift(
    inboxRow(1, {
      id: "report:task-1:r1",
      messageId: "r1",
      kind: "comment",
      detail: "Deployment ready",
      report: true,
      surfacedAt: now,
    }),
  );
}

const operations: CaptainOperationView[] = [
  {
    id: "op-1",
    kind: "create_group",
    actorAgentId: "captain",
    requiresApproval: true,
    status: "pending",
    payload: { title: "Make a design group" },
    result: null,
    error: null,
    createdAt: now,
    updatedAt: now,
  },
];

const routine: RoutineSummary = {
  id: "routine-1",
  name: "Weekly digest",
  schedule: { kind: "daily", time: "09:00" },
  timezone: "UTC",
  enabled: true,
  nextRunAt: null,
  revising: false,
  unseenReports: 1,
  unseenFailures: 0,
  createdAt: now - 86_400_000,
  updatedAt: now,
  runs: [],
};

void Storage.getItem("yuki.appearance.palette").then((storedSkin) => {
  const paletteId = signal(storedPalette(storedSkin));
  const fonts = signal({ interface: "", mono: "" });

  function Fixture() {
    const host = createHost();
    const target = <T,>(sections: T) => ({
      sections,
      revisions: {},
      version: 0,
    });
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: singleLeader
        ? ["conversations.openProjectChat", "artifacts.list", "schedules.list"]
        : state.ops,
      targets: {
        ...state.targets,
        agents: target({ list: agents }),
        projects: target({ list: projects, singleLeader }),
        conversations: target({ list: conversations }),
        tasks: target({ list: tasks }),
        inbox: target({ items: inbox }),
        captain: target({ identity: captainIdentity, operations }),
        routines: target({ list: [routine] }),
      },
    }));
    host.address.set({ origin: "http://example.invalid" });
    // Archive, snooze, mark read and their undos change the rows, so a row leaves and comes back.
    answerInbox(host);
    // The sidebar section's fold state is kept outside its page: each window starts unfolded.
    inboxSectionFolded.set(false);

    const page = signal<Page>("pending");
    const collapsed = signal(false);
    const task = signal("");
    const opened = signal("");
    const c = () => palette(colorScheme(), paletteId());
    return (
      <Palette.Provider value={c}>
        <Fonts.Provider value={fonts}>
          <Host.Provider value={host}>
            <View style={{ ...row, flex: 1, alignItems: "stretch" }}>
              <DesktopSidebar
                page={page()}
                onNavigate={page.set}
                selected=""
                onConversation={opened.set}
                onCreate={() => {}}
                onArchived={() => {}}
                onPalette={() => {}}
                collapsed={collapsed()}
                onToggle={() => {
                  collapsed.set(!collapsed());
                }}
                taskId={task()}
                taskLinks={
                  singleLeader
                    ? createTaskLinks(host, (id) => {
                        task.set(id);
                      })
                    : undefined
                }
                onOpenInboxTask={(id) => {
                  task.set(id);
                  page.set("tasks");
                }}
              />
              <View style={{ flex: 1 }}>
                <If when={opened()}>
                  <Label>{opened()}</Label>
                </If>
                <If when={page() === "pending"}>
                  <Pending
                    layout="desktop"
                    listInSidebar={!collapsed()}
                    onTask={(id) => {
                      task.set(id);
                      page.set("tasks");
                    }}
                    onRoutines={() => {}}
                    onConversation={() => {}}
                  />
                </If>
                <If when={page() === "tasks"}>
                  <Label>Tasks page</Label>
                </If>
              </View>
            </View>
            <NotificationHost />
          </Host.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    );
  }

  mount(Fixture);
});
