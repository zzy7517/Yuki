import { scriptedCall } from "./scripted-call";
import { type Layout, Fonts, Palette, SafeArea } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type {
  BoardTaskDetail,
  ConversationSummary,
  InboxItemView,
  MessageView,
  ProjectView,
} from "@yuki/client-contracts";
import { palette } from "../../src/components";
import { colorScheme, mount, signal, Storage, windowSize } from "nsh";
import { storedPalette } from "../../src/app/appearance-preferences";

import { NotificationHost } from "../../src/components/notifications";
import { Workspace } from "../../src/app/workspace";
import { chatTabs, taskTabs } from "../../src/pages/chat/center-tabs-state";
import { resumeComposerOutbox } from "../../src/pages/chat/composer-draft";
import { Host, createHost } from "../../src/services/host";

// Real Workspace fixture with unread tasks, unread group chat, unread task temp session,
// projects, schedules, and optional pre-opened center tabs so Island navigation can be
// verified end to end across pages, layouts, settings, and center tabs.

const start = Date.now() - 60_000;

const makeTask = (
  id: string,
  number: number,
  title: string,
  projectId: string,
): BoardTaskDetail =>
  ({
    id,
    number,
    title,
    status: "in_review",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: "chat-free",
    executionConversationId: `exec-${id}`,
    runStatus: "completed",
    comments: 0,
    createdAt: start,
    updatedAt: start,
    description: "",
    artifacts: [],
    projectId,
    directoryIds: [`dir-${projectId}`],
    workspace: {
      mode: "worktree",
      base: { kind: "head" },
      path: `/worktrees/${id}`,
      branch: `yuki/${id}`,
    },
    originConversationId: "chat-free",
    runs: [],
  }) as unknown as BoardTaskDetail;

const tasks = [
  makeTask("task-321", 321, "Refactor Leader tools", "proj-a"),
  makeTask("task-322", 322, "Research CodeRabbit", "proj-b"),
];

const projects: ProjectView[] = [
  {
    id: "proj-a",
    kind: "project",
    name: "Alpha Project",
    path: "/repo/alpha",
    display: "/repo/alpha",
    machineId: "local",
    git: true,
    archived: false,
    updatedAt: start,
    directories: [
      {
        id: "dir-proj-a",
        machineId: "local",
        path: "/repo/alpha",
        display: "/repo/alpha",
        git: true,
      },
    ],
  },
  {
    id: "proj-b",
    kind: "project",
    name: "Beta Project",
    path: "/repo/beta",
    display: "/repo/beta",
    machineId: "local",
    git: true,
    archived: false,
    updatedAt: start - 1000,
    directories: [
      {
        id: "dir-proj-b",
        machineId: "local",
        path: "/repo/beta",
        display: "/repo/beta",
        git: true,
      },
    ],
  },
] as unknown as ProjectView[];

const makeMessage = (
  id: string,
  conversationId: string,
  text: string,
): MessageView => ({
  id,
  seq: 1,
  conversationId,
  kind: "message",
  author: "agent",
  agentId: "ada",
  text,
  thinking: "",
  status: "done",
  revision: 1,
  mentions: [],
  rootMessageId: null,
  replyToId: null,
  data: {},
  createdAt: start,
  updatedAt: start,
});

const freeChat: ConversationSummary = {
  id: "chat-free",
  projectId: "",
  kind: "group",
  type: "free",
  name: "Ad-hoc Free Chat",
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

const unreadGroupChat: ConversationSummary = {
  id: "chat-unread",
  projectId: "proj-a",
  kind: "group",
  name: "Release Channel",
  archived: false,
  stewardId: "ada",
  participants: [
    { agentId: "ada", sessionId: null, lastSeq: 2, status: "idle" },
  ],
  lastSeq: 2,
  readSeq: 0,
  unread: 2,
  preview: "Release notes ready",
  lastMessageAt: start + 500,
  createdAt: 0,
  updatedAt: start + 500,
};

const tempTaskChat: ConversationSummary = {
  id: "chat-temp-321",
  projectId: "proj-a",
  kind: "group",
  type: "free",
  name: "Temp debug session",
  archived: false,
  stewardId: "ada",
  workspaceTask: {
    taskId: "task-321",
    number: 321,
    title: "Refactor Leader tools",
    directoryId: "dir-proj-a",
    archived: false,
  },
  participants: [
    { agentId: "ada", sessionId: null, lastSeq: 2, status: "idle" },
  ],
  lastSeq: 2,
  readSeq: 0,
  unread: 1,
  preview: "Checked the temp session",
  lastMessageAt: start + 800,
  createdAt: 0,
  updatedAt: start + 800,
};

const inboxItems: InboxItemView[] = tasks.map((task, index) => ({
  id: `inbox-${task.id}`,
  taskId: task.id,
  kind: "review",
  unread: true,
  archived: false,
  snoozeUntil: null,
  held: 0,
  woke: null,
  title: task.title,
  number: task.number,
  detail: "",
  status: task.status,
  actorAgentId: "ada",
  conversationId: "chat-free",
  messageId: null,
  at: start + (tasks.length - index) * 1000,
  surfacedAt: start + (tasks.length - index) * 1000,
}));

void Promise.all([
  Storage.getItem("yuki.appearance.palette"),
  Storage.getItem("includeTempUnread"),
  Storage.getItem("seedTaskTabs"),
  Storage.getItem("seedChatFileTab"),
]).then(([storedSkin, includeTempUnread, seedTaskTabs, seedChatFileTab]) => {
  const paletteId = signal(storedPalette(storedSkin));
  const fonts = signal({ interface: "", mono: "" });
  const conversations =
    includeTempUnread === "true"
      ? [freeChat, unreadGroupChat, tempTaskChat]
      : [freeChat, unreadGroupChat];

  function Fixture() {
    const host = createHost();
    const target = <T,>(sections: T) => ({
      sections,
      revisions: {},
      version: 0,
    });
    host.address.set({ origin: "http://example.invalid" });
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "projects.add",
        "inbox.markRead",
        "tasks.create",
        "schedules.list",
        "conversations.send",
        "conversations.create",
        "taskWorkspace.save",
        "taskWorkspace.status",
        "taskWorkspace.sessionCreate",
      ],
      targets: {
        ...state.targets,
        agents: target({ list: [{ id: "ada", name: "Ada" }] }),
        machines: target({
          list: [
            {
              id: "local",
              kind: "primary",
              name: "Local",
              status: "online",
            },
          ],
        }),
        projects: target({ list: projects }),
        schedules: target({ list: [] }),
        conversations: target({ list: conversations }),
        "conversations.chat-free": target({
          info: freeChat,
          members: freeChat.participants,
          timeline: {
            messages: [
              makeMessage("m-free", "chat-free", "Free chat body text"),
            ],
            hasMore: false,
            held: [],
          },
        }),
        "conversations.chat-unread": target({
          info: unreadGroupChat,
          members: unreadGroupChat.participants,
          timeline: {
            messages: [
              makeMessage("m-unread", "chat-unread", "Unread release update"),
            ],
            hasMore: false,
            held: [],
          },
        }),
        "conversations.chat-temp-321": target({
          info: tempTaskChat,
          members: tempTaskChat.participants,
          timeline: {
            messages: [
              makeMessage(
                "m-temp",
                "chat-temp-321",
                "Inside task temp session body",
              ),
            ],
            hasMore: false,
            held: [],
          },
        }),
        ...Object.fromEntries(
          tasks.map((task) => [
            `conversations.${task.executionConversationId}`,
            target({
              info: {
                ...freeChat,
                id: task.executionConversationId,
                name: `#${task.number} ${task.title}`,
              },
              members: freeChat.participants,
              timeline: {
                messages: [
                  makeMessage(
                    `m-${task.id}`,
                    expectPresent(task.executionConversationId),
                    `Main conversation of ${task.id}`,
                  ),
                ],
                hasMore: false,
                held: [],
              },
            }),
          ]),
        ),
        tasks: target({ list: tasks, archived: [] }),
        ...Object.fromEntries(
          tasks.map((task) => [
            `tasks.${task.id}`,
            target({
              task,
              activity: [],
            }),
          ]),
        ),
        inbox: target({ items: inboxItems }),
      },
    }));

    host.call = scriptedCall(async (_target, action, args) => {
      if (_target === "inbox" && action === "markRead") {
        await Storage.setItem("readNotifications", JSON.stringify(args));
        return undefined;
      }
      if (_target === "taskWorkspace" && action === "status") {
        return {
          isGit: true,
          path: "/worktrees/task-321",
          branch: "yuki/task-321",
          changes: [],
          plus: 0,
          minus: 0,
          truncated: false,
        };
      }
      if (_target === "taskWorkspace" && action === "tree") {
        return { files: [], truncated: false };
      }
      if (_target === "taskWorkspace" && action === "read") {
        return {
          content: "export const demo = true;\n",
          binary: false,
          truncated: false,
          size: 26,
          mtimeMs: start,
        };
      }
      return undefined;
    });

    if (seedTaskTabs === "true") {
      // Seed an active temp session tab on task-321 and an active file tab on task-322.
      taskTabs(host, "task-321").openSession({
        conversationId: "chat-temp-321",
        taskId: "task-321",
        directoryId: "dir-proj-a",
        machineId: "local",
        name: "Temp debug session",
      });
      taskTabs(host, "task-322").openFile({
        target: { taskId: "task-322", directoryId: "dir-proj-b" },
        path: "src/app.ts",
        rootPath: "/worktrees/task-322",
      });
    }

    if (seedChatFileTab === "true") {
      chatTabs(host, "chat-unread").openFile({
        target: { conversationId: "chat-unread", directoryId: "dir-proj-a" },
        path: "README.md",
        rootPath: "/repo/alpha",
      });
    }

    resumeComposerOutbox(host);

    const layout = (): Layout =>
      windowSize().width < 600
        ? "phone"
        : windowSize().width < 1200
          ? "tablet"
          : "desktop";
    const noop = () => {};
    const c = () => palette(colorScheme(), paletteId());
    return (
      <Host.Provider value={host}>
        <Palette.Provider value={c}>
          <Fonts.Provider value={fonts}>
            <SafeArea style={{ backgroundColor: c().canvas }}>
              <Workspace
                layout={layout()}
                theme="light"
                onTheme={noop}
                paletteId={paletteId()}
                onPalette={noop}
                chatWidth="wide"
                onChatWidth={noop}
                chatRail={false}
                onChatRail={noop}
                onFonts={noop}
              />
              <NotificationHost />
            </SafeArea>
          </Fonts.Provider>
        </Palette.Provider>
      </Host.Provider>
    );
  }

  mount(Fixture);
});
