import { runtimeName } from "../../src/services/machine-refusal";
import { scriptedCall } from "./scripted-call";
import { type Layout, Button, Fonts, Palette, SafeArea } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type {
  OperationResults,
  BoardTaskDetail,
  ConversationSummary,
  InboxItemView,
  MessageView,
} from "@yuki/client-contracts";
import { palette } from "../../src/components";
import { colorScheme, mount, signal, Storage, windowSize } from "nsh";
import { storedPalette } from "../../src/app/appearance-preferences";

import { NotificationHost } from "../../src/components/notifications";
import { resumeComposerOutbox } from "../../src/pages/chat/composer-draft";
import { Workspace } from "../../src/app/workspace";
import { Host, createHost } from "../../src/services/host";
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

const inboxRow = (
  index: number,
  task: BoardTaskDetail,
  unread: boolean,
): InboxItemView => ({
  id: task.id,
  taskId: task.id,
  kind: "review",
  unread,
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
  Storage.getItem("yuki.appearance.palette"),
  Storage.getItem("unread"),
  Storage.getItem("messages"),
  Storage.getItem("execution"),
  Storage.getItem("direct"),
  Storage.getItem("legacyPRs"),
  Storage.getItem("draftCases"),
  Storage.getItem("suggestion"),
  Storage.getItem("remoteRuntime"),
  Storage.getItem("failReadOnce").then((target) => {
    if (target === null || target === "") {
      return;
    }
    const read = Storage.getItem.bind(Storage);
    Storage.getItem = async (key) => {
      if (key !== target) {
        return read(key);
      }
      Storage.getItem = read;
      throw new Error("Transient read failure");
    };
  }),
  // This app has its own test engine. Hold reads only for the two synthetic
  // tasks, so waiting on an unnecessary read cannot pass by timing luck.
  Storage.getItem("slowDraft").then((slow) => {
    if (slow === null || slow === "") {
      return;
    }
    const read = Storage.getItem.bind(Storage);
    Storage.getItem = (key) =>
      key.startsWith("yuki.composer.") && key.includes("chat-task-")
        ? new Promise(() => {})
        : read(key);
  }),
]).then(
  ([
    storedSkin,
    unread,
    transcript,
    execution,
    direct,
    legacyPRs,
    draftCasesFlag,
    suggestion,
    remoteRuntime,
  ]) => {
    const draftCases = draftCasesFlag === "true";
    const layer = transcript === "layer";
    const messages: MessageView[] = JSON.parse(
      layer ? "[]" : (transcript ?? "") || "[]",
    );
    const held = messages.filter((message) => message.data.held === true);
    const taskRows =
      windowSize().width >= 1200 &&
      (transcript ?? "") === "" &&
      !draftCases &&
      legacyPRs !== "true";
    const board =
      transcript !== null && transcript !== ""
        ? [
            detail("avatars", 83, "Change avatars"),
            detail("other", 68, "Other task"),
          ]
        : details;

    const archived =
      transcript !== null && transcript !== ""
        ? [detail("archived", 77, "Past task")]
        : [];
    for (const task of board) {
      if (taskRows) {
        task.projectId = "site";
      }
      task.executionConversationId =
        task.id === "avatars" ? "execution" : "chat-" + task.id;
    }
    for (const entry of archived) {
      entry.archivedAt = start;
    }
    const paletteId = signal(storedPalette(storedSkin));
    const fonts = signal({ interface: "", mono: "" });
    const initialUnread = unread === "true";

    function Fixture() {
      const host = createHost();
      const grantLock = signal<(() => void) | undefined>(undefined);
      const showSuggestion = signal<(() => void) | undefined>(undefined);
      const target = <T,>(sections: T) => ({
        sections,
        revisions: {},
        version: 0,
      });
      const tempChat: ConversationSummary = {
        ...group,
        id: "temp-chat",
        type: "free",
        name: "Random temp chat",
      };
      const wsFreeChat: ConversationSummary = {
        ...group,
        id: "ws-free",
        type: "free",
        name: "Workspace scratch",
        workspaceTask: {
          taskId: "task-b",
          directoryId: "dir-1",
          number: 482,
          title: "Row B",
          archived: false,
        },
      };
      const draftMessage = (
        id: string,
        conversationId: string,
        title: string,
      ): MessageView => ({
        id,
        conversationId,
        seq: 1,
        kind: "task_draft",
        author: "agent",
        agentId: "ada",
        text: title,
        thinking: "",
        status: "done",
        revision: 1,
        mentions: [],
        rootMessageId: null,
        replyToId: null,
        data: {
          title,
          description: `Details for ${title}`,
          status: "todo",
          assignee: "ada",
        },
        createdAt: start,
        updatedAt: start,
      });
      const draftInboxItems: InboxItemView[] = [
        {
          id: "draft:msg-archived",
          taskId: null,
          kind: "draft",
          unread: true,
          archived: false,
          snoozeUntil: null,
          held: 0,
          woke: null,
          title: "Draft in archived chat",
          number: null,
          detail: "A draft is waiting",
          status: null,
          actorAgentId: "ada",
          conversationId: "archived-old",
          messageId: "msg-archived",
          at: start + 40,
          surfacedAt: start + 40,
        },
        {
          id: "draft:msg-exec",
          taskId: null,
          kind: "draft",
          unread: true,
          archived: false,
          snoozeUntil: null,
          held: 0,
          woke: null,
          title: "Draft in task exec",
          number: null,
          detail: "A draft is waiting",
          status: null,
          actorAgentId: "ada",
          conversationId: "chat-task-a",
          messageId: "msg-exec",
          draftTaskId: "task-a",
          at: start + 30,
          surfacedAt: start + 30,
        },
        {
          id: "draft:msg-ws",
          taskId: null,
          kind: "draft",
          unread: true,
          archived: false,
          snoozeUntil: null,
          held: 0,
          woke: null,
          title: "Draft in task workspace",
          number: null,
          detail: "A draft is waiting",
          status: null,
          actorAgentId: "ada",
          conversationId: "ws-free",
          messageId: "msg-ws",
          at: start + 20,
          surfacedAt: start + 20,
        },
        {
          id: "draft:msg-gone",
          taskId: null,
          kind: "draft",
          unread: true,
          archived: false,
          snoozeUntil: null,
          held: 0,
          woke: null,
          title: "Draft in deleted chat",
          number: null,
          detail: "A draft is waiting",
          status: null,
          actorAgentId: null,
          conversationId: "gone-chat",
          messageId: "msg-gone",
          at: start + 10,
          surfacedAt: start + 10,
        },
      ];
      function operations(defaults: string[]): string[] {
        if (remoteRuntime !== null) {
          return [
            ...defaults,
            "conversations.rewind",
            "agents.runtimes",
            "agents.configureRuntime",
          ];
        }
        if (layer) {
          return [
            "layerfs.status",
            "layerfs.installChat",
            "tasks.create",
            "projects.add",
            "conversations.send",
          ];
        }
        // A previous host may still advertise the retired list and both scan actions.
        if (legacyPRs !== null && legacyPRs !== "") {
          return ["pullRequests.scan", "pullRequests.scanTask"];
        }
        if (held.length > 0) {
          return [
            "conversations.send",
            "conversations.rewind",
            "conversations.editQueuedLock",
            "conversations.editQueuedUnlock",
            "conversations.editQueuedSave",
          ];
        }
        if (draftCases) {
          return [
            "conversations.ensureGlobalLeader",
            "inbox.review",
            "tasks.list",
            "conversations.send",
            "conversations.update",
            "tasks.create",
            "tasks.confirmDraft",
            "tasks.discardDraft",
          ];
        }
        return suggestion !== null && suggestion !== ""
          ? ["conversations.send", "conversations.suggestReply"]
          : defaults;
      }

      function inboxItems(): InboxItemView[] {
        if (transcript !== null && transcript !== "") {
          return [];
        }
        if (draftCases) {
          return draftInboxItems;
        }
        return details.map((task, index) =>
          inboxRow(index, task, initialUnread && index === 0),
        );
      }
      host.state.update((state) => ({
        ...state,
        status: "open",
        ops: taskRows
          ? [...state.ops, "conversations.openProjectChat", "tasks.list"]
          : operations(state.ops),
        missing: {
          ...state.missing,
          ...(transcript !== null && transcript !== ""
            ? { "tasks.other": true }
            : {}),
          ...(draftCases ? { "conversations.gone-chat": true } : {}),
        },
        targets: {
          ...state.targets,
          agents: target({
            list: [
              {
                id: "ada",
                name: "Ada",
                ...(remoteRuntime !== null
                  ? { machineId: "dev", runtime: remoteRuntime }
                  : {}),
              },
            ],
          }),
          ...(remoteRuntime !== null
            ? {
                machines: target({
                  list: [
                    {
                      id: "dev",
                      kind: "daemon",
                      name: "Devbox",
                      status: "online",
                    },
                  ],
                }),
              }
            : {}),
          projects: target({
            singleLeader: taskRows,
            list:
              layer || taskRows
                ? [
                    {
                      id: "site",
                      kind: "project",
                      name: "Website",
                      path: "/repo",
                      machineId: "local",
                      git: true,
                      archived: false,
                      directories: [
                        {
                          id: "folder",
                          machineId: "local",
                          path: "/repo",
                          git: true,
                        },
                      ],
                    },
                  ]
                : [],
          }),
          ...(layer
            ? {
                machines: target({
                  list: [
                    {
                      id: "local",
                      kind: "primary",
                      name: "Studio",
                      status: "online",
                    },
                  ],
                }),
              }
            : {}),
          conversations: target({
            ...(draftCases
              ? { globalLeader: { conversationId: group.id, agentId: "ada" } }
              : {}),
            list: draftCases ? [tempChat, group, wsFreeChat] : [group],
            replySuggestions: suggestion !== null && suggestion !== "",
          }),
          ...(draftCases
            ? {
                "conversations.temp-chat": target({
                  info: tempChat,
                  members: group.participants,
                  timeline: {
                    messages: [
                      {
                        id: "msg-temp",
                        conversationId: "temp-chat",
                        seq: 1,
                        kind: "message",
                        author: "agent",
                        agentId: "ada",
                        text: "Unrelated temp chat content.",
                        thinking: "",
                        status: "done",
                        revision: 1,
                        mentions: [],
                        rootMessageId: null,
                        replyToId: null,
                        data: {},
                        createdAt: start,
                        updatedAt: start,
                      },
                    ],
                    hasMore: false,
                    held: [],
                  },
                }),
                "conversations.archived-old": target({
                  info: {
                    ...group,
                    id: "archived-old",
                    name: "Dec 10 archived chat",
                    archived: true,
                  },
                  members: group.participants,
                  timeline: {
                    messages: [
                      draftMessage(
                        "msg-archived",
                        "archived-old",
                        "Draft in archived chat",
                      ),
                    ],
                    hasMore: false,
                    held: [],
                  },
                }),
                "conversations.ws-free": target({
                  info: wsFreeChat,
                  members: group.participants,
                  timeline: {
                    messages: [
                      draftMessage(
                        "msg-ws",
                        "ws-free",
                        "Draft in task workspace",
                      ),
                    ],
                    hasMore: false,
                    held: [],
                  },
                }),
              }
            : {}),
          ...(transcript !== null && transcript !== ""
            ? {
                "conversations.group": target({
                  members:
                    direct !== null && direct !== ""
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
                  timeline: {
                    messages: messages.filter((message) => !message.data.held),
                    hasMore: false,
                    held,
                  },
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
                    task.id === "avatars" &&
                    execution !== null &&
                    execution !== ""
                      ? JSON.parse(execution)
                      : draftCases && task.id === "task-a"
                        ? [
                            draftMessage(
                              "msg-exec",
                              expectPresent(task.executionConversationId),
                              "Draft in task exec",
                            ),
                          ]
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
                  ...(task.executionConversationId !== undefined &&
                  task.executionConversationId !== ""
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
          inbox: target({ items: inboxItems() }),
        },
      }));
      host.address.set({ origin: "http://example.invalid" });
      resumeComposerOutbox(host);
      let finishUpload: (() => void) | undefined = undefined;
      const replyToHost = async (
        _target: string,
        action: string,
        args?: unknown,
      ): Promise<unknown> => {
        if (
          _target === "agents" &&
          action === "runtimes" &&
          remoteRuntime !== null
        ) {
          await Storage.setItem("probedRuntime", JSON.stringify(args));
          return {
            runtimes: [
              {
                id: remoteRuntime,
                label: runtimeName(remoteRuntime),
                status: "missing",
                models: [],
              },
            ],
          };
        }
        if (_target === "taskWorkspace" && action === "status") {
          return {
            isGit: false,
            path: "/installation",
            branch: null,
            changes: [],
            plus: 0,
            minus: 0,
            truncated: false,
          };
        }
        if (transcript === null || transcript === "") {
          return undefined;
        }
        if (_target === "layerfs") {
          if (action === "installChat") {
            const chat: ConversationSummary = {
              ...tempChat,
              id: "install",
              name: "Install LayerFS",
            };
            // The host can publish the chat before the call returns.
            host.state.update((state) => ({
              ...state,
              targets: {
                ...state.targets,
                conversations: target({ list: [chat, group] }),
                "conversations.install": target({
                  info: chat,
                  members: group.participants,
                  timeline: { messages: [], hasMore: false, held: [] },
                }),
              },
            }));
            await Storage.setItem("install", JSON.stringify(args));
            return {
              kind: "chat",
              created: true,
              conversationId: "install",
            } satisfies OperationResults["layerfs"]["installChat"];
          }
          return "noPackage";
        }
        if (action === "ensureGlobalLeader") {
          await Storage.setItem("ensured", "true");
        }
        if (_target === "pullRequests") {
          await Storage.setItem("prCall", action);
        }
        if (action === "editQueuedLock") {
          await new Promise<void>((resolve) => {
            grantLock.set(resolve);
          });
          grantLock.set(undefined);
          return { conversationId: "group", locked: true };
        }
        if (action === "editQueuedUnlock") {
          await Storage.setItem("unlocked", JSON.stringify(args));
          return { conversationId: "group", unlocked: true };
        }
        if (_target === "conversations" && action === "attach") {
          if (
            typeof args !== "object" ||
            args === null ||
            !("uploadId" in args) ||
            typeof args.uploadId !== "string" ||
            !("name" in args) ||
            typeof args.name !== "string"
          ) {
            throw new Error(`Invalid ${action} arguments`);
          }
          const { uploadId, name } = args;
          if (((await Storage.getItem("holdUploadUntilRewind")) ?? "") !== "") {
            const pending = new Promise<void>((resolve) => {
              finishUpload = resolve;
            });
            await Storage.setItem("uploadWaiting", uploadId);
            await pending;
          }
          return {
            attachment: {
              id: uploadId,
              name,
              size: 1,
              contentType: "text/plain",
            },
          };
        }
        if (_target === "conversations" && action === "suggestReply") {
          await Storage.setItem("suggestedFor", JSON.stringify(args));
          if (((await Storage.getItem("delaySuggestion")) ?? "") !== "") {
            await new Promise<void>((resolve) => {
              showSuggestion.set(resolve);
            });
            showSuggestion.set(undefined);
          }
          return { text: suggestion };
        }
        if (_target === "conversations" && action === "send") {
          await Storage.setItem("sent", JSON.stringify(args));
          if (
            typeof args !== "object" ||
            args === null ||
            !("clientId" in args) ||
            typeof args.clientId !== "string" ||
            !("text" in args) ||
            typeof args.text !== "string"
          ) {
            throw new Error(`Invalid ${action} arguments`);
          }
          const { clientId, text } = args;
          return {
            message: { id: clientId, text, data: {} },
            joined: [],
            replies: [],
          };
        }
        if (_target === "conversations" && action === "read") {
          await Storage.setItem("readChat", JSON.stringify(args));
        }
        if (action === "retry") {
          await Storage.setItem("retry", JSON.stringify(args));
        }
        if (action === "rewind") {
          finishUpload?.();
          if (((await Storage.getItem("rejectFirstRewind")) ?? "") !== "") {
            await Storage.removeItem("rejectFirstRewind");
            await Storage.setItem("refusedRewind", JSON.stringify(args));
            throw new Error("Rewind refused");
          }
          await Storage.setItem("rewind", JSON.stringify(args));
        }
        return undefined;
      };
      host.call = scriptedCall(replyToHost);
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
                <If when={grantLock()}>
                  <Button
                    label="Grant queue lock"
                    onPress={() => grantLock()?.()}
                  />
                </If>
                <If when={showSuggestion()}>
                  <Button
                    label="Return suggestion"
                    onPress={() => showSuggestion()?.()}
                  />
                </If>
                <NotificationHost />
              </SafeArea>
            </Fonts.Provider>
          </Palette.Provider>
        </Host.Provider>
      );
    }

    mount(Fixture);
  },
);
