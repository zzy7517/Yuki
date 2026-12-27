import { expectPresent } from "../../../../test/expect-present";
import type { ConversationSummary } from "@yuki/client-contracts";
import { mount, signal, View } from "nsh";
import { ChatList } from "../../src/navigation/chat-list";
import { createHost, Host } from "../../src/services/host";

// The desktop sidebar's groups on a Host that answers `conversations.update` as the real one does:
// a new name is refused while another live group of the project has it.

const now = Date.now();
const group = (
  id: string,
  name: string,
  projectId = "p-site",
  /** Who is in it: one member makes it a chat of one, which is the only kind named from content. */
  participants: ConversationSummary["participants"] = [],
): ConversationSummary => ({
  id,
  projectId,
  kind: "group",
  name,
  archived: false,
  stewardId: null,
  participants,
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: now,
  updatedAt: now,
});

function Fixture() {
  const host = createHost();
  const list = <T,>(items: T[]) => ({
    sections: { list: items },
    revisions: {},
    version: 0,
  });
  const groups = () => host.conversations();
  const set = (next: ConversationSummary[]) => {
    host.state.update((state) => ({
      ...state,
      targets: { ...state.targets, conversations: list(next) },
    }));
  };
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["conversations.update", "conversations.regenerateName"],
    targets: { ...state.targets, agents: list([]), projects: list([]) },
  }));
  set([
    group("launch", "Launch"),
    group("pricing", "Pricing page"),
    group("docs", "Docs", "p-docs"),
    // A chat of one: the name it has is its agent's, and can be taken from what was said in it.
    group("solo", "Ada", "p-solo", [
      { agentId: "a-ada", sessionId: null, lastSeq: 0, status: "idle" },
    ]),
  ]);
  host.call = (async (
    target: string,
    action: string,
    args: { conversationId: string; name?: string; archived?: boolean },
  ) => {
    if (target !== "conversations" || action === "regenerateName") {
      if (target !== "conversations") {
        return {};
      }
      const current = expectPresent(
        groups().find(
          (item) =>
            item.id === (args as { conversationId: string }).conversationId,
        ),
      );
      const next = { ...current, name: "Named from the chat" };
      set(groups().map((item) => (item.id === current.id ? next : item)));
      return { conversation: next };
    }
    if (action !== "update") {
      return {};
    }
    const current = expectPresent(
      groups().find((item) => item.id === args.conversationId),
    );
    const name = args.name?.trim();
    if (
      name !== undefined &&
      groups().some(
        (item) =>
          item.id !== current.id &&
          item.projectId === current.projectId &&
          !item.archived &&
          item.name === name,
      )
    ) {
      throw new Error(`a group named "${name}" already exists in this project`);
    }
    const next = {
      ...current,
      name: name ?? current.name,
      archived: args.archived ?? current.archived,
    };
    set(groups().map((item) => (item.id === current.id ? next : item)));
    return { conversation: next };
  }) as typeof host.call;
  const selected = signal("launch");
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1, width: 320 }}>
        <ChatList
          layout="desktop"
          selected={selected()}
          onConversation={selected.set}
          onCreate={noop}
          onArchived={noop}
          onPalette={noop}
        />
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
