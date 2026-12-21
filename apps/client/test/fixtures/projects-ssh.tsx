import type { ProjectView, SshHostView } from "@yuki/client-contracts";
import { mount, signal, Text, View, windowSize } from "nsh";
import { Projects } from "../../src/pages/projects/projects";
import { createHost, Host } from "../../src/services/host";

// The projects page with a project on an SSH host beside one on this machine: the list says
// which host a project is on, and its page says that tasks and conversations cannot start
// there yet, with New closed on its board.
const now = Date.now();
const project = (
  id: string,
  machineId: string,
  name: string,
  path: string,
): ProjectView =>
  ({
    id,
    machineId,
    path,
    display: path.replace("/home/lab", "~").replace("/home/dev", "~"),
    name,
    kind: "project",
    ownerAgentId: null,
    archived: false,
    git: true,
    description: "",
    tasks: { total: 0, done: 0 },
    lastActivityAt: now,
    createdAt: now - 100_000,
    updatedAt: now - 100_000,
  }) as ProjectView;

const projects = [
  project("p-site", "m1", "Site", "/home/dev/site"),
  project("p-repo", "m-lab", "Repo", "/home/lab/repo"),
];

const lab: SshHostView = {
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
  source: "ssh-config",
  home: "/home/lab",
  os: "linux",
  lastTest: { at: now, ok: true, failure: null },
  createdAt: now,
  updatedAt: now,
};

function Fixture() {
  const host = createHost();
  const created = signal("");
  const list = <T,>(items: T[]) => ({
    version: 1,
    revisions: {},
    sections: { list: items },
  });
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["projects.add", "projects.update", "tasks.create", "sshHosts.add"],
    targets: {
      ...state.targets,
      projects: list(projects),
      sshHosts: list([lab]),
      tasks: {
        version: 1,
        revisions: {},
        sections: { list: [], archived: [] },
      },
    },
  }));
  host.everConnected.set(true);
  host.call = async <T,>() => undefined as T;
  const layout = () =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  return (
    <Host.Provider value={host}>
      <Text>{`Create task in: ${created()}`}</Text>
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
    </Host.Provider>
  );
}

mount(() => <Fixture />);
