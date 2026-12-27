import { Button } from "../../src/ui";
import type { DeletedProjectView, ProjectView } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";

import { NotificationHost } from "../../src/components/notifications";
import { Projects } from "../../src/pages/projects/projects";
import { createHost, Host } from "../../src/services/host";

// The Projects page over four directories: a Git repository with tasks, a plain folder without
// any, one put away, and an agent's own home (which is not a project of the user's). The list is
// searched and scoped; a row opens the project's page. "List none" empties it.
const now = Date.now();
const project = (
  id: string,
  name: string,
  path: string,
  extra: Partial<ProjectView> = {},
): ProjectView =>
  ({
    id,
    machineId: "m1",
    path,
    display: path.replace("/home/dev", "~"),
    name,
    kind: "project",
    ownerAgentId: null,
    archived: false,
    git: false,
    description: "",
    tasks: { total: 0, done: 0 },
    lastActivityAt: now,
    createdAt: now - 100_000,
    updatedAt: now - 100_000,
    ...extra,
  }) as ProjectView;

const projects: ProjectView[] = [
  project("home-ada", "Ada", "/agents/ada", {
    kind: "agent_home",
    ownerAgentId: "ada",
    lastActivityAt: now + 1e9,
  }),
  project("p-old", "Old thing", "/srv/old-thing", {
    archived: true,
    git: true,
    tasks: { total: 2, done: 2 },
    lastActivityAt: now - 2 * 3_600_000,
  }),
  project("p-site", "Site", "/home/dev/site", {
    lastActivityAt: now - 3_600_000,
    description: "A site about kites",
  }),
  project("p-notes", "Notes", "/home/dev/notes", {
    git: true,
    tasks: { total: 3, done: 1 },
    lastActivityAt: now,
    description: "Keep it short.",
  }),
];

function Fixture() {
  const host = createHost();
  const created = signal("");
  const variant = UrlScheme.url() ?? "";
  const canDelete = !variant.includes("no-delete");
  const deleteFails = variant.includes("delete-fails");
  let deleted: DeletedProjectView[] = [];
  const list = (entries: ProjectView[]) => {
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        projects: {
          version: 1,
          revisions: {},
          sections: { list: entries, deleted },
        },
      },
    }));
  };
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "projects.add",
      "projects.createFresh",
      "tasks.create",
      ...(canDelete ? ["projects.delete"] : []),
    ],
    targets: {
      ...state.targets,
      projects: {
        version: 1,
        revisions: {},
        sections: { list: projects, deleted: [] },
      },
      tasks: {
        version: 1,
        revisions: {},
        sections: { list: [], archived: [] },
      },
    },
  }));
  /** What the page asked the host for, a line each, and what it lists now. */
  const calls = signal<string[]>([]);
  let current = projects;
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((lines) => [
      ...lines,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
    const input = (args ?? {}) as Record<string, unknown>;
    if (target === "projects" && action === "update") {
      const id = input.projectId as string;
      if (typeof input.archived === "boolean") {
        current = current.map((one) =>
          one.id === id ? { ...one, archived: input.archived as boolean } : one,
        );
      }
      list(current);
    }
    if (target === "projects" && action === "delete") {
      if (deleteFails) {
        throw new WireError("server", "still busy", {
          code: "project_in_use",
          params: {},
        });
      }
      const one = typeof input.projectId === "string" ? [input.projectId] : [];
      const many = Array.isArray(input.projectIds)
        ? (input.projectIds as string[])
        : [];
      const ids = [...new Set([...one, ...many])];
      const removed = current.filter((entry) => ids.includes(entry.id));
      deleted = [
        ...deleted,
        ...removed.map((entry) => ({
          id: entry.id,
          name: entry.name,
          mode: entry.mode ?? ("local" as const),
          deletedAt: now,
        })),
      ];
      current = current.filter((entry) => !ids.includes(entry.id));
      list(current);
      return { deleted: removed.map((entry) => entry.id) } as T;
    }
    return undefined as T;
  };
  const layout = () =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  return (
    <Host.Provider value={host}>
      <View style={{ flexDirection: "row" }}>
        <Button
          label="List none"
          onPress={() => {
            list([]);
          }}
        />
        <Button
          label="List all"
          onPress={() => {
            list(projects);
          }}
        />
      </View>
      <Text>{`Create task in: ${created()}`}</Text>
      <Text>{`Calls: ${calls().join("\n")}`}</Text>
      <View style={{ flex: 1 }}>
        <Projects
          layout={layout()}
          taskId=""
          onOpenTask={() => {}}
          onRelatedTask={() => {}}
          onCloseTask={() => {}}
          onLeaveTasks={() => {}}
          onCreateTask={created.set}
          onOpenConversation={() => {}}
          onNewTopic={() => {}}
        />
      </View>
      <NotificationHost />
    </Host.Provider>
  );
}

mount(() => <Fixture />);
