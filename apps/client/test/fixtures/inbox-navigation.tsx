import type {
  BoardTaskDetail,
  ConversationSummary,
  InboxItemView,
} from "@eta/client-contracts";
import type { Layout } from "../../src/components";
import { mount, windowSize } from "nsh";
import { Palette, SafeArea, palette } from "../../src/components";
import { Workspace } from "../../src/app/workspace";
import { Host, createHost } from "../../src/services/host";
import { inboxTrail } from "../../src/services/inbox-trail";
import {
  inboxSectionFolded,
  inboxUnreadOnly,
  inboxView,
} from "../../src/services/inbox/view";

// The whole workspace on a host whose inbox holds two tasks, "Row A" and "Row B", at the layout
// the window's width picks. Archiving a row archives it, as the host would.

const start = Date.now() - 60_000;
const detail = (id: string, number: number, title: string) =>
  ({
    id,
    number,
    title,
    status: "in_review",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "group",
    runStatus: "completed",
    comments: 0,
    createdAt: start,
    updatedAt: start,
    description: "",
    artifacts: [],
    projectId: null,
    workspace: {
      mode: "local",
      base: { kind: "head" },
      path: null,
      branch: null,
    },
    originConversationId: "group",
    runs: [],
  }) as unknown as BoardTaskDetail;
const details = [
  detail("task-a", 481, "Row A"),
  detail("task-b", 482, "Row B"),
];

const inboxRow = (index: number, task: BoardTaskDetail): InboxItemView => ({
  id: task.id,
  taskId: task.id,
  kind: "review",
  unread: false,
  archived: false,
  snoozeUntil: null,
  held: 0,
  woke: null,
  title: task.title,
  number: task.number,
  detail: "",
  status: task.status,
  actorAgentId: "ada",
  conversationId: "group",
  messageId: null,
  at: start + index,
  surfacedAt: start + index,
});

const group: ConversationSummary = {
  id: "group",
  projectId: "project",
  kind: "group",
  name: "Core team",
  archived: false,
  stewardId: "ada",
  participants: [
    { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  preview: "",
  lastMessageAt: start,
  createdAt: 0,
  updatedAt: start,
};

function Fixture() {
  const host = createHost();
  const target = <T,>(sections: T) => ({
    sections,
    revisions: {},
    version: 0,
  });
  const rows = () => host.list<InboxItemView>("inbox", "items");
  const put = (items: InboxItemView[]) =>
    host.state.update((state) => ({
      ...state,
      targets: { ...state.targets, inbox: target({ items }) },
    }));
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      agents: target({ list: [{ id: "ada", name: "Ada" }] }),
      projects: target({ list: [] }),
      conversations: target({ list: [group] }),
      tasks: target({ list: details, archived: [] }),
      ...Object.fromEntries(
        details.map((task) => [
          `tasks.${task.id}`,
          target({ task, activity: [] }),
        ]),
      ),
      inbox: target({
        items: details.map((task, index) => inboxRow(index, task)),
      }),
    },
  }));
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>(_target: string, action: string, args?: unknown) => {
    if (action !== "archive") return undefined as T;
    const ids = (args as { ids?: string[] } | undefined)?.ids ?? [];
    put(
      rows().map((item) =>
        ids.includes(item.id) ? { ...item, archived: true } : item,
      ),
    );
    return { ids } as T;
  };
  // The inbox's view, its switches and its trail are kept outside its page: each window starts
  // as new.
  inboxView.set("open");
  inboxUnreadOnly.set(false);
  inboxSectionFolded.set(false);
  inboxTrail.set(null);

  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <Palette.Provider value={() => palette("light")}>
        <SafeArea style={{ backgroundColor: palette("light").canvas }}>
          <Workspace
            layout={layout()}
            theme="light"
            onTheme={noop}
            paletteId="default"
            onPalette={noop}
            chatWidth="wide"
            onChatWidth={noop}
            chatRail={false}
            onChatRail={noop}
            onFonts={noop}
            onConnect={noop}
          />
        </SafeArea>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
