import type { BoardTaskView } from "@yuki/client-contracts";
import { mount, View } from "nsh";
import { Tasks } from "../../src/pages/tasks/tasks";
import { createHost, Host } from "../../src/services/host";

// The Tasks page over tasks in progress whose runs ended differently: one running, one stopped,
// one failed, one completed without a word, and one on a host that says nothing of its run.
const now = Date.now();

type Change = Partial<BoardTaskView> & {
  runStatus?: BoardTaskView["runStatus"];
};

const task = (number: number, title: string, change: Change = {}) =>
  ({
    id: `t${number}`,
    number,
    title,
    status: "in_progress",
    conversationId: null,
    createdBy: { kind: "user" },
    assigneeAgentId: "ada",
    runStatus: null,
    comments: 0,
    createdAt: now - 60 * 60_000,
    updatedAt: now - 60_000,
    ...change,
  }) as unknown as BoardTaskView;

const tasks = [
  task(8, "Never ran"),
  task(1, "Runs now", { runStatus: "running", runStartedAt: now - 60_000 }),
  task(2, "Stopped mid-way", {
    runStatus: "interrupted",
    runStartedAt: now - 10 * 60_000,
  }),
  task(3, "Failed outright", {
    runStatus: "failed",
    runStartedAt: now - 10 * 60_000,
  }),
  task(4, "Done without a word", {
    runStatus: "completed",
    runStartedAt: now - 10 * 60_000,
  }),
  // A host from before `runStatus`: the field itself is missing.
  (({ runStatus: _gone, ...rest }) => rest)(
    task(5, "On an old host", { runStartedAt: now - 60_000 }),
  ) as BoardTaskView,
  // Queued: for a reason the row does not say, and for its machine, which is away.
  task(6, "Waits its turn", { runStatus: "queued" }),
  {
    ...task(7, "Waits for lab", {
      runStatus: "queued",
      assigneeAgentId: "lab-claude",
    }),
    queueReason: "machine_offline",
  } as unknown as BoardTaskView,
];

function Fixture() {
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      machines: {
        version: 1,
        revisions: {},
        sections: {
          list: [{ id: "m-lab", name: "lab", kind: "ssh" }],
        },
      },
      agents: {
        version: 1,
        revisions: {},
        sections: {
          list: [{ id: "lab-claude", name: "LabClaude", machineId: "m-lab" }],
        },
      },
      tasks: {
        version: 1,
        revisions: {},
        sections: { list: tasks, archived: [] },
      },
    },
  }));
  host.call = async <T,>() => undefined as T;
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Tasks layout="desktop" onOpen={() => {}} onCreate={() => {}} />
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
