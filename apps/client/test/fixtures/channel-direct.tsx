import { Palette, Screen, type Layout } from "../../src/ui";
import type { ChannelView } from "@yuki/client-contracts";
import { colorScheme, mount, View, windowSize, signal, Text } from "nsh";
import { palette } from "../../src/components";
import { ChannelsSettings } from "../../src/pages/settings/channels/channels";
import { createHost, Host } from "../../src/services/host";
import { AgentEditor } from "../../src/pages/settings/agents/editor";

function Fixture() {
  const host = createHost();
  const c = () => palette(colorScheme());
  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const opened = signal("");
  const editor = signal("");
  let defaultId = "";
  let account: ChannelView | undefined;
  const publish = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "agents.setDefault",
        "agents.update",
        "agents.runtimes",
        "channels.add",
        "channels.pair",
        "channels.confirmPair",
        "channels.rejectPair",
        "channels.update",
        "channels.setEnabled",
      ],
      targets: {
        ...state.targets,
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: ["Ada", "Lin"].map((name) => ({
              id: name,
              name,
              runtime: "claude",
              machineId: "local",
              isDefault: defaultId === name,
              instructions: "",
              persona: "",
              plugins: [],
              avatarSeeds: [],
              model: null,
              thinkingLevel: null,
              status: "idle",
            })),
          },
        },
        machines: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "local",
                kind: "primary",
                name: "Studio",
                status: "online",
              },
            ],
          },
        },
        channels: {
          version: 1,
          revisions: {},
          sections: { list: account ? [account] : [] },
        },
        conversations: { version: 1, revisions: {}, sections: { list: [] } },
      },
    }));
  };
  publish();
  host.call = async <T,>(_target: string, action: string, args?: unknown) => {
    const data = args as {
      agentId: string;
      platform: ChannelView["platform"];
      name: string;
      runtime: string;
      ids: boolean;
      conversationId?: string;
    };
    if (action === "setDefault") {
      defaultId = data.agentId;
    }
    if (action === "runtimes") {
      return {
        ids: ["claude", "codex"],
        runtimes: data.ids
          ? []
          : [
              {
                id: data.runtime,
                label: data.runtime,
                installed: true,
                models: [{ id: "standard", name: "Standard" }],
              },
            ],
      } as T;
    }
    if (
      action === "add" &&
      (data.conversationId === undefined || data.conversationId === "") &&
      data.agentId === defaultId
    ) {
      account = {
        id: "a",
        agentId: defaultId,
        platform: data.platform,
        name: data.name,
        conversationId: "",
        allowedSenders: [],
        mirror: true,
        enabled: true,
        tokenSet: true,
        status: "connected",
        lastMessageAt: null,
        lastError: null,
        droppedCount: 0,
        createdAt: 1,
        updatedAt: 1,
      };
    }
    if (action === "pair" && account) {
      account = {
        ...account,
        pairing: { code: "YUKI-01A2B3C4DE", expiresAt: Date.now() + 900_000 },
      };
      setTimeout(() => {
        if (account?.pairing) {
          account = {
            ...account,
            pairing: { ...account.pairing, senderId: "10482" },
          };
          publish();
        }
      }, 1200);
    }
    if (
      action === "rejectPair" &&
      account &&
      JSON.stringify(args) ===
        JSON.stringify({
          channelId: "a",
          code: "YUKI-01A2B3C4DE",
          senderId: "10482",
        })
    ) {
      delete account.pairing;
      account = { ...account };
    }
    if (action === "confirmPair" && account) {
      delete account.pairing;
      account = {
        ...account,
        allowedSenders: ["10482"],
        chats: [
          { senderId: "10482", conversationId: "ada-chat", unavailable: false },
        ],
        lastMessageAt: Date.now(),
        lastReplyAt: Date.now(),
      };
    }
    if (action === "setEnabled" && account) {
      account = { ...account, replyError: "missing_scope" };
    }
    publish();
    return {} as T;
  };
  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Screen.Provider value={layout}>
          <View
            style={{
              flex: 1,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: c().canvas,
            }}
          >
            <View
              style={{
                width: "100%",
                maxWidth: layout() === "desktop" ? 560 : 800,
                height: layout() === "desktop" ? 576 : "100%",
              }}
            >
              <ChannelsSettings
                phone={layout() === "phone"}
                onAgent={editor.set}
                onConversation={opened.set}
                onBack={() => {}}
              />
              <If when={opened()}>
                <Text>{opened()}</Text>
              </If>
              <If when={editor()}>
                {(id) => (
                  <AgentEditor
                    id={id()}
                    phone={layout() === "phone"}
                    tablet={layout() === "tablet"}
                    onClose={() => {
                      editor.set("");
                    }}
                  />
                )}
              </If>
            </View>
          </View>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}
mount(() => <Fixture />);
