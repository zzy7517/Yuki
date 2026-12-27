import type { BoardTaskView } from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { Tasks } from "../../src/pages/tasks/tasks";
import { createHost, Host } from "../../src/services/host";

// The Tasks page on a phone, with a task on the board (so the empty state's "New task" is not the
// way in): the header has a "+" that makes a task, as the desktop's button does; with "cant" in the
// URL the host cannot make one there (a project on an SSH host, a host without the op), and the
// "+" is disabled and says the same as the desktop's button.
const now = Date.now();
const variant = UrlScheme.url() ?? "";

const task = {
  id: "t1",
  number: 1,
  title: "Write the notes",
  status: "todo",
  conversationId: null,
  createdBy: { kind: "user" },
  assigneeAgentId: "ada",
  runStatus: null,
  comments: 0,
  createdAt: now - 60_000,
  updatedAt: now - 60_000,
} as unknown as BoardTaskView;

function Fixture() {
  const host = createHost();
  const made = signal(0);
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      tasks: {
        version: 1,
        revisions: {},
        sections: { list: [task], archived: [] },
      },
    },
  }));
  host.call = async <T,>() => undefined as T;
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{`made ${made()}`}</Text>
        <Tasks
          layout="phone"
          onOpen={() => {}}
          canCreate={!variant.includes("cant")}
          onCreate={() => {
            made.update((count) => count + 1);
          }}
        />
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
