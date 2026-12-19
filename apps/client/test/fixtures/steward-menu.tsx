import type {
  ConversationSummary,
  MemberView,
  MessageView,
} from "@eta/client-contracts";
import type { PaletteId } from "../../src/components/palettes";
import {
  colorScheme,
  mount,
  signal,
  Storage,
  UrlScheme,
  View,
  windowSize,
} from "nsh";
import { Palette, palette } from "../../src/components";
import { Skin } from "../../src/components/window-style";
import { NotificationHost } from "../../src/components/notifications";
import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

const oneMember: MemberView[] = [
  { agentId: "ada", sessionId: null, lastSeq: 0, status: "idle" },
];
const twoMembers: MemberView[] = [
  ...oneMember,
  { agentId: "ben", sessionId: null, lastSeq: 0, status: "idle" },
];

const message = (
  seq: number,
  author: MessageView["author"],
  text: string,
): MessageView => ({
  id: `m${seq}`,
  conversationId: "group",
  seq,
  kind: "message",
  author,
  status: "done",
  revision: 1,
  agentId: author === "agent" ? "ada" : null,
  text,
  thinking: "",
  rootMessageId: null,
  replyToId: null,
  mentions: [],
  createdAt: 0,
  updatedAt: 0,
  data: {},
});

function Fixture(props: {
  initialSteward: string | null;
  paletteId: PaletteId;
  failSteward: boolean;
  agentHome: boolean;
  /** A bot (one member) rather than a chat of several; "?members=one" or Storage "members". */
  oneMember: boolean;
}) {
  const host = createHost();
  const members = props.oneMember ? oneMember : twoMembers;
  const steward = signal<string | null>(props.initialSteward);
  const calls = signal<string[]>([]);
  const projectId = props.agentHome ? "home-ada" : "project";
  const activeMembers: MemberView[] = props.agentHome ? [members[0]!] : members;

  const summary = (): ConversationSummary => ({
    id: "group",
    projectId,
    kind: "group",
    name: "Website redesign",
    archived: false,
    stewardId: steward(),
    participants: activeMembers,
    lastSeq: 2,
    readSeq: 2,
    unread: 0,
    preview: "",
    lastMessageAt: null,
    createdAt: 0,
    updatedAt: 0,
  });

  const syncConversation = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      targets: {
        ...state.targets,
        projects: {
          version: 1,
          revisions: {},
          sections: {
            list: props.agentHome
              ? [
                  {
                    id: "home-ada",
                    machineId: "m-local",
                    path: "/home/user/.yuki/agents/ada",
                    display: "~/.yuki/agents/ada",
                    name: "Ada",
                    kind: "agent_home",
                    ownerAgentId: "ada",
                    archived: false,
                    createdAt: 0,
                    updatedAt: 0,
                  },
                ]
              : [],
          },
        },
        agents: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "ada",
                name: "Ada",
                runtime: "claude",
                machineId: "m-local",
              },
              {
                id: "ben",
                name: "Ben",
                runtime: "claude",
                machineId: "m-local",
              },
              {
                id: "cara",
                name: "Cara",
                runtime: "claude",
                machineId: "m-far",
              },
              ...Array.from({ length: 28 }, (_, index) => ({
                id: `agent-${index}`,
                name: `Agent ${String(index).padStart(2, "0")}`,
              })),
              { id: "zed", name: "Zed" },
            ],
          },
        },
        conversations: {
          version: 1,
          revisions: {},
          sections: { list: [summary()] },
        },
        "conversations.group": {
          version: 1,
          revisions: {},
          sections: {
            info: {
              id: "group",
              projectId,
              kind: "group",
              name: "Website redesign",
              stewardId: steward(),
              archived: false,
              createdAt: 0,
              updatedAt: 0,
            },
            members: activeMembers,
            timeline: {
              messages: [
                message(1, "user", "Check the header chip hover."),
                message(2, "agent", "Looking at it now."),
              ],
              hasMore: false,
              held: [],
            },
          },
        },
      },
    }));
  };

  syncConversation();
  host.address.set({ origin: "http://example.invalid" });
  host.call = async <T,>(target: string, action: string, payload?: unknown) => {
    calls.update((list) => [...list, `${target}.${action}`]);
    if (target === "conversations" && action === "setSteward") {
      if (props.failSteward) {
        throw new Error("Failed to set steward");
      }
      const next = (payload as { agentId: string | null }).agentId;
      steward.set(next);
      syncConversation();
    }
    return {} as T;
  };

  const c = () => palette(colorScheme(), props.paletteId);
  const noop = () => {};

  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Skin.Provider value={() => props.paletteId}>
          <View style={{ flex: 1, backgroundColor: c().canvas }}>
            <Conversation
              id="group"
              // A phone's own bar and sheet where the window is one: the picker is drawn the same
              // way on every layout.
              layout={windowSize().width < 600 ? "phone" : "desktop"}
              onTask={noop}
              onRelatedTask={noop}
              onAccessLost={noop}
              onCloseTask={noop}
            />
            <NotificationHost />
          </View>
        </Skin.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

async function main() {
  const url = UrlScheme.url();
  const params = new URLSearchParams(
    url && url.includes("?") ? url.slice(url.indexOf("?")) : "",
  );
  const rawSteward =
    params.get("steward") ?? (await Storage.getItem("steward"));
  const rawPalette =
    params.get("palette") ?? (await Storage.getItem("palette"));
  const rawFail =
    params.get("failSteward") ?? (await Storage.getItem("failSteward"));
  const rawHome = params.get("home") ?? (await Storage.getItem("home"));
  const rawMembers =
    params.get("members") ?? (await Storage.getItem("members"));
  const initialSteward = rawSteward === "none" ? null : (rawSteward ?? "ada");
  const paletteId = (rawPalette as PaletteId | null) ?? "default";
  const failSteward = rawFail === "true";
  const agentHome = rawHome === "true";
  mount(() => (
    <Fixture
      initialSteward={initialSteward}
      paletteId={paletteId}
      failSteward={failSteward}
      agentHome={agentHome}
      oneMember={rawMembers === "one"}
    />
  ));
}

void main();
