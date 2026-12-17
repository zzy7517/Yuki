import type {
  AgentView,
  MachineView,
  ProjectView,
} from "@eta/client-contracts";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { Button } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { ProjectDetail } from "../../src/pages/projects/project-detail";
import { createHost, Host } from "../../src/services/host";

// A project's settings on the Leader version's host. With `solo` in the address the project is
// on this computer, where two agents are named Sam: the Leader field has to tell them apart. Else
// the project is on the machine `lab`, which has no agent, so the Leader field says so and offers
// the agent creator. The creator is stood in for: `creator:<machine>` says which machine it was
// opened for, and the button "Made agent" stands for the agent it made (Nova, on `lab`). Every
// call is written out as `call:<target>.<action> <args>`.

const now = Date.now();
const solo = (UrlScheme.url() ?? "").includes("solo");
const agent = (id: string, name: string, machineId: string | null): AgentView =>
  ({
    id,
    name,
    instructions: "",
    persona: "",
    runtime: "codex",
    model: "fake:model",
    thinkingLevel: null,
    machineId,
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: `/home/${id}`,
    homeProjectId: `home-${id}`,
    status: "idle",
    createdAt: 0,
    updatedAt: 0,
  }) as AgentView;

const directory = (machineId: string, path: string) => ({
  id: `dir-${path.split("/").pop()}`,
  machineId,
  path,
  display: path.replace("/workspace", "~"),
  name: path.split("/").pop(),
  git: true,
  position: 0,
  createdAt: 0,
  updatedAt: 0,
});
const project = (id: string, machineId: string): ProjectView =>
  ({
    id,
    machineId,
    path: `/workspace/${id}`,
    display: `~/workspace/${id}`,
    name: id,
    kind: "project",
    ownerAgentId: null,
    archived: false,
    directories: [directory(machineId, `/workspace/${id}`)],
    leaderAgentId: solo ? "sam-01" : null,
    shareReports: false,
    mainConversationId: null,
    createdAt: 0,
    updatedAt: now,
  }) as ProjectView;

const machines = [
  { id: "m-home", kind: "primary", name: "This computer", status: "online" },
  { id: "m-lab", kind: "ssh", name: "lab", status: "online" },
] as unknown as MachineView[];
const section = <T,>(list: T[]) => ({
  sections: { list },
  revisions: {},
  version: 1,
});

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const calls = signal<string[]>([]);
  const row = signal<ProjectView>(
    solo ? project("solo", "m-home") : project("duo", "m-lab"),
  );
  // On this computer: Ada and Ben, and (under `solo`) two agents named Sam. Nobody runs on `lab`
  // until Nova is made there.
  const agents = signal<AgentView[]>([
    agent("ada", "Ada", "m-home"),
    agent("ben", "Ben", "m-home"),
    ...(solo
      ? [agent("sam-01", "Sam", "m-home"), agent("sam-02", "Sam", "m-home")]
      : []),
  ]);
  /** What the creator was opened with: the machine, and how it hands back the agent it made. */
  const creator = signal<
    | { machineId: string | undefined; made?: (agent: AgentView) => void }
    | undefined
  >(undefined);
  const sync = () =>
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: ["projects.setLeader", "projects.update"],
      targets: {
        ...state.targets,
        agents: section(agents()),
        machines: section(machines),
        projects: section([row()]),
        tasks: section([]),
      },
    }));
  sync();
  host.everConnected.set(true);
  host.call = (async (
    name: string,
    action: string,
    args: Record<string, unknown>,
  ) => {
    calls.update((all) => [
      ...all,
      `call:${name}.${action} ${JSON.stringify(args)}`,
    ]);
    if (name === "projects" && action === "setLeader") {
      row.set({ ...row(), leaderAgentId: String(args.agentId) });
      sync();
      return row();
    }
    return {};
  }) as typeof host.call;
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <ProjectDetail
          layout="desktop"
          project={row()}
          taskId=""
          onBack={noop}
          onOpenTask={noop}
          onRelatedTask={noop}
          onCloseTask={noop}
          onLeaveTasks={noop}
          onCreateTask={noop}
          onOpenConversation={noop}
          onNewTopic={noop}
          onCreateAgent={(machineId, made) => creator.set({ machineId, made })}
        />
        <Button
          label="Made agent"
          onPress={() => {
            const nova = agent("nova", "Nova", "m-lab");
            agents.update((all) => [...all, nova]);
            sync();
            creator()?.made?.(nova);
          }}
        />
        <Text>{`creator:${creator()?.machineId ?? ""}`}</Text>
        <Text>{calls().join("\n")}</Text>
      </View>
      <NotificationHost />
    </Host.Provider>
  );
}

mount(Fixture);
