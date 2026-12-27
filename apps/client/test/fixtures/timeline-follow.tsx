import { Button } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type {
  ConversationSummary,
  MessageView,
  TimelineSection,
  TranscriptSection,
  ViewCore,
  ViewMessageRow,
} from "@yuki/client-contracts";
import { cleanup, mount, View } from "nsh";

import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

// A conversation long enough to scroll past a screen, and what can arrive while the reader is in
// it: its last reply growing (a reply streaming), or an older row above (what came before being
// loaded). DESIGN §12: at the end the list follows the growth, higher up it keeps the reader where
// they are, and once the end is a screen away it offers the way back.

const summary: ConversationSummary = {
  id: "group",
  projectId: "project",
  kind: "group",
  name: "Website redesign",
  archived: false,
  stewardId: "Ada",
  participants: [
    { agentId: "Ada", sessionId: "session-ada", lastSeq: 0, status: "idle" },
  ],
  lastSeq: 40,
  readSeq: 40,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
};

const paragraph = (word: string) =>
  Array.from({ length: 12 }, (_, i) => `${word} line ${i + 1}`).join("\n");

const message = (
  seq: number,
  author: MessageView["author"],
  text: string,
  extra: Partial<MessageView> = {},
): MessageView => ({
  id: `m${seq}`,
  conversationId: "group",
  seq,
  kind: "message",
  author,
  status: "done",
  revision: 1,
  agentId: author === "agent" ? "Ada" : null,
  text,
  thinking: "",
  rootMessageId: null,
  replyToId: null,
  mentions: [],
  createdAt: 0,
  updatedAt: 0,
  data: {},
  ...extra,
});

/** Forty turns, each a heading and a dozen lines: well past a screen. */
const turns = (): MessageView[] =>
  Array.from({ length: 40 }, (_, i) =>
    message(
      i + 1,
      i % 2 ? "agent" : "user",
      `Turn ${i + 1}\n\n${paragraph("Turn")}`,
    ),
  );

function Fixture() {
  const host = createHost();
  host.state.update((s) => ({
    ...s,
    status: "open",
    targets: {
      ...s.targets,
      conversations: {
        sections: { list: [summary] },
        revisions: {},
        version: 0,
      },
      inbox: {
        sections: { list: [], approvals: { tools: [] } },
        revisions: {},
        version: 0,
      },
      "conversations.group": {
        sections: {
          members: [
            {
              agentId: "Ada",
              sessionId: "session-ada",
              lastSeq: 0,
              status: "idle",
            },
          ],
          timeline: {
            messages: turns(),
            hasMore: false,
            held: [],
          } as TimelineSection,
        },
        revisions: {},
        version: 0,
      },
      "sessions.session-ada": {
        sections: {
          transcript: { messages: [] } as TranscriptSection,
          core: { running: false } as ViewCore,
        },
        revisions: {},
        version: 0,
      },
    },
  }));
  host.address.set({ origin: "http://example.invalid" });
  const timeline = () =>
    expectPresent(host.state().targets["conversations.group"]).sections
      .timeline as TimelineSection;
  const put = (tl: TimelineSection) => {
    host.state.update((s) => ({
      ...s,
      targets: {
        ...s.targets,
        "conversations.group": {
          ...expectPresent(s.targets["conversations.group"]),
          sections: {
            ...expectPresent(s.targets["conversations.group"]).sections,
            timeline: tl,
          },
        },
      },
    }));
  };
  const putSession = (
    rows: ViewMessageRow[],
    streaming?: ViewCore["streaming"],
  ) => {
    host.state.update((s) => ({
      ...s,
      targets: {
        ...s.targets,
        "sessions.session-ada": {
          sections: {
            transcript: { messages: rows } as TranscriptSection,
            core: { running: true, streaming } as ViewCore,
          },
          revisions: {},
          version: 0,
        },
      },
    }));
  };
  let seq = 40;
  let sessionSeq = 1;
  let sessionRows: ViewMessageRow[] = [];
  let noteNum = 0;
  let thoughtNum = 0;
  const thoughtTimestamp = 1_700_000_000_000;
  const pendingTimers: ReturnType<typeof setTimeout>[] = [];
  cleanup(() => {
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
  });
  const startWorkingReply = (userMessage?: MessageView) => {
    const runFrom = sessionSeq;
    sessionSeq++;
    sessionRows = [
      {
        seq: sessionSeq,
        entryId: `u-${sessionSeq}`,
        at: thoughtTimestamp - 1000,
        message: {
          role: "user",
          content: "briefing",
          timestamp: thoughtTimestamp - 1000,
        },
      },
    ];
    putSession(sessionRows);
    seq++;
    const reply = message(seq, "agent", "", {
      status: "working",
      replyToId: userMessage?.id ?? null,
      data: { runFrom },
    });
    const current = timeline();
    put({
      ...current,
      messages: [
        ...current.messages,
        ...(userMessage ? [userMessage] : []),
        reply,
      ],
    });
  };
  const originalCall = host.call.bind(host);
  host.call = (async (
    domain: string,
    op: string,
    params: Record<string, unknown>,
  ) => {
    if (domain === "conversations" && op === "send") {
      seq++;
      const userMessage = message(seq, "user", String(params.text ?? ""), {
        id: String(params.clientId ?? `m${seq}`),
      });
      const timer = setTimeout(() => {
        startWorkingReply(userMessage);
      }, 20);
      pendingTimers.push(timer);
      return { message: userMessage };
    }
    return originalCall(domain as never, op as never, params as never);
  }) as typeof host.call;
  let grown = 0;
  let older = 0;
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row" }}>
          <Button
            label="Grow last"
            onPress={() => {
              const current = timeline();
              const last = expectPresent(
                current.messages[current.messages.length - 1],
              );
              grown++;
              put({
                ...current,
                messages: [
                  ...current.messages.slice(0, -1),
                  {
                    ...last,
                    text: `${last.text}\n\nMore ${grown}\n\n${paragraph("More")}`,
                    revision: last.revision + 1,
                  },
                ],
              });
            }}
          />
          <Button
            label="Older"
            onPress={() => {
              const current = timeline();
              older++;
              put({
                ...current,
                messages: [
                  message(
                    -older,
                    "user",
                    `Older ${older}\n\n${paragraph("Older")}`,
                  ),
                  ...current.messages,
                ],
              });
            }}
          />
          <Button
            label="Start thinking"
            onPress={() => {
              startWorkingReply();
            }}
          />
          <Button
            label="Thinking step"
            onPress={() => {
              noteNum++;
              sessionSeq++;
              const ts = thoughtTimestamp + noteNum * 100;
              sessionRows = [
                ...sessionRows,
                {
                  seq: sessionSeq,
                  entryId: `a-${sessionSeq}`,
                  at: ts,
                  message: {
                    role: "assistant",
                    timestamp: ts,
                    content: [
                      {
                        type: "thinking",
                        thinking: `Thought ${noteNum}\n${paragraph("Think")}`,
                      },
                      {
                        type: "text",
                        text: `Thinking note ${noteNum}\n\n${paragraph("Note")}`,
                      },
                      {
                        type: "toolCall",
                        id: `tc-${noteNum}`,
                        name: "Bash",
                        arguments: { command: `echo ${noteNum}` },
                      },
                    ],
                  } as never,
                },
              ];
              putSession(sessionRows);
            }}
          />
          <Button
            label="Stream thought"
            onPress={() => {
              thoughtNum++;
              putSession(sessionRows, {
                role: "assistant",
                timestamp: thoughtTimestamp + 50_000,
                content: [
                  {
                    type: "thinking",
                    thinking: Array.from(
                      { length: thoughtNum },
                      (_, i) =>
                        `Thought chunk ${i + 1}\n${paragraph("Detail")}`,
                    ).join("\n\n"),
                  },
                ],
              } as never);
            }}
          />
        </View>
        <Conversation
          id="group"
          layout="desktop"
          onTask={() => {}}
          onRelatedTask={() => {}}
          onAccessLost={() => {}}
          onCloseTask={() => {}}
        />
      </View>
    </Host.Provider>
  );
}

mount(Fixture);
