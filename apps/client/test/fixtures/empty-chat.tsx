import { Button } from "../../src/ui";
import type { ConversationSummary, MemberView } from "@yuki/client-contracts";

import { mount, signal, View, windowSize } from "nsh";
import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

// An open chat of one member and no messages. "Land a message" writes the first row, which is
// what takes the switch line away.
function Fixture() {
  const host = createHost();
  const memberId = signal("ada");
  const landed = signal(false);
  const members = (): MemberView[] => [
    { agentId: memberId(), sessionId: null, lastSeq: 0, status: "idle" },
  ];
  const summary = (): ConversationSummary =>
    ({
      id: "chat",
      projectId: "home-ada",
      kind: "group",
      name: "Ada",
      archived: false,
      stewardId: memberId(),
      participants: members(),
      lastSeq: landed() ? 1 : 0,
      readSeq: 0,
      unread: 0,
      preview: "",
      lastMessageAt: null,
      createdAt: 0,
      updatedAt: 0,
    }) as ConversationSummary;

  const sync = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: ["conversations.create", "conversations.setSteward"],
      targets: {
        ...state.targets,
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              { id: "ada", name: "Ada", machineId: "local" },
              { id: "ben", name: "Ben", machineId: "local" },
            ],
          },
        },
        projects: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "home-ada",
                machineId: "local",
                path: "/home/ada",
                display: "~/.yuki/agents/ada",
                name: "Ada",
                kind: "agent_home",
                ownerAgentId: "ada",
                archived: false,
                createdAt: 0,
                updatedAt: 0,
              },
            ],
          },
        },
        conversations: {
          version: 1,
          revisions: {},
          sections: { list: [summary()] },
        },
        "conversations.chat": {
          version: 1,
          revisions: {},
          sections: {
            info: {
              id: "chat",
              projectId: "home-ada",
              kind: "group",
              name: "Ada",
              stewardId: memberId(),
              archived: false,
              createdAt: 0,
              updatedAt: 0,
            },
            members: members(),
            timeline: {
              messages: landed()
                ? [
                    {
                      id: "m1",
                      conversationId: "chat",
                      seq: 1,
                      kind: "message",
                      author: "user",
                      status: "done",
                      revision: 1,
                      agentId: null,
                      text: "Hello",
                      thinking: "",
                      rootMessageId: null,
                      replyToId: null,
                      mentions: [],
                      createdAt: 0,
                      updatedAt: 0,
                      data: {},
                    },
                  ]
                : [],
              hasMore: false,
              held: [],
            },
          },
        },
      },
    }));
  };
  sync();
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>(target: string, action: string, payload?: unknown) => {
    if (target === "conversations" && action === "setSteward") {
      const next = (payload as { agentId: string | null }).agentId;
      if (next !== null && next !== "") {
        memberId.set(next);
      }
      sync();
    }
    return {} as T;
  };
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Button
          label="Land a message"
          onPress={() => {
            landed.set(true);
            sync();
          }}
        />
        <Conversation
          id="chat"
          layout={windowSize().width < 600 ? "phone" : "desktop"}
          onTask={noop}
          onRelatedTask={noop}
          onAccessLost={noop}
          onCloseTask={noop}
        />
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
