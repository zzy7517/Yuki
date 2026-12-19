import type {
  BoardTaskDetail,
  ConversationSummary,
  InboxItemView,
  MessageView,
} from "@eta/client-contracts";
import type { Layout } from "../../src/components";
import { colorScheme, mount, signal, Storage, windowSize } from "nsh";
import { storedPalette } from "../../src/app/appearance-preferences";
import { Palette, SafeArea, palette } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { WindowTheme } from "../../src/components/window-style";
import { Workspace } from "../../src/app/workspace";
import { Host, createHost } from "../../src/services/host";
import { inboxTrail } from "../../src/services/inbox-trail";
import { inboxSectionFolded } from "../../src/services/inbox/view";
import { answerInbox } from "./inbox-actions";

// The whole workspace on a host whose inbox holds two tasks, "Row A" and "Row B", at the layout
// the window's width picks. Storage `eta.appearance.palette` picks the skin (default `default`).
// Inbox actions update the rows in place, as the host would. With a stored transcript the
// fixture instead models a group chat with a current task, an inaccessible one and an archived one.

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

void Promise.all([
  Storage.getItem("eta.appearance.palette"),
  Storage.getItem("unread"),
  Storage.getItem("messages"),
  Storage.getItem("execution"),
  Storage.getItem("direct"),
  Storage.getItem("legacyPRs"),
]).then(([storedSkin, unread, transcript, execution, direct, legacyPRs]) => {
  const messages: MessageView[] = JSON.parse(transcript || "[]");
  const board = transcript
    ? [
        detail("avatars", 83, "Change avatars"),
        detail("other", 68, "Other task"),
      ]
    : details;

  const archived = transcript ? [detail("archived", 77, "Past task")] : [];
  for (const task of board) {
    task.executionConversationId =
      task.id === "avatars" ? "execution" : "chat-" + task.id;
  }
  if (archived[0]) {
    archived[0].archivedAt = start;
  }
  const paletteId = signal(storedPalette(storedSkin));
  const fonts = signal({ interface: "", mono: "" });
  const initialUnread = unread === "true";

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
      // A previous host may still advertise the retired list and both scan actions.
      ops: legacyPRs
        ? ["pullRequests.scan", "pullRequests.scanTask"]
        : state.ops,
      missing: transcript ? { "tasks.other": true } : state.missing,
      targets: {
        ...state.targets,
        agents: target({ list: [{ id: "ada", name: "Ada" }] }),
        projects: target({ list: [] }),
        conversations: target({ list: [group] }),
        ...(transcript
          ? {
              "conversations.group": target({
                members: direct
                  ? group.participants
                  : [
                      ...group.participants,
                      {
                        agentId: "ben",
                        sessionId: null,
                        lastSeq: 1,
                        status: "idle",
                      },
                    ],
                timeline: { messages, hasMore: false, held: [] },
              }),
            }
          : {}),
        ...Object.fromEntries(
          board.map((task) => [
            `conversations.${task.executionConversationId}`,
            target({
              info: {
                ...group,
                id: task.executionConversationId,
                name: `#${task.number} ${task.title}`,
              },
              members: group.participants,
              timeline: {
                messages:
                  task.id === "avatars" && execution
                    ? JSON.parse(execution)
                    : [],
                hasMore: false,
                held: [],
              },
            }),
          ]),
        ),
        tasks: target({ list: board, archived }),
        ...Object.fromEntries(
          [...board, ...archived]
            .filter((task) => task.id !== "other")
            .map((task) => [
              `tasks.${task.id}`,
              target({
                task,
                activity: [],
                ...(task.executionConversationId
                  ? {}
                  : {
                      timeline: {
                        messages: [
                          {
                            ...messages[0],
                            id: "old-note",
                            conversationId: task.id,
                            author: "user",
                            agentId: null,
                            kind: "message",
                            data: {},
                            text: "Keep this history.",
                          },
                        ],
                        held: [],
                        hasMore: false,
                      },
                    }),
              }),
            ]),
        ),
        inbox: target({
          items: transcript
            ? []
            : details.map((task, index) => ({
                ...inboxRow(index, task),
                unread: initialUnread && index === 0,
              })),
        }),
      },
    }));
    host.address.set({ origin: "http://example.invalid" });
    if (transcript) {
      host.call = async <T,>(
        _target: string,
        action: string,
        args?: unknown,
      ) => {
        if (_target === "pullRequests") {
          await Storage.setItem("prCall", action);
        }
        if (_target === "conversations" && action === "send") {
          await Storage.setItem("sent", JSON.stringify(args));
          const { clientId, text } = args as { clientId: string; text: string };
          return {
            message: { id: clientId, text, data: {} },
            joined: [],
            replies: [],
          } as T;
        }
        if (_target === "conversations" && action === "read") {
          await Storage.setItem("readChat", JSON.stringify(args));
        }
        if (action === "retry") {
          await Storage.setItem("retry", JSON.stringify(args));
        }
        if (action === "rewind") {
          await Storage.setItem("rewind", JSON.stringify(args));
        }
        return undefined as T;
      };
    } else {
      answerInbox(host);
    }
    // The sidebar section's fold state and trail are kept outside the page: each window starts new.
    inboxSectionFolded.set(false);
    inboxTrail.set(null);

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
          <WindowTheme paletteId={paletteId} fonts={fonts}>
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
                onConnect={noop}
              />
              <NotificationHost />
            </SafeArea>
          </WindowTheme>
        </Palette.Provider>
      </Host.Provider>
    );
  }

  mount(Fixture);
});
