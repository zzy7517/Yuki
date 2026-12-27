import type {
  AgentView,
  ChatNamingSettings,
  ConversationResults,
  MachineView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View } from "nsh";
import { ChatSettings } from "../../src/pages/settings/chats";
import { createHost, Host } from "../../src/services/host";

const here = {
  id: "machine-here",
  kind: "primary",
  name: "This computer",
  status: "online",
  os: "macos",
} as unknown as MachineView;

const lab = {
  id: "machine-lab",
  kind: "ssh",
  name: "lab",
  status: "online",
  os: "linux",
} as unknown as MachineView;

const agent = (id: string, name: string, machineId: string | null) =>
  ({ id, name, machineId }) as unknown as AgentView;

const AGENTS = [
  agent("a-ada", "Ada", null),
  agent("a-bob", "Bob", "machine-lab"),
];

const NAMING: ChatNamingSettings = {
  mode: "derived",
  agentId: null,
  model: null,
};

/**
 * Settings › Chats, over one of three hosts (`urlScheme` picks it): `naming` keeps the settings
 * and both actions; `empty` keeps neither section nor a stored value, which is a host that has
 * the action and nothing set yet; `old` has no such action at all.
 */
function Fixture() {
  const page = UrlScheme.url()?.split("/").at(-1) ?? "naming";
  const host = createHost();
  const calls = signal<string[]>([]);
  const suggestions = signal(false);
  const naming = signal<ChatNamingSettings | undefined>(
    page === "empty"
      ? undefined
      : page === "try-fail" || page === "try-empty"
        ? { ...NAMING, mode: "refined", agentId: "a-bob" }
        : page === "deleted-agent"
          ? { ...NAMING, mode: "refined", agentId: "a-gone" }
          : page === "legacy"
            ? NAMING
            : { ...NAMING, adhdMode: false },
  );
  const draw = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      // An older host has its other actions, and none of these.
      ops:
        page === "old"
          ? ["conversations.update"]
          : [
              "conversations.setSettings",
              "conversations.tryTitle",
              ...(page === "suggestions"
                ? [
                    "conversations.suggestReply",
                    "conversations.setReplySuggestions",
                  ]
                : []),
            ],
      targets: {
        ...state.targets,
        agents: { version: 1, revisions: {}, sections: { list: AGENTS } },
        machines: {
          version: 1,
          revisions: {},
          sections: { list: [here, lab] },
        },
        conversations: {
          version: 1,
          revisions: {},
          sections: {
            list: [],
            replySuggestions: suggestions(),
            ...(naming() === undefined ? {} : { settings: naming() }),
          },
        },
      },
    }));
  };
  draw();
  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((log) => [
      ...log,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    if (action === "setReplySuggestions") {
      suggestions.set(
        Boolean(
          args && typeof args === "object" && "enabled" in args && args.enabled,
        ),
      );
      draw();
      return { enabled: suggestions() } as T;
    }
    if (action === "setSettings") {
      naming.set({ ...(naming() ?? NAMING), ...(args as ChatNamingSettings) });
      draw();
      return { settings: naming() } as T;
    }
    if (page === "try-fail") {
      return {
        title: null,
        elapsedMs: 420,
        error: "the model is not signed in",
      } as ConversationResults["tryTitle"] as T;
    }
    if (page === "try-empty") {
      return {
        title: null,
        elapsedMs: 310,
      } as ConversationResults["tryTitle"] as T;
    }
    return {
      title: "Fix the login bug",
      elapsedMs: 1250,
    } as ConversationResults["tryTitle"] as T;
  };
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{`Calls: ${calls().join(" | ")}`}</Text>
        <ChatSettings />
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
