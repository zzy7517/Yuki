import { Screen } from "../../src/ui";
import { mount, signal, View } from "nsh";

import { ChatList } from "../../src/navigation/chat-list";
import { createHost, Host } from "../../src/services/host";
import { answerArchives, list, threeGroups } from "./group-sort-groups";

// The same three groups in the phone's list, whose "Groups" heading carries the sort control too.

function Fixture() {
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["conversations.update"],
    targets: {
      ...state.targets,
      agents: list([]),
      projects: list([]),
      conversations: list(threeGroups()),
    },
  }));
  answerArchives(host);
  const selected = signal("launch");
  const noop = () => {};
  return (
    <Screen.Provider value={() => "phone"}>
      <Host.Provider value={host}>
        <View style={{ flex: 1 }}>
          <ChatList
            layout="phone"
            selected={selected()}
            onConversation={selected.set}
            onCreate={noop}
            onArchived={noop}
            onPalette={noop}
          />
        </View>
      </Host.Provider>
    </Screen.Provider>
  );
}

mount(() => <Fixture />);
