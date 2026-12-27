import { type Layout, Button, Palette, row, sizes } from "../../src/ui";
import type {
  AgentView,
  ConversationSummary,
  MachineView,
} from "@yuki/client-contracts";
import { palette } from "../../src/components";
import { colorScheme, mount, signal, View, windowSize } from "nsh";

import { createTaskLinks } from "../../src/app/task-links";
import { ChatList } from "../../src/navigation/chat-list";
import { RuntimeButton } from "../../src/pages/settings/agents/runtime";
import { LeaderSettings } from "../../src/pages/settings/leader-settings";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();

const agent = (
  id: string,
  name: string,
  extra: Partial<AgentView> = {},
): AgentView => ({
  id,
  name,
  instructions: "",
  persona: "",
  runtime: "codex",
  model: "codex:gpt-6.3-astra",
  thinkingLevel: "high",
  machineId: "m-dev",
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
  ...extra,
});

const agents: AgentView[] = [
  agent("codex-lead", "codex · gpt-6.3-astra · high", { runtimeOnly: true }),
  agent("grok-lead", "grok · grok-4.7 · high", {
    runtime: "grok",
    runtimeOnly: true,
    model: "grok:grok-4.7",
  }),
  agent("ada", "Ada"),
  agent("codex-helper", "Codex helper"),
  agent(
    "long-lead",
    "codex · a-very-long-model-name-that-must-ellipsize-in-the-sidebar · high",
    {
      runtimeOnly: true,
      model: "codex:a-very-long-model-name-that-must-ellipsize-in-the-sidebar",
    },
  ),
];

const machines = [
  { id: "m-local", kind: "primary", name: "This computer", status: "online" },
  { id: "m-dev", kind: "ssh", name: "dev", status: "online" },
] as unknown as MachineView[];

const conversation = (agentId: string): ConversationSummary => ({
  id: "global-leader",
  projectId: `home-${agentId}`,
  kind: "group",
  name: "Leader",
  archived: false,
  stewardId: agentId,
  type: "free",
  isMain: false,
  leaderId: agentId,
  directAgentId: agentId,
  participants: [{ agentId, sessionId: null, lastSeq: 1, status: "idle" }],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  preview: "Ready when you are",
  lastMessageAt: now,
  createdAt: 0,
  updatedAt: now,
});

function Fixture() {
  const host = createHost();
  const list = <T,>(items: T[]) => ({
    sections: { list: items },
    revisions: {},
    version: 0,
  });
  const leaderId = signal("codex-lead");
  const calls = signal<string[]>([]);
  const narrow = signal(false);
  const selected = signal("global-leader");

  const sync = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "conversations.ensureGlobalLeader",
        "conversations.switchGlobalLeader",
        "conversations.setLeaderInstructions",
        "agents.resolveRuntime",
      ],
      targets: {
        ...state.targets,
        agents: list(agents),
        machines: list(machines),
        projects: {
          sections: { list: [], singleLeader: true },
          revisions: {},
          version: 0,
        },
        conversations: {
          sections: {
            list: [conversation(leaderId())],
            archiveCounts: { chat: 0, group: 0 },
            globalLeader: {
              conversationId: "global-leader",
              agentId: leaderId(),
            },
          },
          revisions: {},
          version: 0,
        },
        tasks: list([]),
      },
    }));
  };
  sync();
  host.address.set({ origin: "http://example.invalid" });
  host.everConnected.set(true);
  host.call = (async (
    name: string,
    action: string,
    args: Record<string, unknown>,
  ) => {
    calls.set([
      ...calls(),
      `call:${name}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
    if (name === "conversations" && action === "switchGlobalLeader") {
      leaderId.set(String(args.agentId));
      sync();
      return {
        globalLeader: {
          conversationId: "global-leader",
          agentId: leaderId(),
        },
      };
    }
    return undefined;
  }) as typeof host.call;

  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const sidebar = () =>
    layout() === "desktop" ? (narrow() ? 260 : sizes.sidebar) : undefined;

  return (
    <Palette.Provider value={() => palette(colorScheme())}>
      <Host.Provider value={host}>
        <View style={{ flex: 1 }}>
          <View style={{ ...row, gap: 8, padding: 8, flexShrink: 0 }}>
            <Button
              label="Use Grok runtime"
              onPress={() => {
                leaderId.set("grok-lead");
                sync();
              }}
            />
            <Button
              label="Use long Codex model"
              onPress={() => {
                leaderId.set("long-lead");
                sync();
              }}
            />
            <Button
              label="Use Codex helper"
              onPress={() => {
                leaderId.set("codex-helper");
                sync();
              }}
            />
            <Button
              label="Narrow sidebar"
              onPress={() => {
                narrow.set(true);
              }}
            />
          </View>
          <View testID="host-calls">
            <Button label={calls().join("\n") || "none"} onPress={() => {}} />
          </View>
          <View style={{ ...row, flex: 1, alignItems: "stretch" }}>
            <View
              testID="leader-list"
              style={{
                width: sidebar() ?? "100%",
                alignSelf: "stretch",
              }}
            >
              <ChatList
                layout={layout()}
                width={sidebar()}
                selected={selected()}
                onConversation={selected.set}
                onCreate={() => {}}
                onArchived={() => {}}
                onPalette={() => {}}
                taskLinks={createTaskLinks(host, () => {})}
              />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <View testID="leader-settings" style={{ flex: 1, minWidth: 0 }}>
                <LeaderSettings phone={layout() === "phone"} />
              </View>
              <View testID="other-runtime">
                <RuntimeButton
                  current={leaderId()}
                  machineId="m-dev"
                  onSelect={() => {}}
                />
              </View>
            </View>
          </View>
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}

mount(() => <Fixture />);
