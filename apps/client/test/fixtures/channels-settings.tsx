import type { ChannelView, ConversationSummary } from "@yuki/client-contracts";
import { mount, signal, Text, View, windowSize } from "nsh";
import { Button } from "../../src/components";
import { ChannelsSettings } from "../../src/pages/settings/channels/channels";
import { createHost, Host } from "../../src/services/host";

const group = {
  id: "grp-1",
  projectId: "proj-1",
  kind: "group",
  name: "Design",
  archived: false,
  stewardId: null,
  participants: [],
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 1,
  updatedAt: 1,
} as unknown as ConversationSummary;

const desk: ChannelView = {
  id: "ch-1",
  platform: "slack",
  name: "Desk",
  conversationId: "grp-1",
  allowedSenders: ["U1"],
  mirror: true,
  enabled: true,
  tokenSet: true,
  status: "connecting",
  lastMessageAt: null,
  lastError: null,
  droppedCount: 2,
  createdAt: 1,
  updatedAt: 1,
};

function Fixture() {
  const host = createHost();
  const row = signal(desk);
  const calls = signal<string[]>([]);
  const publish = (next: ChannelView) => {
    row.set(next);
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "channels.add",
        "channels.update",
        "channels.remove",
        "channels.setEnabled",
      ],
      targets: {
        ...state.targets,
        channels: {
          version: 1,
          revisions: {},
          sections: { list: [next] },
        },
        conversations: {
          version: 1,
          revisions: {},
          sections: { list: [group] },
        },
      },
    }));
  };
  publish(desk);
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((log) => [
      ...log,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    return undefined as T;
  };
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{`Calls: ${calls().join(" | ")}`}</Text>
        <Button
          label="Mark connected"
          onPress={() =>
            publish({ ...row(), status: "connected", droppedCount: 3 })
          }
        />
        <ChannelsSettings phone={windowSize().width < 600} onBack={() => {}} />
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
