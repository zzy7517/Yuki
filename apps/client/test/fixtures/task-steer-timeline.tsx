import { Button } from "../../src/ui";
import type {
  AgentMessage,
  AgentView,
  AttachmentView,
  MemberView,
  MessageView,
  TimelineSection,
  TranscriptSection,
  ViewMessageRow,
} from "@yuki/client-contracts";
import { mount, signal, UrlScheme, View, windowSize } from "nsh";

import { ConversationTimeline } from "../../src/pages/chat/conversation-timeline";
import { indexInserts } from "../../src/pages/chat/insert-message";
import { createHost, Host } from "../../src/services/host";
import { PictureModes } from "../../src/services/picture-mode";

export const IMG_1 = "7a0d3f0e-0000-4000-8000-000000000011";
export const IMG_2 = "7a0d3f0e-0000-4000-8000-000000000012";
export const IMG_MIX = "7a0d3f0e-0000-4000-8000-000000000013";

const WORKER = "cursor-devbox";
const LEADER = "xiaowan";
const CHAT = "task-96-chat";
const SESSION = "session-96";

const at = (minute: number) => Date.UTC(2026, 10, 24, 13, minute);

const imageAttachment = (
  id: string,
  name: string,
  size: number,
): AttachmentView => ({
  id,
  name,
  contentType: "image/png",
  size,
});

const baseMsg = (
  seq: number,
  id: string,
  fields: Partial<MessageView>,
): MessageView => ({
  id,
  conversationId: CHAT,
  seq,
  kind: "message",
  author: "user",
  agentId: null,
  text: "",
  thinking: "",
  status: "done",
  revision: 1,
  mentions: [],
  rootMessageId: id,
  replyToId: null,
  data: {},
  createdAt: at(40),
  updatedAt: at(40),
  ...fields,
});

const toolCallRow = (
  seq: number,
  id: string,
  name: string,
  path: string,
): ViewMessageRow[] => [
  {
    seq,
    entryId: `e-${seq}`,
    at: at(40) + seq * 1000,
    message: {
      role: "assistant",
      timestamp: at(40) + seq * 1000,
      content: [{ type: "toolCall", id, name, arguments: { path } }],
    } as unknown as AgentMessage,
  },
  {
    seq: seq + 1,
    entryId: `e-${seq + 1}`,
    at: at(40) + (seq + 1) * 1000,
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      isError: false,
      timestamp: at(40) + (seq + 1) * 1000,
      content: [{ type: "text", text: "ok" }],
    },
  },
];

const userSteerRow = (seq: number, text: string): ViewMessageRow => ({
  seq,
  entryId: `steer-${seq}`,
  at: at(40) + seq * 1000,
  message: {
    role: "user",
    content: text,
    timestamp: at(40) + seq * 1000,
  },
});

const INITIAL_USER = baseMsg(1, "u1", {
  text: "Fix task #96 sidebar navigation",
  createdAt: at(40),
  updatedAt: at(40),
});

const WORKING_REPLY = baseMsg(2, "r1", {
  author: "agent",
  agentId: WORKER,
  status: "working",
  replyToId: "u1",
  rootMessageId: "u1",
  data: { taskRunId: "run-96", runFrom: 1 },
  createdAt: at(40),
  updatedAt: at(57),
});

const LEADER_MSG = baseMsg(3, "l1", {
  author: "agent",
  agentId: LEADER,
  status: "done",
  rootMessageId: "l1",
  replyToId: null,
  text: "Leader follow-up scope from 21:46",
  data: { joined: [WORKER], woke: [] },
  createdAt: at(46),
  updatedAt: at(46),
});

const LEGACY_LEADER_MSG: MessageView = {
  ...LEADER_MSG,
  data: {},
};

const USER_TEXT_1 = baseMsg(4, "u2", {
  text: "First inserted text",
  data: { joined: [WORKER], woke: [] },
  createdAt: at(57),
  updatedAt: at(57),
});

const USER_PURE_IMAGE = baseMsg(5, "u3", {
  text: "",
  data: {
    attachments: [
      imageAttachment(IMG_1, "sidebar-1.png", 2048),
      imageAttachment(IMG_2, "sidebar-2.png", 3072),
    ],
    joined: [WORKER],
    woke: [],
  },
  createdAt: at(57),
  updatedAt: at(57),
});

const USER_MIXED_IMAGE = baseMsg(6, "u4", {
  text: "Check this third screenshot",
  data: {
    attachments: [imageAttachment(IMG_MIX, "sidebar-3.png", 4096)],
    joined: [WORKER],
    woke: [],
  },
  createdAt: at(57),
  updatedAt: at(57),
});

const FINISHED_REPLY = baseMsg(2, "r1", {
  author: "agent",
  agentId: WORKER,
  status: "done",
  replyToId: "u1",
  rootMessageId: "u1",
  text: "All sidebar updates are complete.",
  data: {
    taskRunId: "run-96",
    activity: [
      {
        id: "c1",
        name: "read_file",
        input: { path: "a.ts" },
        status: "completed",
      },
      {
        id: "c2",
        name: "read_file",
        input: { path: "b.ts" },
        status: "completed",
      },
      {
        id: "c3",
        name: "read_file",
        input: { path: "c.ts" },
        status: "completed",
      },
      {
        id: "c4",
        name: "read_file",
        input: { path: "d.ts" },
        status: "completed",
      },
      {
        id: "c5",
        name: "read_file",
        input: { path: "e.ts" },
        status: "completed",
      },
    ],
    process: [
      { type: "tool", id: "c1" },
      { type: "steer" },
      { type: "tool", id: "c2" },
      { type: "steer" },
      { type: "tool", id: "c3" },
      { type: "steer" },
      { type: "tool", id: "c4" },
      { type: "steer" },
      { type: "tool", id: "c5" },
    ],
  },
  createdAt: at(40),
  updatedAt: at(59),
});

const agents = [
  {
    id: WORKER,
    name: "cursor devbox",
    runtime: "cursor",
    model: null,
    status: "idle",
  },
  {
    id: LEADER,
    name: "Xiaowan",
    runtime: "claude",
    model: null,
    status: "idle",
  },
] as unknown as AgentView[];

const members: MemberView[] = [
  {
    agentId: WORKER,
    sessionId: SESSION,
    status: "working",
    activeReplyId: "r1",
    lastSeq: 1,
  },
];

function scenarioOf(): string {
  return (UrlScheme.url()?.replace(/^yuki:\/\/fixture\//u, "") ?? "") || "live";
}

function Fixture() {
  const scenario = scenarioOf();
  const host = createHost();
  host.address.set({ origin: "http://example.invalid", token: "secret" });
  const initialMessages =
    scenario === "reopen"
      ? [
          INITIAL_USER,
          FINISHED_REPLY,
          LEADER_MSG,
          USER_TEXT_1,
          USER_PURE_IMAGE,
          USER_MIXED_IMAGE,
        ]
      : scenario === "reopen-legacy"
        ? [
            INITIAL_USER,
            FINISHED_REPLY,
            LEGACY_LEADER_MSG,
            USER_TEXT_1,
            USER_PURE_IMAGE,
            USER_MIXED_IMAGE,
          ]
        : scenario === "failed-image"
          ? [INITIAL_USER, WORKING_REPLY, USER_PURE_IMAGE]
          : [INITIAL_USER, WORKING_REPLY];

  const initialTranscript: ViewMessageRow[] =
    scenario === "reopen" || scenario === "reopen-legacy"
      ? []
      : scenario === "failed-image"
        ? [
            userSteerRow(1, "briefing"),
            ...toolCallRow(2, "c1", "read_file", "a.ts"),
            userSteerRow(4, "image steer"),
            ...toolCallRow(5, "c2", "read_file", "b.ts"),
          ]
        : [
            userSteerRow(1, "briefing"),
            ...toolCallRow(2, "c1", "read_file", "a.ts"),
          ];

  const messages = signal<MessageView[]>(initialMessages);
  const transcriptRows = signal<ViewMessageRow[]>(initialTranscript);
  const pictureMode = signal<"compact" | "expanded">(
    scenario === "expanded" ? "expanded" : "compact",
  );

  const syncHost = () => {
    const timeline: TimelineSection = {
      messages: messages(),
      hasMore: false,
      held: [],
    };
    const transcript: TranscriptSection = {
      messages: transcriptRows(),
    };
    host.state.update((state) => ({
      ...state,
      status: "open",
      targets: {
        ...state.targets,
        ...(scenario === "profile"
          ? {
              conversations: {
                sections: {
                  globalLeader: { conversationId: "home", agentId: WORKER },
                  leaderProfile: { name: "Luna", avatarSeed: "" },
                },
                revisions: {},
                version: 1,
              },
            }
          : {}),
        agents: {
          sections: { list: agents },
          revisions: {},
          version: 1,
        },
        [`conversations.${CHAT}`]: {
          sections: { timeline, members },
          revisions: {},
          version: 1,
        },
        [`sessions.${SESSION}`]: {
          sections: {
            transcript,
            core: { running: messages().some((m) => m.status === "working") },
          },
          revisions: {},
          version: 1,
        },
      },
    }));
  };
  syncHost();

  const indexed = () => indexInserts(messages());

  function addLeaderSteer() {
    const steer =
      scenario === "profile"
        ? {
            ...LEADER_MSG,
            agentId: WORKER,
            data: { ...LEADER_MSG.data, taskRole: "leader" },
          }
        : LEADER_MSG;
    messages.set([...messages(), steer]);
    transcriptRows.set([
      ...transcriptRows(),
      userSteerRow(4, LEADER_MSG.text),
      ...toolCallRow(5, "c2", "read_file", "b.ts"),
    ]);
    syncHost();
  }

  function addUserSteers() {
    messages.set([
      ...messages(),
      USER_TEXT_1,
      USER_PURE_IMAGE,
      USER_MIXED_IMAGE,
    ]);
    syncHost();
  }

  function syncUserTranscript() {
    transcriptRows.set([
      ...transcriptRows(),
      userSteerRow(7, USER_TEXT_1.text),
      ...toolCallRow(8, "c3", "read_file", "c.ts"),
      userSteerRow(10, "[images]"),
      ...toolCallRow(11, "c4", "read_file", "d.ts"),
      userSteerRow(13, USER_MIXED_IMAGE.text),
      ...toolCallRow(14, "c5", "read_file", "e.ts"),
    ]);
    syncHost();
  }

  function streamMore() {
    transcriptRows.set([
      ...transcriptRows(),
      ...toolCallRow(16, "c6", "read_file", "f.ts"),
    ]);
    syncHost();
  }

  function finishRun() {
    messages.set(messages().map((m) => (m.id === "r1" ? FINISHED_REPLY : m)));
    // Clear live session transcript so "View all" exercises savedLog fallback too.
    transcriptRows.set([]);
    syncHost();
  }

  return (
    <Host.Provider value={host}>
      <PictureModes.Provider
        value={{
          mode: pictureMode,
          set: (next) => {
            pictureMode.set(next);
          },
        }}
      >
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", gap: 4, padding: 4 }}>
            <Button label="Leader steer" onPress={addLeaderSteer} />
            <Button label="User steers" onPress={addUserSteers} />
            <Button label="Sync transcript" onPress={syncUserTranscript} />
            <Button label="Stream more" onPress={streamMore} />
            <Button label="Finish run" onPress={finishRun} />
            <Button
              label="Toggle mode"
              onPress={() => {
                pictureMode.set(
                  pictureMode() === "compact" ? "expanded" : "compact",
                );
              }}
            />
          </View>
          <View testID="timeline-root" style={{ flex: 1 }}>
            <ConversationTimeline
              title="Task #96"
              accessible={true}
              onAccessLost={() => {}}
              messages={indexed()}
              members={members}
              target={`conversations.${CHAT}`}
              loaded={true}
              noCachedMessages={false}
              phone={windowSize().width < 600}
              insert={{
                open: () => {},
                close: () => {},
                panel: () => <View />,
              }}
              onTask={() => {}}
              onWidgetDraft={() => {}}
              onQuote={() => {}}
            />
          </View>
        </View>
      </PictureModes.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
