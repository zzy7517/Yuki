import { type Layout, Fonts, Palette, SafeArea, Screen } from "../../src/ui";
import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  MessageView,
  ProjectView,
  TimelineSection,
} from "@yuki/client-contracts";
import { palette } from "../../src/components";
import { createAppearancePreferences } from "../../src/app/appearance-preferences";
import type { ChatWidth } from "../../src/pages/settings/appearance";
import { colorScheme, mount, signal, UrlScheme, windowSize } from "nsh";
import { currentWindow } from "nsh/desktop";
import { Workspace } from "../../src/app/workspace";

import {
  AttachmentFiles,
  createAttachmentFiles,
} from "../../src/services/attachment-files";
import { createHost, Host } from "../../src/services/host";
import {
  createPictureMode,
  PictureModes,
} from "../../src/services/picture-mode";

const agent: AgentView = {
  id: "ada",
  name: "Ada",
  instructions: "",
  persona: "Engineer",
  model: "claude-sonnet",
  runtime: "pi",
  thinkingLevel: null,
  machineId: null,
  plugins: [],
  skippedPlugins: [],
  systemRole: null,
  avatarSeed: null,
  avatarSeeds: [],
  home: "",
  homeProjectId: "project",
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
};

const summary: ConversationSummary = {
  id: "group",
  projectId: "project",
  kind: "group",
  name: "eta",
  archived: false,
  stewardId: "ada",
  participants: [
    { agentId: "ada", sessionId: null, lastSeq: 0, status: "idle" },
  ],
  lastSeq: 5,
  readSeq: 5,
  unread: 1,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
};

const base = {
  conversationId: "group",
  status: "done" as const,
  revision: 1,
  thinking: "",
  rootMessageId: null,
  replyToId: null,
  mentions: [] as string[],
  createdAt: 1_732_500_000_000,
  updatedAt: 1_732_500_000_000,
};

const task: BoardTaskView = {
  id: "task-414",
  number: 414,
  title: "Align draft and confirmed task cards with chat content width",
  status: "in_progress",
  createdBy: { kind: "agent", agentId: "ada" },
  assigneeAgentId: "ada",
  conversationId: "group",
  runStatus: "running",
  comments: 0,
  createdAt: 1_732_500_000_000,
  updatedAt: 1_732_500_000_000,
};

const messages: MessageView[] = [
  {
    ...base,
    id: "m1",
    seq: 1,
    kind: "message",
    author: "user",
    agentId: null,
    text: "Check that the draft task card and confirmed task card align with the chat column width.",
    data: {},
  },
  {
    ...base,
    id: "m2",
    seq: 2,
    kind: "message",
    author: "agent",
    agentId: "ada",
    thinking: "Checking chat column layout and horizontal alignment.",
    text: "Here is an agent reply paragraph spanning across the chat content column so both left and right edges can be compared directly against the draft card, the confirmed task card, and the thinking process bar above.",
    data: {},
  },
  {
    ...base,
    id: "m3",
    seq: 3,
    kind: "task_draft",
    author: "agent",
    agentId: "ada",
    text: "Draft task card following appearance chat width",
    data: {
      title: "Draft task card following appearance chat width",
      description:
        "Keep the draft card aligned with the rest of the transcript column.",
      workspace: "worktree",
    },
  },
  {
    ...base,
    id: "m4",
    seq: 4,
    kind: "task_card",
    author: "agent",
    agentId: "ada",
    text: task.title,
    data: {
      taskId: task.id,
      number: task.number,
      title: task.title,
    },
  },
  {
    ...base,
    id: "m5",
    seq: 5,
    kind: "message",
    author: "agent",
    agentId: "ada",
    text: "Another paragraph below both cards to show the left and right edges of body text in the same column.",
    data: {},
  },
];

function Fixture() {
  const parsed = new URL(
    UrlScheme.url() ?? "yuki://fixture?width=standard&theme=light",
  );
  const initialWidth = (parsed.searchParams.get("width") ??
    "standard") as ChatWidth;
  const initialTheme =
    parsed.searchParams.get("theme") === "dark" ? "dark" : "light";
  const { theme, paletteId, changePalette, changeTheme } =
    createAppearancePreferences();
  changeTheme(initialTheme);
  const mode = parsed.searchParams.get("mode");
  if (mode === "fullScreen" || mode === "maximized") {
    currentWindow().setMode(mode);
  }

  const host = createHost();
  const folders = parsed.searchParams.has("folders");
  const project: ProjectView = {
    id: "project",
    name: "Yuki",
    display: "Yuki",
    path: "/dev/Yuki",
    machineId: "local",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
  };
  const projects: ProjectView[] = [
    project,
    { ...project, id: "home", kind: "agent_home", ownerAgentId: "ada" },
    { ...project, id: "archive", archived: true },
  ];
  const chats: ConversationSummary[] = [
    { ...summary, name: "Yuki desktop", lastMessageAt: base.updatedAt },
    { ...summary, id: "theme", name: "Project notes", unread: 2 },
    {
      ...summary,
      id: "review",
      name: "Layout review",
      projectIds: ["project", "home"],
    },
    { ...summary, id: "general", name: "Ada", projectId: "home" },
    { ...summary, id: "archived", name: "Old discussion", archived: true },
  ];
  if (parsed.searchParams.has("routed")) {
    task.dispatch = {
      tier: "simple",
      runtime: "pi",
      model: "pi:small",
      thinkingLevel: "low",
    };
    const draft = messages.find((entry) => entry.kind === "task_draft");
    if (draft) {
      draft.data.dispatch = task.dispatch;
    }
  }
  const timeline: TimelineSection = { messages, hasMore: false, held: [] };
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["artifacts.list"],
    targets: {
      ...state.targets,
      artifacts: { sections: { list: [] }, revisions: {}, version: 0 },
      agents: { sections: { list: [agent] }, revisions: {}, version: 0 },
      ...(folders
        ? {
            projects: {
              sections: { list: projects },
              revisions: {},
              version: 0,
            },
            inbox: { sections: { items: [] }, revisions: {}, version: 0 },
            "conversations.theme": {
              sections: {
                timeline: {
                  ...timeline,
                  messages: messages.slice(0, 2),
                  hasMore: true,
                },
              },
              revisions: {},
              version: 0,
            },
          }
        : {}),
      conversations: {
        sections: {
          // The first chat is the one the workspace opens; another unread one stays closed, so
          // the island (which never counts the open chat) has something to speak for.
          list: folders
            ? chats
            : [summary, { ...summary, id: "island-note", name: "Island note" }],
        },
        revisions: {},
        version: 0,
      },
      tasks: { sections: { list: [task] }, revisions: {}, version: 0 },
      "conversations.group": {
        sections: { timeline },
        revisions: {},
        version: 0,
      },
      providers: { sections: { config: {} }, revisions: {}, version: 0 },
    },
  }));
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>() => undefined as T;

  const chatWidth = signal<ChatWidth>(initialWidth);
  const chatRail = signal(false);
  const fonts = signal({ interface: "", mono: "" });
  const pictureMode = createPictureMode();
  const attachmentFiles = createAttachmentFiles(host);

  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const c = () => palette(colorScheme(), paletteId());

  return (
    <Host.Provider value={host}>
      <PictureModes.Provider value={pictureMode}>
        <AttachmentFiles.Provider value={attachmentFiles}>
          <Palette.Provider value={c}>
            <Fonts.Provider value={fonts}>
              <Screen.Provider value={layout}>
                <SafeArea style={{ backgroundColor: c().canvas }}>
                  <Workspace
                    layout={layout()}
                    theme={theme()}
                    onTheme={changeTheme}
                    paletteId={paletteId()}
                    onPalette={changePalette}
                    chatWidth={chatWidth()}
                    onChatWidth={chatWidth.set}
                    chatRail={chatRail()}
                    onChatRail={chatRail.set}
                    onFonts={fonts.set}
                  />
                </SafeArea>
              </Screen.Provider>
            </Fonts.Provider>
          </Palette.Provider>
        </AttachmentFiles.Provider>
      </PictureModes.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
