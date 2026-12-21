import type { BoardTaskView } from "@yuki/client-contracts";
import { mount, View, windowSize } from "nsh";
import { Tasks } from "../../src/pages/tasks/tasks";
import { createHost, Host } from "../../src/services/host";

// The Tasks page over a board where a family of tasks was cancelled, beside one with a live
// subtask. The host leaves a cancelled subtask out of its parent's count (`subtasks.total`), and it
// is a row on the board until it is put away: #3 has one subtask and counts none, and the three
// levels under #5 count none at all.
const now = Date.now();

const task = (
  number: number,
  title: string,
  status: BoardTaskView["status"],
  extra: Partial<BoardTaskView> = {},
): BoardTaskView =>
  ({
    id: `t${number}`,
    number,
    title,
    status,
    projectId: "p",
    projectIds: ["p"],
    conversationId: null,
    createdBy: { kind: "user" },
    assigneeAgentId: "ada",
    runStatus: null,
    comments: 0,
    createdAt: now,
    updatedAt: now,
    ...extra,
  }) as unknown as BoardTaskView;

const tasks = [
  task(1, "Parent with a live child", "in_progress", {
    subtasks: { total: 1, done: 0 },
  }),
  task(2, "Child still live", "todo", { parentId: "t1" }),
  task(3, "Parent all cancelled", "cancelled", {
    subtasks: { total: 0, done: 0 },
  }),
  task(4, "Child cancelled alone", "cancelled", { parentId: "t3" }),
  task(5, "Grandparent cancelled", "cancelled", {
    subtasks: { total: 0, done: 0 },
  }),
  task(6, "Parent cancelled in the middle", "cancelled", {
    parentId: "t5",
    subtasks: { total: 0, done: 0 },
  }),
  task(7, "Grandchild cancelled", "cancelled", { parentId: "t6" }),
  task(8, "Standing alone", "todo"),
];

function Fixture() {
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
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
        <Tasks
          layout={windowSize().width < 600 ? "phone" : "desktop"}
          onOpen={() => {}}
          onCreate={() => {}}
        />
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
