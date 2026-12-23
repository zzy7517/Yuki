import type {
  AgentView,
  MemberView,
  QuickMessageView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import type { Layout } from "../../src/components";
import { Palette, palette, Screen } from "../../src/components";
import { Composer } from "../../src/pages/chat/composer";
import { createHost, Host } from "../../src/services/host";
import { setSettingsOpener } from "../../src/services/settings-opener";

const QUICK_MESSAGES: QuickMessageView[] = [
  {
    id: "qm-review",
    title: "Code review",
    content: "Please review this diff carefully.",
    position: 0,
    createdAt: 1000,
    updatedAt: 1000,
  },
  {
    id: "qm-test",
    title: "Run tests",
    content: "Run the targeted unit tests and summarize failures.",
    position: 1,
    createdAt: 2000,
    updatedAt: 2000,
  },
];

const AGENT: AgentView = {
  id: "ada",
  name: "Ada",
  instructions: "",
  persona: "",
  runtime: "codex",
  model: "codex:gpt-5.2",
  thinkingLevel: null,
  machineId: null,
  plugins: [],
  skippedPlugins: [],
  systemRole: null,
  avatarSeed: null,
  avatarSeeds: [],
  home: "/workspace/setsuna",
  homeProjectId: "proj-1",
  status: "idle",
  createdAt: 1000,
  updatedAt: 1000,
};

const MEMBERS: MemberView[] = [
  {
    agentId: "ada",
    status: "idle",
    sessionId: "sess-1",
    lastSeq: 0,
  },
];

function Fixture() {
  const mode = UrlScheme.url()?.split("/").at(-1) ?? "populated";
  const host = createHost();
  host.address.set({ origin: `http://qm-fixture-${mode}.invalid` });
  const calls = signal<string[]>([]);
  const openedSettings = signal("");
  setSettingsOpener((section) => openedSettings.set(section ?? "Agents"));

  const items = mode === "empty" || mode === "old" ? [] : QUICK_MESSAGES;
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops:
      mode === "old"
        ? ["conversations.send", "conversations.commands"]
        : [
            "conversations.send",
            "conversations.commands",
            "quickMessages.list",
            "quickMessages.create",
          ],
    targets: {
      ...state.targets,
      agents: { version: 1, revisions: {}, sections: { list: [AGENT] } },
      quickMessages: {
        version: 1,
        revisions: {},
        sections: { list: items },
      },
    },
  }));

  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((log) => [
      ...log,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    if (target === "conversations" && action === "send") {
      return {
        message: {
          id: "m-sent",
          conversationId: "conv-1",
        },
      } as T;
    }
    if (target === "conversations" && action === "commands") {
      return { commands: [], status: "ready" } as T;
    }
    return {} as T;
  };

  const layout = (): Layout => {
    const width = windowSize().width;
    return width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  };

  return (
    <Palette.Provider value={() => palette("light", "default")}>
      <Screen.Provider value={layout}>
        <Host.Provider value={host}>
          <View style={{ flex: 1, justifyContent: "flex-end" }}>
            <Text testID="calls-log">{`Calls: ${calls().join(" | ")}`}</Text>
            <Text testID="settings-log">{`Settings: ${openedSettings()}`}</Text>
            <Composer
              id={`conv-${mode}`}
              name="Ada"
              members={MEMBERS}
              leader="ada"
              group={false}
              commandsEnabled
              tablet={layout() === "tablet"}
              phone={layout() === "phone"}
              writing={false}
              held={[]}
            />
          </View>
        </Host.Provider>
      </Screen.Provider>
    </Palette.Provider>
  );
}

mount(Fixture);
