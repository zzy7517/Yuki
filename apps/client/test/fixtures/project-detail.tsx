import { scriptedCall } from "./scripted-call";
import { fixtureList, fixtureRecord } from "../fixture-values";
import { expectPresent } from "../../../../test/expect-present";
import { layerMachine, layerOps } from "./layerfs-machine";
import type {
  TaskResults,
  BoardTaskDetail,
  BoardTaskView,
  ConversationSummary,
  MemberView,
  ProjectSkillView,
  ProjectView,
  SkillPlacementState,
  SkillPlacementView,
  SkillView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { mount, signal, Storage, Text, UrlScheme, View, windowSize } from "nsh";
import { NotificationHost } from "../../src/components/notifications";
import { Projects } from "../../src/pages/projects/projects";
import { NewTask } from "../../src/pages/tasks/new-task";
import { createHost, Host } from "../../src/services/host";

// A project's page over two projects and the board's tasks: what the user wrote about it for the
// agents (saved by `projects.update`, refused when it has a secret in it), how its tasks stand,
// the board with this project's tasks alone, and a task made there, for the project. A rename, a
// removal and a restoration change the list the page goes back to. The task opened in a page is
// kept as the workspace keeps it, so the tests see it close when the page is left.
//
// Storage `board: "none"` is a host that has no task board; `restore: "fails"` one whose
// restoration of a project is refused; `runs: "yes"` one that keeps connections to SSH hosts
// (the third phase's), with a project on `lab`, where tasks and groups run too. Storage
// `skills: "yes"` is a host with the library of skills: the library has three, and the notes
// project is given two of them (one linked, one in conflict in the project's folder).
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
  project("p-notes", "Notes", "/home/dev/notes", {
    git: true,
    description: "Keep it short.",
    tasks: { total: 2, done: 1 },
    lastActivityAt: now - 60_000,
  }),
  project("p-site", "Site", "/home/dev/site", {
    tasks: { total: 1, done: 0 },
    lastActivityAt: now - 3_600_000,
  }),
];

const task = (
  number: number,
  title: string,
  projectId: string | null,
  status: "todo" | "done" | "cancelled" = "todo",
  projectIds?: string[],
): BoardTaskView =>
  ({
    id: `t${number}`,
    number,
    title,
    status,
    projectId,
    ...(projectIds === undefined ? {} : { projectIds }),
    conversationId: null,
    createdBy: { kind: "user" },
    assigneeAgentId: "ada",
    runStatus: null,
    comments: 0,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  }) as unknown as BoardTaskView;

const tasks: BoardTaskView[] = [
  task(1, "Write the notes", "p-notes"),
  task(2, "Tidy the notes", "p-notes", "done"),
  task(3, "Ship the site", "p-site"),
  task(4, "Orphan", null),
  // Cancelled: off the board as the host counts it, so off its page's tiles too.
  task(5, "Drop the hero", "p-site", "cancelled"),
  // A task of two projects: on the board of each, its own project first.
  task(6, "Both of them", "p-notes", "todo", ["p-notes", "p-site"]),
];

/** What the host says of a task opened: its note is what its page shows and its card does not. */
const detail = (number: number, note: string): BoardTaskDetail =>
  ({
    id: `t${number}`,
    number,
    title: expectPresent(tasks[number - 1]).title,
    status: "todo",
    projectId: expectPresent(tasks[number - 1]).projectId,
    createdBy: { kind: "user" },
    assigneeAgentId: "ada",
    conversationId: null,
    runStatus: null,
    comments: 0,
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
    description: note,
    artifacts: [],
    workspace: {
      mode: "local",
      base: { kind: "head" },
      path: null,
      branch: null,
    },
    originConversationId: null,
    dependents: [],
    runs: [],
  }) as unknown as BoardTaskDetail;

/** A task without an execution conversation exposes its description as the first timeline row. */
function taskSections(number: number, note: string) {
  const task = detail(number, note);
  const id = `${task.id}-0`;
  return {
    task,
    activity: [],
    timeline: {
      messages: [
        {
          id,
          conversationId: task.id,
          seq: 1,
          author: "user",
          kind: "message",
          text: note,
          status: "done",
          revision: 1,
          thinking: "",
          agentId: null,
          mentions: [],
          rootMessageId: id,
          replyToId: null,
          data: {},
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
        },
      ],
      held: [],
      hasMore: false,
    },
  };
}

const board = {
  tasks: {
    version: 1,
    revisions: {},
    sections: { list: tasks, archived: [] },
  },
  "tasks.t1": {
    version: 1,
    revisions: {},
    sections: taskSections(1, "Every evening, a line a page."),
  },
  "tasks.t3": {
    version: 1,
    revisions: {},
    sections: taskSections(3, "The hero, then the pricing."),
  },
};

/** The groups of the first project (and one of another), for a host that makes groups (`talks`). */
const talks = (): ConversationSummary[] => {
  const member = (agentId: string): MemberView => ({
    agentId,
    sessionId: null,
    lastSeq: 0,
    status: "idle",
  });
  const base = {
    kind: "group" as const,
    archived: false,
    stewardId: "ada",
    lastSeq: 0,
    readSeq: 0,
    unread: 0,
    lastMessageAt: now,
    createdAt: now,
    updatedAt: now,
  };
  return [
    {
      ...base,
      id: "c-planners",
      projectId: "p-notes",
      name: "Planners",
      participants: [member("ada"), member("lin")],
      preview: "Ship it Friday",
    },
    {
      ...base,
      id: "c-quiet",
      projectId: "p-notes",
      name: "Quiet",
      participants: [member("lin")],
      preview: "",
    },
    {
      ...base,
      id: "c-elsewhere",
      projectId: "p-other",
      name: "Elsewhere",
      participants: [member("ada")],
      preview: "Not this project's",
    },
    // A group of two projects: in each project's Groups tab, where it stands one of two.
    {
      ...base,
      id: "c-both",
      projectId: "p-notes",
      projectIds: ["p-notes", "p-site"],
      name: "Both",
      participants: [member("ada")],
      preview: "In both projects",
    },
  ];
};

/** A project on the SSH host `lab`, for a host that runs things there (`runs`). */
const labProject = project("p-lab", "Lab site", "/home/lab/site", {
  machineId: "m-lab",
  display: "~/site",
});

/** The host's library of skills, for a host that has it (`skills`). */
const library: SkillView[] = [
  {
    id: "s-notes",
    name: "release-notes",
    description: "Write release notes from the commits",
    source: { kind: "folder", path: "/home/dev/skills/release-notes" },
    agents: [],
    edited: false,
    missing: false,
    frontmatter: "ok",
    update: null,
    placements: [],
    projects: ["p-notes"],
  },
  {
    id: "s-deploy",
    name: "deploy",
    description: "Ship a service step by step",
    source: {
      kind: "git",
      url: "https://github.com/acme/deploy-skill.git",
      ref: null,
      subPath: null,
    },
    agents: [],
    edited: false,
    missing: false,
    frontmatter: "ok",
    update: null,
    placements: [],
    projects: ["p-notes"],
  },
  {
    id: "s-tidy",
    name: "tidy",
    description: "Tidy a repository before a release",
    source: { kind: "folder", path: "/home/dev/skills/tidy" },
    agents: [],
    edited: false,
    missing: false,
    frontmatter: "ok",
    update: null,
    placements: [],
    projects: [],
  },
];

/** A skill's folder inside a project. */
const place = (
  projectId: string,
  name: string,
  state: SkillPlacementState,
): SkillPlacementView => ({
  where: `project:${projectId}:claude`,
  scope: "project",
  runtime: "claude",
  directory: `/home/dev/notes/.yuki/skills/${name}`,
  agents: [],
  state,
  conflict: state === "conflict" ? "folder" : null,
  detail: null,
});

/** What the projects are given at the start. */
const givenAtStart = (): Record<string, ProjectSkillView[]> => ({
  "p-notes": [
    { skillId: "s-deploy", placements: [place("p-notes", "deploy", "linked")] },
    {
      skillId: "s-notes",
      placements: [place("p-notes", "release-notes", "conflict")],
    },
  ],
});

function Fixture(props: {
  board: "yes" | "none";
  restore: "ok" | "fails";
  talks: "yes" | "none";
  runs: "yes" | "none";
  /** Whether lab's connection stands ("down": the link to it is not up). */
  lab: "up" | "down";
  /** Whether the host has the library of skills. */
  skills: "yes" | "none";
}) {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const calls = signal<string[]>([]);
  /** What the projects are given, by the project's id; a change is kept, as a host would. */
  let given = givenAtStart();
  /** The library as the host keeps it, for the page's section to read. */
  const drawSkills = () => {
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        skills: {
          version: 1,
          revisions: {},
          sections: {
            list: library,
            // The library is on this computer, and knows no runtime's folder here.
            roots: { machineId: "m1", runtimes: [] },
            projects: given,
          },
        },
      },
    }));
  };
  const newTask = signal(false);
  /** A group opened from the page's Groups tab, and the project a group is made in from it. */
  const openConversation = signal("");
  const newGroupIn = signal("");
  const newTaskProject = signal("");
  /** The task open in a project's page, and the related ones under it, as the workspace keeps them. */
  const opened = signal("");
  const openedBefore: string[] = [];
  const openTask = (id: string) => {
    openedBefore.length = 0;
    opened.set(id);
  };
  const openRelatedTask = (id: string) => {
    if (id === opened()) {
      return;
    }
    if (opened()) {
      openedBefore.push(opened());
    }
    opened.set(id);
  };
  const closeTask = () => {
    opened.set(openedBefore.pop() ?? "");
  };
  const log = (target: string, action: string, args: unknown) => {
    calls.update((lines) => [
      ...lines,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
  };
  /** What the host lists now: a change is kept for the next one, as a host would. */
  let current = props.runs === "yes" ? [...projects, labProject] : projects;
  const variant = UrlScheme.url() ?? "";
  const canDelete = !variant.includes("no-delete");
  const layer = layerMachine(variant);
  const guide =
    variant.includes("layer-guide") || variant.includes("layer-ready");
  if (guide) {
    current = current.map((item) =>
      item.id === "p-lab" ? { ...item, git: true } : item,
    );
  }
  const directories = UrlScheme.url()?.includes("multi-dir");
  if (directories === true) {
    current = current.map((p) => ({
      ...p,
      primaryDirectoryId: "dir-notes",
      directories: ["notes", "sdk"].map((name, position) => ({
        id: "dir-" + name,
        machineId: p.machineId ?? "m-local",
        name,
        path: "/home/dev/" + name,
        display: "~/" + name,
        position,
        git: true,
        createdAt: now,
        updatedAt: now,
      })),
    }));
  }
  const list = (entries: ProjectView[]) => {
    current = entries;
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        projects: { version: 1, revisions: {}, sections: { list: entries } },
      },
    }));
  };
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      ...(guide ? layerOps : []),
      ...(directories === true
        ? [
            "projects.addDirectory",
            "projects.createEmpty",
            "projects.setDirectoryDefaultBranch",
          ]
        : []),
      ...(canDelete ? ["projects.delete"] : []),
      "projects.add",
      "projects.update",
      "tasks.create",
      ...(props.talks === "none"
        ? []
        : ["conversations.create", "sshHosts.connect"]),
      ...(props.runs === "yes" ? ["sshHosts.add", "sshHosts.connect"] : []),
      ...(props.skills === "yes"
        ? ["skills.addToProject", "skills.removeFromProject", "skills.resolve"]
        : []),
    ],
    targets: {
      ...state.targets,
      ...(props.board === "none" ? {} : board),
      ...(props.skills === "yes"
        ? {
            skills: {
              version: 1,
              revisions: {},
              sections: {
                list: library,
                roots: { machineId: "m1", runtimes: [] },
                projects: given,
              },
            },
          }
        : {}),
      agents: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            { id: "ada", name: "Ada" },
            { id: "lin", name: "Lin" },
          ],
        },
      },
      projects: { version: 1, revisions: {}, sections: { list: current } },
      // The SSH host the lab project is on, connected, for a host that keeps connections.
      ...(props.runs === "yes"
        ? {
            sshHosts: {
              version: 1,
              revisions: {},
              sections: {
                list: [
                  {
                    id: "s-lab",
                    machineId: "m-lab",
                    name: "lab",
                    host: "lab",
                    port: 22,
                    username: "lab",
                    identityFile: "",
                    proxyCommand: "",
                    jumpHost: "",
                    configHost: "lab",
                    source: "manual",
                    home: "/home/lab",
                    os: "linux",
                    lastTest: null,
                    createdAt: now,
                    updatedAt: now,
                    connection:
                      props.lab === "down"
                        ? null
                        : {
                            status: "connected",
                            stage: null,
                            failure: null,
                            remote: null,
                            attempts: 0,
                            at: now,
                          },
                  },
                ],
              },
            },
          }
        : {}),
      conversations: {
        version: 1,
        revisions: {},
        sections: { list: props.talks === "none" ? [] : talks() },
      },
    },
  }));
  // A host that has said hello, and (with `board: "none"`) says nothing of tasks.
  host.everConnected.set(true);
  if (props.board === "none") {
    host.state.update((state) => ({
      ...state,
      ops: state.ops.filter((op) => !op.startsWith("tasks.")),
    }));
  }
  async function replyToHost(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    log(target, action, args);
    const input = (args ?? {}) as Record<string, unknown>;
    if (target === "layerfs") {
      const result = await layer(action, String(input.machineId));
      return result;
    }
    if (target === "projects" && action === "createEmpty") {
      const created = project("empty", String(input.name), "", {
        directories: [],
        primaryDirectoryId: null,
      });
      list([...current, created]);
      return { project: created };
    }
    if (target === "projects" && action === "setDirectoryDefaultBranch") {
      list(
        current.map((project) => {
          if (project.id !== input.projectId) {
            return project;
          }
          return {
            ...project,
            directories: (project.directories ?? []).map((dir) => {
              if (dir.id !== input.directoryId) {
                return dir;
              }
              const updated = { ...dir };
              if (typeof input.defaultBranch === "string") {
                updated.defaultBranch = input.defaultBranch;
              } else {
                delete updated.defaultBranch;
              }
              return updated;
            }),
          };
        }),
      );
      return {
        project: current.find((one) => one.id === input.projectId),
      };
    }
    if (target === "projects" && action === "removeDirectory") {
      throw new WireError("server", "directory_in_use", {
        code: "directory_in_use",
        params: { conversations: 2, tasks: 3 },
      });
    }
    if (target === "projects" && action === "delete") {
      const one = typeof input.projectId === "string" ? [input.projectId] : [];
      const many = Array.isArray(input.projectIds)
        ? (input.projectIds as string[])
        : [];
      const ids = [...new Set([...one, ...many])];
      list(current.filter((entry) => !ids.includes(entry.id)));
      return { deleted: ids };
    }
    if (target === "projects" && action === "update") {
      const id = input.projectId as string;
      if (
        typeof input.description === "string" &&
        input.description.includes("secret")
      ) {
        throw new WireError("server", "description_too_long", {
          code: "description_too_long",
          params: { max: 10_000 },
        });
      }
      if (input.archived === false && props.restore === "fails") {
        throw new Error("the disk is full");
      }
      list(
        current.map((entry) =>
          entry.id === id
            ? ({
                ...entry,
                ...(input.name === undefined
                  ? {}
                  : { name: input.name as string }),
                ...(input.description === undefined
                  ? {}
                  : { description: input.description as string }),
                ...(input.archived === undefined
                  ? {}
                  : { archived: input.archived as boolean }),
              } as ProjectView)
            : entry,
        ),
      );
      return {};
    }
    if (target === "tasks" && action === "create") {
      const made = fixtureRecord(fixtureList(input.tasks)[0]);
      if (typeof made.title !== "string") {
        throw new TypeError("Missing task title");
      }
      const projectId =
        typeof input.projectId === "string" ? input.projectId : null;
      return {
        tasks: [
          {
            ...task(9, made.title, projectId),
            projectId,
            originConversationId: null,
            description: "",
            artifacts: [],
            workspace: {
              mode: "local",
              base: null,
              path: null,
              branch: null,
            },
            runs: [],
          },
        ],
      } satisfies TaskResults["create"];
    }
    if (target === "skills") {
      const id = input.id as string;
      const skill = expectPresent(library.find((one) => one.id === id));
      const projectId = input.projectId as string;
      if (action === "addToProject") {
        // Its skills are given on the machine it is on, not from here.
        if (projectId === "p-lab") {
          throw new WireError("server", "that project is on another machine", {
            code: "remoteProject",
            params: {},
          });
        }
        given = {
          ...given,
          [projectId]: [
            ...(given[projectId] ?? []),
            {
              skillId: id,
              placements: [place(projectId, skill.name, "linked")],
            },
          ],
        };
      } else if (action === "removeFromProject") {
        given = {
          ...given,
          [projectId]: (given[projectId] ?? []).filter(
            (one) => one.skillId !== id,
          ),
        };
      } else if (action === "resolve") {
        const state: SkillPlacementState =
          input.choice === "library" ? "linked" : "kept";
        given = Object.fromEntries(
          Object.entries(given).map(([at, ones]) => [
            at,
            ones.map((one) =>
              one.skillId === id
                ? {
                    ...one,
                    placements: one.placements.map((p) =>
                      p.where === input.where
                        ? { ...p, state, conflict: null }
                        : p,
                    ),
                  }
                : one,
            ),
          ]),
        );
      }
      drawSkills();
      return { skill };
    }
    return {};
  }
  host.call = scriptedCall(replyToHost);
  const layout = () =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{`Opened task: ${opened()}`}</Text>
        <Text>{calls().join("\n")}</Text>
        <Text>{`Opened group: ${openConversation()} · New group in: ${newGroupIn()}`}</Text>
        <View style={{ flex: 1 }}>
          <Projects
            layout={layout()}
            taskId={opened()}
            onOpenTask={openTask}
            onRelatedTask={openRelatedTask}
            onCloseTask={closeTask}
            onLeaveTasks={() => {
              openTask("");
            }}
            onCreateTask={(projectId) => {
              newTaskProject.set(projectId);
              newTask.set(true);
            }}
            onOpenConversation={(id) => {
              openConversation.set(id);
            }}
            onNewTopic={(projectId) => {
              newGroupIn.set(projectId);
            }}
          />
        </View>
        <If when={newTask()}>
          <NewTask
            phone={layout() === "phone"}
            projectId={newTaskProject() || undefined}
            onOpen={() => {}}
            onClose={() => {
              newTask.set(false);
            }}
          />
        </If>
      </View>
      <NotificationHost />
    </Host.Provider>
  );
}

void Storage.getItem("board").then((board) =>
  Storage.getItem("restore").then((restore) =>
    Storage.getItem("talks").then((talks) =>
      Storage.getItem("runs").then((runs) =>
        Storage.getItem("lab").then((lab) =>
          Storage.getItem("skills").then((skills) =>
            mount(() => (
              <Fixture
                board={board === "none" ? "none" : "yes"}
                restore={restore === "fails" ? "fails" : "ok"}
                talks={talks === "yes" ? "yes" : "none"}
                runs={runs === "yes" ? "yes" : "none"}
                lab={lab === "down" ? "down" : "up"}
                skills={skills === "yes" ? "yes" : "none"}
              />
            )),
          ),
        ),
      ),
    ),
  ),
);
