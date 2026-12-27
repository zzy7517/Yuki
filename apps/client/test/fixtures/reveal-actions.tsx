import { Button, Label } from "../../src/ui";
import type { MessageView } from "@yuki/client-contracts";
import { mount, signal, Text, View, windowSize } from "nsh";

import { Message } from "../../src/pages/chat/message";
import { createHost, Host } from "../../src/services/host";

// The style test selects a local time on a date well before today and yesterday.
const at = new Date(2020, 10, 21, 9, 30).getTime();

const reply = (): MessageView => ({
  id: "ada-1",
  conversationId: "group",
  seq: 2,
  kind: "message",
  author: "agent",
  agentId: "ada",
  text: "The baseUrl is missing /v1.",
  thinking: "",
  status: "done",
  revision: 1,
  mentions: [],
  rootMessageId: "m1",
  replyToId: "m1",
  data: {
    runFrom: 0,
    activity: [
      {
        id: "t1",
        name: "read",
        input: { path: "config.json" },
        output: "baseUrl",
        status: "completed",
      },
    ],
    process: [
      { type: "thinking", text: "Look at the provider config." },
      { type: "tool", id: "t1" },
      { type: "text", text: "The baseUrl is missing /v1." },
    ],
  },
  createdAt: at,
  updatedAt: at + 60_000,
});

const ask = (): MessageView => ({
  id: "m1",
  conversationId: "group",
  seq: 1,
  kind: "message",
  author: "user",
  agentId: null,
  text: "Why does the model return 401?",
  thinking: "",
  status: "done",
  revision: 1,
  mentions: ["ada"],
  rootMessageId: null,
  replyToId: null,
  data: { woke: ["ada"] },
  createdAt: at,
  updatedAt: at,
});

/**
 * A user's message and Ada's reply under it, each with its actions, and a button outside both.
 * `canInsert` says the reply under the user's message is at work, so a message can be inserted
 * into its turn.
 */
function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "ada", name: "Ada" }] },
      },
    },
  }));
  const retried = signal(0);
  const phone = windowSize().width < 600;
  return (
    <Host.Provider value={host}>
      <View style={{ padding: 16 }}>
        <Message
          item={ask()}
          additions={[]}
          canInsert
          onInsert={() => {}}
          phone={phone}
          members={[]}
          onWidgetDraft={() => {}}
          onTask={() => {}}
          onReadDraft={() => {}}
          registerAction={() => () => {}}
        />
        <Message
          item={reply()}
          additions={[]}
          canInsert={false}
          onInsert={() => {}}
          phone={phone}
          members={[
            { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
          ]}
          onWidgetDraft={() => {}}
          onTask={() => {}}
          onRetry={() => {
            retried.update((n) => n + 1);
          }}
          onReadDraft={() => {}}
          registerAction={() => () => {}}
        />
        <Button label="Outside" onPress={() => {}} />
        <Label>{`Retried: ${retried()}`}</Label>
        <Text>outside the rows</Text>
      </View>
    </Host.Provider>
  );
}
mount(Fixture);
