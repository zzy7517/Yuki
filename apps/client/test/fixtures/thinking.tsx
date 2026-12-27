import { scriptedCall } from "./scripted-call";
import type {
  OperationResults,
  AgentRuntimeInfo,
  AgentView,
  MachineView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { AgentEditor } from "../../src/pages/settings/agents/editor";
import { createHost, Host } from "../../src/services/host";

// Codex and Claude Code report different model efforts, including unknown and unsupported levels.
// The address is `yuki://fixture/<agent id>`: the editor of that agent. Every update is listed at
// the top as `agents.update args`, newest last.

const now = Date.now();

const machines: MachineView[] = [
  {
    id: "m-primary",
    name: "studio",
    kind: "primary",
    status: "online",
    fingerprint: null,
    home: null,
    os: "linux",
    createdAt: now,
    lastSeenAt: now,
    version: null,
    platform: "linux-x64",
    install: null,
    protocol: null,
    updateError: null,
    tailnetNode: null,
    build: null,
  },
];

const runtimes: AgentRuntimeInfo[] = [
  {
    id: "codex",
    label: "Codex",
    status: "available",
    models: [
      { id: "flash", name: "Flash", default: true, efforts: ["high", "max"] },
      { id: "hy", name: "Hy", default: false, efforts: ["none", "high"] },
      { id: "plain", name: "Plain", default: false, efforts: ["none"] },
      {
        id: "thinks",
        name: "Thinks",
        default: false,
        efforts: [],
        effortsUnknown: true,
      },
    ],
  },
  {
    id: "claude",
    label: "Claude Code",
    status: "available",
    models: [
      {
        id: "sonnet",
        name: "Sonnet",
        default: true,
        efforts: ["low", "medium", "high", "ultra"],
      },
      { id: "opus", name: "Opus", default: false, efforts: [] },
    ],
  },
];

const agent = (
  id: string,
  runtime: string,
  model: string | null,
  thinkingLevel: string | null,
): AgentView =>
  ({
    id,
    name: id,
    instructions: "",
    persona: "",
    runtime,
    model,
    thinkingLevel,
    machineId: "m-primary",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
  }) as unknown as AgentView;

const agents = [
  agent("flash", "codex", "codex:flash", null),
  agent("hy", "codex", "codex:hy", "high"),
  agent("plain", "codex", "codex:plain", null),
  agent("thinks", "codex", "codex:thinks", null),
  /** Saved before levels were checked: `ultra` on a model that declares high and max. */
  agent("stale", "codex", "codex:flash", "ultra"),
  agent("cody", "claude", "claude:sonnet", "ultra"),
  /** Claude's opus lists no efforts: the thinking row stays hidden. */
  agent("opus", "claude", "claude:opus", null),
];

function Fixture() {
  const host = createHost();
  const calls = signal<string[]>([]);
  const log: string[] = [];
  const id = UrlScheme.url()?.split("/").at(-1) ?? "flash";
  host.state.update((prev) => ({
    ...prev,
    status: "open",
    ops: ["agents.runtimes", "agents.update"],
    targets: {
      machines: { version: 1, revisions: {}, sections: { list: machines } },
      agents: { version: 1, revisions: {}, sections: { list: agents } },
    },
  }));
  async function replyToHost(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    if (action === "runtimes") {
      return { runtimes } satisfies OperationResults["agents"]["runtimes"];
    }
    log.push(`${target}.${action} ${JSON.stringify(args ?? {})}`);
    calls.set([...log]);
    return { agent: agents.find((each) => each.id === id) };
  }
  host.call = scriptedCall(replyToHost);
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{calls().join("\n")}</Text>
        <AgentEditor id={id} phone={false} onClose={noop} />
      </View>
    </Host.Provider>
  );
}

mount(Fixture);
