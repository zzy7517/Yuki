import type {
  AgentRuntimeInfo,
  AgentView,
  ConversationInfo,
  ConversationSummary,
  MachineView,
  ProjectView,
} from "@eta/client-contracts";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { NotificationHost } from "../../src/components/notifications";
import { SetLeaderButton } from "../../src/pages/chat/global-leader-home";
import { LeaderField } from "../../src/pages/projects/add/leader-field";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import {
  ProjectRuntime,
  RuntimeButton,
} from "../../src/pages/settings/agents/runtime";
import { LeaderSettings } from "../../src/pages/settings/leader-settings";
import { HomeLeaderUnsupported } from "../../src/pages/chat/leader-unsupported";
import { ProjectNotices } from "../../src/pages/chat/project-notices";
import { createHost, Host } from "../../src/services/host";
import { useProjectLeader } from "../../src/services/leader";

// A Leader the host says cannot be one (`canLead: false`: a Leader session cannot be opened on
// its runtime confined to the host's tools, as with Mistral Vibe). Ada (Claude Code) and Ivy
// (Codex) can be Leaders; Vibe Worker (Mistral Vibe) and Pi cannot. The address says what is
// shown: `project` a project's chat and settings whose Leader is Vibe Worker, `home` the home
// chat and the Leader settings with the same Leader, `picker` the Leader's and a Worker's
// pickers, `form` a Leader's runtime configuration opened on Mistral Vibe, `field` a new
// project's Leader field, `door` two free chats that may be made the Leader's chat, one with Vibe
// Worker and one with Ada. With `-all` every agent is one that cannot be a Leader. Every call is
// written out as `call:<target>.<action> <args>`.

const page = () => (UrlScheme.url() ?? "").split("/").at(-1) ?? "";
const all = () => page().endsWith("-all");
const at = () => page().replace(/-all$/, "");

const agent = (
  id: string,
  name: string,
  runtime: string,
  canLead: boolean,
): AgentView =>
  ({
    id,
    name,
    instructions: "",
    persona: "",
    runtime,
    model: null,
    thinkingLevel: null,
    machineId: "m-home",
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
    canLead,
  }) as AgentView;

const ada = agent("ada", "Ada", "claude", true);
const ivy = agent("ivy", "Ivy", "codex", true);
const vibe = agent("vibe", "Vibe Worker", "vibe", false);
const pi = agent("pi", "Pi", "pi", false);

const model = (id: string) => ({
  id,
  name: id[0]!.toUpperCase() + id.slice(1),
  default: true,
  efforts: [],
});
const row = (
  id: string,
  label: string,
  canLead: boolean,
  modelId: string,
): AgentRuntimeInfo => ({
  id: id as AgentRuntimeInfo["id"],
  label,
  status: "available",
  version: `1.0 (${label})`,
  canLead,
  models: [model(modelId)],
});
const rows: AgentRuntimeInfo[] = [
  row("claude", "Claude Code", true, "sonnet"),
  row("codex", "Codex", true, "gpt"),
  row("vibe", "Mistral Vibe", false, "magistral"),
  row("pi", "Pi", false, "pi-model"),
];

const project = (leaderAgentId: string | null): ProjectView =>
  ({
    id: "solo",
    machineId: "m-home",
    path: "/workspace/solo",
    display: "~/workspace/solo",
    name: "solo",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    directories: [
      {
        id: "dir-solo",
        machineId: "m-home",
        path: "/workspace/solo",
        display: "~/workspace/solo",
        name: "solo",
        git: true,
        position: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    ],
    leaderAgentId,
    shareReports: false,
    mainConversationId: null,
    createdAt: 0,
    updatedAt: Date.now(),
  }) as ProjectView;

const machines = [
  {
    id: "m-home",
    kind: "primary",
    name: "This computer",
    status: "online",
  },
] as unknown as MachineView[];
/** A free chat with one agent, as the host may take as the Leader's chat. */
const freeChat = (id: string, stewardId: string): ConversationInfo =>
  ({
    id,
    projectId: "",
    kind: "group",
    type: "free",
    name: id,
    goal: "",
    decided: "",
    archived: false,
    stewardId,
    readSeq: 0,
    lastSeq: 0,
    createdAt: 0,
    updatedAt: 0,
  }) as ConversationInfo;
const doors = [freeChat("free-vibe", "vibe"), freeChat("free-ada", "ada")];
const list = <T,>(items: T[]) => ({
  sections: { list: items },
  revisions: {},
  version: 1,
});

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const log: string[] = [];
  const calls = signal<string[]>([]);
  const people = signal<AgentView[]>(all() ? [vibe, pi] : [ada, ivy, vibe, pi]);
  const solo = signal<ProjectView>(project(all() ? "pi" : "vibe"));
  const globalLeader = signal<{ conversationId: string; agentId: string }>({
    conversationId: "home",
    agentId: all() ? "pi" : "vibe",
  });
  const sync = () =>
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "agents.runtimes",
        "agents.resolveRuntime",
        "projects.setLeader",
        "projects.setRuntime",
        "conversations.ensureGlobalLeader",
        "conversations.switchGlobalLeader",
        "conversations.setGlobalLeader",
        "conversations.setLeaderInstructions",
        "conversations.setModelOverride",
      ],
      targets: {
        ...state.targets,
        agents: list(people()),
        machines: list(machines),
        projects: list([solo()]),
        tasks: list([]),
        conversations: {
          sections: {
            // A chat's row is looked up by its id alone.
            list:
              at() === "door"
                ? (doors as unknown as ConversationSummary[])
                : [],
            globalLeader: globalLeader(),
          },
          revisions: {},
          version: 1,
        },
      },
    }));
  sync();
  host.everConnected.set(true);
  host.call = (async (
    name: string,
    action: string,
    args: Record<string, unknown>,
  ) => {
    log.push(`call:${name}.${action} ${JSON.stringify(args ?? {})}`);
    calls.set([...log]);
    if (name === "agents" && action === "runtimes") {
      if (args.ids === true)
        return { runtimes: [], ids: rows.map((one) => one.id) };
      return {
        runtimes:
          typeof args.runtime === "string"
            ? rows.filter((one) => one.id === args.runtime)
            : rows,
      };
    }
    // A configuration made from the form: the agent of the runtime it was made on.
    if (name === "agents" && action === "resolveRuntime")
      return {
        agent: {
          ...(rows.find((one) => one.id === args.runtime)?.canLead === false
            ? vibe
            : ada),
          id: `bound-${String(args.runtime)}`,
          name: String(args.runtime),
          runtimeOnly: true,
        },
      };
    if (name === "projects" && action === "setLeader") {
      solo.set(project(String(args.agentId)));
      sync();
      return solo();
    }
    if (name === "projects" && action === "setRuntime") {
      solo.set(project(args.agentId === null ? null : String(args.agentId)));
      sync();
      return { project: solo() };
    }
    if (name === "conversations" && action === "switchGlobalLeader") {
      globalLeader.set({
        conversationId: "home",
        agentId: String(args.agentId),
      });
      sync();
      return { globalLeader: globalLeader() };
    }
    if (name === "conversations" && action === "setGlobalLeader")
      return { globalLeader: null };
    return {};
  }) as typeof host.call;
  const picked = signal("");
  const noop = () => {};
  const shown = at();
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{calls().join("\n")}</Text>
        <If when={shown === "project"}>
          <ProjectNotices
            project={solo()}
            layout="desktop"
            onCreateAgent={noop}
          />
          <ProjectRuntime project={solo()} phone={false} />
        </If>
        <If when={shown === "home"}>
          <HomeLeaderUnsupported phone={false} />
          <LeaderSettings phone={false} />
        </If>
        <If when={shown === "picker"}>
          <RuntimeButton
            purpose="leader"
            current={globalLeader().agentId}
            onSelect={(id) => picked.set(id)}
          />
          <RuntimeButton purpose="worker" onSelect={(id) => picked.set(id)} />
          <Text>{`picked:${picked()}`}</Text>
        </If>
        <If when={shown === "form"}>
          <AgentEditor
            mode="runtime"
            leader
            phone={false}
            initialRuntime="vibe"
            onClose={noop}
          />
        </If>
        <If when={shown === "field"}>
          <Field />
        </If>
        <If when={shown === "door"}>
          {/* The one with Vibe Worker first, the one with Ada after it. */}
          <SetLeaderButton info={doors[0]} />
          <SetLeaderButton info={doors[1]} />
        </If>
      </View>
      <NotificationHost />
    </Host.Provider>
  );
}

/** A new project's Leader field, as every way of adding a project carries it. */
function Field() {
  const leader = useProjectLeader(() => undefined);
  return <LeaderField leader={leader} machineId="m-home" phone={false} />;
}

mount(Fixture);
