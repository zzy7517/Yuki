import { expectPresent } from "../../../../test/expect-present";
import type { BoardTaskView, ProjectView } from "@yuki/client-contracts";
import { mount, Text, View, windowSize } from "nsh";
import { Tasks } from "../../src/pages/tasks/tasks";
import { createHost, Host } from "../../src/services/host";
import { projectsOf } from "../../src/services/bindings";

// The Tasks page over two projects' tasks, one of both, one of neither, and one put away: the
// Project filter keeps one project's tasks, a task of both under each; the archive lists every
// project's, whatever the filter. A button takes the site's tasks off the board, for the filter
// to keep saying which project is chosen.
const now = Date.now();

const projects: ProjectView[] = [
  {
    id: "p-notes",
    machineId: "m1",
    path: "/home/dev/notes",
    display: "~/notes",
    name: "Notes",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    git: true,
    description: "",
    tasks: { total: 2, done: 1 },
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: "p-site",
    machineId: "m1",
    path: "/home/dev/site",
    display: "~/site",
    name: "Site",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    git: false,
    description: "",
    tasks: { total: 1, done: 0 },
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now,
  },
];

const task = (
  number: number,
  title: string,
  projectId: string | null,
  status: "todo" | "done" = "todo",
  projectIds?: string[],
): BoardTaskView =>
  ({
    id: `t${number}`,
    number,
    title,
    status,
    projectId,
    projectIds,
    conversationId: null,
    createdBy: { kind: "user" },
    assigneeAgentId: "ada",
    runStatus: null,
    comments: 0,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  }) as unknown as BoardTaskView;

function Fixture() {
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      projects: { version: 1, revisions: {}, sections: { list: projects } },
      tasks: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            task(1, "Write the notes", "p-notes"),
            task(2, "Tidy the notes", "p-notes", "done"),
            task(3, "Ship the site", "p-site"),
            // In both projects: under each of them in the filter.
            task(6, "Both sites' notes", "p-notes", "todo", [
              "p-notes",
              "p-site",
            ]),
            task(4, "Orphan", null),
          ],
          archived: [
            { ...task(5, "Old notes", "p-notes", "done"), archivedAt: now },
          ],
        },
      },
    },
  }));
  host.call = async <T,>() => undefined as T;
  const archiveTheSites = () => {
    const target = expectPresent(host.state().targets.tasks);
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        tasks: {
          ...target,
          sections: {
            ...target.sections,
            list: (target.sections.list as BoardTaskView[]).filter(
              (task) => !projectsOf(task).includes("p-site"),
            ),
          },
        },
      },
    }));
  };
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <View
          role="button"
          accessibilityLabel="Archive the site's tasks"
          onPress={archiveTheSites}
        >
          <Text>Archive the site's tasks</Text>
        </View>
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
