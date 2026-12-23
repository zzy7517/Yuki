import type {
  AgentView,
  MemberView,
  QuickMessageView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import type { Layout } from "../../src/components";
import { Palette, palette, Screen } from "../../src/components";
import { Composer } from "../../src/pages/chat/composer";
import { openComposerDraft } from "../../src/pages/chat/composer-draft";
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

const SLASH_QUICK_MESSAGES: QuickMessageView[] = [
  {
    id: "qm-clear",
    title: "Clear context",
    content: "/clear",
    position: 0,
    createdAt: 1000,
    updatedAt: 1000,
  },
  {
    id: "qm-pause-goal",
    title: "Pause goal",
    content: "/goal pause",
    position: 1,
    createdAt: 2000,
    updatedAt: 2000,
  },
];

const GROUP_QUICK_MESSAGES: QuickMessageView[] = [
  {
    id: "qm-plain",
    title: "Plain note",
    content: "Share a brief progress update.",
    position: 0,
    createdAt: 1000,
    updatedAt: 1000,
  },
  {
    id: "qm-unknown",
    title: "Unknown mention",
    content: "@Ghost please inspect this.",
    position: 1,
    createdAt: 2000,
    updatedAt: 2000,
  },
  {
    id: "qm-busy",
    title: "Busy worker",
    content: "@Bo please inspect this.",
    position: 2,
    createdAt: 3000,
    updatedAt: 3000,
  },
];

function makeAgent(id: string, name: string): AgentView {
  return {
    id,
    name,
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
}

const ADA = makeAgent("ada", "Ada");
const BO = makeAgent("bo", "Bo");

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
  const origin = `http://qm-fixture-${mode}.invalid`;
  host.address.set({ origin });
  const calls = signal<string[]>([]);
  const openedSettings = signal("");
  setSettingsOpener((section) => openedSettings.set(section ?? "Agents"));

  const items =
    mode === "empty" || mode === "old" || mode === "readonly"
      ? []
      : mode === "slash"
        ? SLASH_QUICK_MESSAGES
        : mode === "group"
          ? GROUP_QUICK_MESSAGES
          : QUICK_MESSAGES;

  const ops =
    mode === "old"
      ? ["conversations.send", "conversations.commands"]
      : mode === "readonly"
        ? ["conversations.send", "conversations.commands", "quickMessages.list"]
        : [
            "conversations.send",
            "conversations.commands",
            "conversations.resetContext",
            "sessions.setGoal",
            "quickMessages.list",
            "quickMessages.create",
          ];

  host.state.update((state) => ({
    ...state,
    status: "open",
    ops,
    targets: {
      ...state.targets,
      agents: { version: 1, revisions: {}, sections: { list: [ADA, BO] } },
      quickMessages: {
        version: 1,
        revisions: {},
        sections: { list: items },
      },
      "sessions.sess-1": {
        version: 1,
        revisions: {},
        sections: {
          liveFacts: {
            effort: null,
            serviceTier: null,
            goals: true,
            attribution: "none",
          },
          nativeGoal: {
            objective: "Ship quick messages",
            status: "active",
            tokenBudget: null,
          },
        },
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
          conversationId: `conv-${mode}`,
        },
      } as T;
    }
    if (target === "conversations" && action === "commands") {
      return { commands: [], status: "ready" } as T;
    }
    if (target === "sessions" && action === "setGoal") {
      return { set: true } as T;
    }
    return {} as T;
  };

  const draft = openComposerDraft(origin, `conv-${mode}`);
  if (mode === "rewinding") draft.rewinding.set("msg-1");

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
              draft={draft}
              name="Ada"
              members={MEMBERS}
              leader="ada"
              group={mode === "group" || mode === "slash"}
              addressable={
                mode === "group"
                  ? [
                      { id: "ada", name: "Ada" },
                      { id: "bo", name: "Bo", busyIn: "Other topic" },
                    ]
                  : undefined
              }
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
