import { Screen } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type {
  AgentRuntimeInfo,
  AgentView,
  MachineView,
} from "@yuki/client-contracts";
import { mount, signal, Storage, Text, View } from "nsh";
import { NotificationHost } from "../../src/components/notifications";

import { AgentSetting } from "../../src/pages/settings/setting-row";
import { createRuntimeListing } from "../../src/pages/settings/runtimes/listing";
import { createHost, Host } from "../../src/services/host";

// Settings' list of agents over a scripted host (fixtures/thinking.tsx's models and runtimes):
// - cody runs on Claude Code of the primary, which names sonnet (its default) and opus;
// - hy runs on Codex with the level high (Plain only takes off);
// - kai runs on Cursor CLI, which is not signed in and names no models.
// Every `agents.update` is listed as `agents.update <args>`, newest last; the row pressed opens
// `opened:<id>`. Storage `phone` draws the phone's rows.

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
  {
    id: "cursor",
    label: "Cursor CLI",
    status: "unauthenticated",
    models: [],
  },
];

const agent = (
  id: string,
  runtime: string,
  model: string | null,
  thinkingLevel: string | null,
  machineId: string | null,
): AgentView =>
  ({
    id,
    name: id,
    instructions: "",
    persona: "",
    runtime,
    model,
    thinkingLevel,
    machineId,
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    status: "idle",
  }) as unknown as AgentView;

const agents = [
  agent("cody", "claude", "claude:sonnet", null, "m-primary"),
  agent("hy", "codex", "codex:hy", "high", "m-primary"),
  agent("kai", "cursor", null, null, "m-primary"),
];

/** The rows and what the host is told, under the host's context: the listing is made there, as
 * Settings makes it. */
function Rows(props: {
  phone: boolean;
  sent: ReturnType<typeof signal<string[]>>;
  opened: ReturnType<typeof signal<string>>;
}) {
  const listing = createRuntimeListing();
  return (
    <>
      <View style={{ width: props.phone ? 390 : 544, flex: 1 }}>
        <Text>{`Sent: ${(props.sent() ?? []).join(" | ")}`}</Text>
        <Text>{`Opened: ${props.opened()}`}</Text>
        <View>
          <Each of={agents}>
            {(item) => (
              <AgentSetting
                agent={item()}
                phone={props.phone}
                listing={listing}
                onPress={() => {
                  props.opened.set(item().id);
                }}
              />
            )}
          </Each>
        </View>
      </View>
      <NotificationHost />
    </>
  );
}

function Fixture(props: { phone: boolean }) {
  const host = createHost();
  const sent = signal<string[]>([]);
  const opened = signal("");
  host.state.update((prev) => ({
    ...prev,
    status: "open",
    ops: ["agents.runtimes", "agents.update"],
    targets: {
      machines: { version: 1, revisions: {}, sections: { list: machines } },
      agents: { version: 1, revisions: {}, sections: { list: agents } },
    },
  }));
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    if (target === "agents" && action === "runtimes") {
      return { runtimes } as T;
    }
    if (target === "agents" && action === "update") {
      sent.set([...sent(), `agents.update ${JSON.stringify(args)}`]);
    }
    return { agent: expectPresent(agents[0]) } as T;
  };
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={() => (props.phone ? "phone" : "desktop")}>
        <Rows phone={props.phone} sent={sent} opened={opened} />
      </Screen.Provider>
    </Host.Provider>
  );
}

void Storage.getItem("phone").then((phone) =>
  mount(() => <Fixture phone={phone === "1"} />),
);
