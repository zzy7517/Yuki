import { expectPresent } from "../../../../test/expect-present";
import type {
  AgentRuntime,
  AgentRuntimeInfo,
  AgentView,
  MachineView,
  TaskBoardSettings,
} from "@yuki/client-contracts";
import { mount, signal, Text, View } from "nsh";
import { HostSwitchLocks } from "../../src/pages/settings/host-switch";
import { useSettingsOverview } from "../../src/pages/settings/overview";
import { TaskSettings } from "../../src/pages/settings/tasks";
import { createHost, Host } from "../../src/services/host";

const localMachine: MachineView = {
  id: "m-local",
  kind: "primary",
  name: "MacBook",
  status: "online",
  fingerprint: null,
  os: "darwin",
  platform: "darwin-arm64",
  home: "/Users/dev",
  version: "0.1.3",
  build: "current",
  createdAt: 1,
  lastSeenAt: 1,
  install: null,
  protocol: 1,
  updateError: null,
  tailnetNode: null,
};

const devMachine: MachineView = {
  ...localMachine,
  id: "m-dev",
  kind: "ssh",
  name: "Dev Linux",
  status: "online",
  os: "linux",
  platform: "linux-x64",
  home: "/home/dev",
};

const initialAgents: AgentView[] = [
  {
    id: "a-ada",
    name: "Ada",
    runtime: "claude",
    model: "claude:sonnet",
    thinkingLevel: "high",
    machineId: "m-local",
    instructions: "",
    persona: "",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    runtimeOnly: false,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/Users/dev/.yuki/agents/a-ada",
    homeProjectId: "p-ada",
    status: "idle",
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "a-bob",
    name: "Bob",
    runtime: "codex",
    model: "codex:tiny",
    thinkingLevel: "low",
    machineId: "m-dev",
    instructions: "",
    persona: "",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    runtimeOnly: false,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/home/dev/.yuki-remote/agents/a-bob",
    homeProjectId: "p-bob",
    status: "idle",
    createdAt: 1,
    updatedAt: 1,
  },
];

const runtimesByMachine: Record<string, AgentRuntimeInfo[]> = {
  "m-local": [
    {
      id: "claude",
      label: "Claude Code",
      status: "available",
      models: [
        {
          id: "sonnet",
          name: "Sonnet",
          default: true,
          efforts: ["low", "high"],
        },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      status: "available",
      models: [
        {
          id: "tiny",
          name: "tiny",
          default: true,
          efforts: ["low", "high"],
        },
        {
          id: "large",
          name: "large",
          default: false,
          efforts: ["low", "high"],
        },
      ],
    },
  ],
  "m-dev": [
    {
      id: "claude",
      label: "Claude Code",
      status: "missing",
      models: [],
    },
    {
      id: "codex",
      label: "Codex",
      status: "available",
      models: [
        {
          id: "tiny",
          name: "tiny",
          default: true,
          efforts: ["low", "high"],
        },
      ],
    },
  ],
};

// The Tasks tab of Settings against a host that keeps what it is sent, as the real one does: every
// change is listed under "Sent:" and shows on the controls once the host has it.
function FixtureBody() {
  const host = createHost();
  const kept: TaskBoardSettings = {
    branchPrefix: "yuki",
    archiveAfterDays: 7,
    autoAnswerAsks: false,
    reactToResults: false,
    createTasksDirectly: false,
    dispatchTiers: {},
    dispatchTiersByHost: {},
    dispatchPrompt: "",
    defaultBugReviewer: null,
    defaultBugReviewerByHost: {},
    draftTimeout: { enabled: false, minutes: 10, action: "discard" },
  };
  const sent = signal<string[]>([]);
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "tasks.setSettings",
      "tasks.skipBugReview",
      "agents.runtimes",
      "agents.resolveRuntime",
      "sshHosts.connect",
    ],
    targets: {
      ...state.targets,
      machines: {
        version: 1,
        revisions: {},
        sections: { list: [localMachine, devMachine] },
      },
      agents: {
        version: 1,
        revisions: {},
        sections: { list: initialAgents },
      },
      tasks: { version: 1, revisions: {}, sections: { settings: kept } },
    },
  }));
  host.call = (async (target: string, action: string, args: unknown) => {
    if (target === "agents" && action === "runtimes") {
      const { machineId, runtime, ids } = (args ?? {}) as {
        machineId?: string | null;
        runtime?: AgentRuntime;
        ids?: boolean;
      };
      const rows = runtimesByMachine[machineId ?? "m-local"] ?? [];
      if (ids === true) {
        return {
          ids: rows
            .filter((row) => row.status !== "missing")
            .map((row) => row.id),
          runtimes: [],
        };
      }
      if (runtime !== undefined) {
        const found: AgentRuntimeInfo = rows.find(
          (row) => row.id === runtime,
        ) ?? {
          id: runtime,
          label: runtime,
          status: "missing",
          models: [],
        };
        return { runtimes: [found] };
      }
      return { runtimes: rows };
    }
    sent.set([...sent(), `${target}.${action} ${JSON.stringify(args)}`]);
    if (target === "tasks" && action === "setSettings") {
      const change = (args ?? {}) as Partial<TaskBoardSettings>;
      const next: TaskBoardSettings = {
        ...kept,
        ...change,
        dispatchTiersByHost: {
          ...(kept.dispatchTiersByHost ?? {}),
          ...(change.dispatchTiersByHost ?? {}),
        },
        defaultBugReviewerByHost: {
          ...(kept.defaultBugReviewerByHost ?? {}),
          ...(change.defaultBugReviewerByHost ?? {}),
        },
        draftTimeout: {
          ...expectPresent(kept.draftTimeout),
          ...(change.draftTimeout ?? {}),
        },
      };
      Object.assign(kept, next);
      host.state.update((state) => ({
        ...state,
        targets: {
          ...state.targets,
          tasks: {
            version: 1,
            revisions: {},
            sections: { settings: { ...next } },
          },
        },
      }));
      return { settings: next };
    }
    return {};
  }) as typeof host.call;

  function ScopedTasks() {
    const { scope } = useSettingsOverview(() => "light");
    return <TaskSettings scope={scope} />;
  }

  const locks = signal(0);
  return (
    <Host.Provider value={host}>
      <HostSwitchLocks.Provider value={locks}>
        <View style={{ flex: 1 }}>
          <Text>{`Sent: ${sent().join(" | ")}`}</Text>
          <View
            role="button"
            accessibilityLabel="Remove Dev Linux"
            onPress={() => {
              host.state.update((state) => ({
                ...state,
                targets: {
                  ...state.targets,
                  machines: {
                    version: 2,
                    revisions: {},
                    sections: { list: [localMachine] },
                  },
                },
              }));
            }}
          >
            <Text>Remove Dev Linux</Text>
          </View>
          <ScopedTasks />
        </View>
      </HostSwitchLocks.Provider>
    </Host.Provider>
  );
}

mount(FixtureBody);
