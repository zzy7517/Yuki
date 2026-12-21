import type {
  ConversationSummary,
  MessageView,
  TimelineSection,
} from "@yuki/client-contracts";
import { mount, View } from "nsh";
import { Button } from "../../src/components";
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
    { agentId: "Ada", sessionId: null, lastSeq: 0, status: "idle" },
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
          timeline: {
            messages: turns(),
            hasMore: false,
            held: [],
          } as TimelineSection,
        },
        revisions: {},
        version: 0,
      },
    },
  }));
  host.address.set({ origin: "http://example.invalid" });
  const timeline = () =>
    host.state().targets["conversations.group"]!.sections
      .timeline as TimelineSection;
  const put = (tl: TimelineSection) =>
    host.state.update((s) => ({
      ...s,
      targets: {
        ...s.targets,
        "conversations.group": {
          sections: { timeline: tl },
          revisions: {},
          version: 0,
        },
      },
    }));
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
              const last = current.messages[current.messages.length - 1]!;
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
