import { Button, Label } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type {
  ConversationSummary,
  MessageView,
  TimelineSection,
} from "@yuki/client-contracts";
import { mount, signal, Storage, View } from "nsh";

import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

function message(seq: number, text: string): MessageView {
  return {
    id: `m${seq}`,
    conversationId: "group",
    seq,
    kind: "message",
    author: seq === 1 ? "user" : "agent",
    status: "done",
    revision: 1,
    agentId: seq === 1 ? null : "Ada",
    text,
    thinking: "",
    rootMessageId: seq === 1 ? null : "m1",
    replyToId: seq === 1 ? null : "m1",
    mentions: [],
    createdAt: 0,
    updatedAt: 0,
    data: {},
  };
}

const summary = signal<ConversationSummary>({
  id: "group",
  projectId: "project",
  kind: "group",
  name: "Website redesign",
  archived: false,
  stewardId: "Ada",
  participants: [
    { agentId: "Ada", sessionId: null, lastSeq: 0, status: "idle" },
  ],
  lastSeq: 2,
  readSeq: 1,
  unread: 1,
  preview: "Hello",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
});

function seed(tall: boolean): MessageView[] {
  const count = tall ? 28 : 2;
  const rows: MessageView[] = [message(1, "ping")];
  for (let seq = 2; seq < count; seq++) {
    rows.push(message(seq, `Earlier ${seq}`));
  }
  rows.push(message(count, "Hello from Ada"));
  return rows;
}

function publish(
  host: ReturnType<typeof createHost>,
  timeline: TimelineSection,
) {
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      conversations: {
        sections: { list: [summary()] },
        revisions: {},
        version: 0,
      },
      "conversations.group": {
        sections: { timeline },
        revisions: {},
        version: 0,
      },
    },
  }));
}

function Fixture(props: { tall: boolean }) {
  const host = createHost();
  const marked = signal(0);
  const messages = signal<MessageView[]>(seed(props.tall));
  summary.set({
    ...summary(),
    lastSeq: messages().length,
    unread: 1,
    readSeq: 1,
  });
  host.address.set({ origin: "http://example.invalid" });
  publish(host, { messages: messages(), hasMore: false, held: [] });
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    if (target === "conversations" && action === "read") {
      const seq = (args as { seq?: number }).seq ?? 0;
      marked.set(seq);
      summary.update((row) => ({ ...row, readSeq: seq, unread: 0 }));
      publish(host, {
        messages: messages(),
        hasMore: false,
        held: [],
      });
      return undefined as T;
    }
    return undefined as T;
  };
  function arrive() {
    const seq = expectPresent(messages().at(-1)).seq + 1;
    const next = message(seq, `Reply ${seq}`);
    messages.update((list) => [...list, next]);
    summary.update((row) => ({
      ...row,
      lastSeq: seq,
      unread: row.unread + 1,
      preview: next.text,
    }));
    publish(host, { messages: messages(), hasMore: false, held: [] });
  }
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <View testID="marked">
          <Label>{String(marked())}</Label>
        </View>
        <Button label="Arrive" onPress={arrive} />
        <Conversation
          id="group"
          layout="desktop"
          onTask={noop}
          onRelatedTask={noop}
          onAccessLost={noop}
          onCloseTask={noop}
        />
      </View>
    </Host.Provider>
  );
}

void Storage.getItem("tall").then((tall) =>
  mount(() => <Fixture tall={tall === "1"} />),
);
