import type {
  AgentView,
  ConversationSummary,
  ProjectView,
} from "@yuki/client-contracts";
import type { Layout } from "../../src/components";
import { colorScheme, mount, Storage, View } from "nsh";
import { palette, Palette } from "../../src/components";
import { space } from "../../src/components/tokens";
import { NavItem } from "../../src/navigation/sidebar";
import { ChatList } from "../../src/navigation/chat-list";
import { PhoneNavigation } from "../../src/navigation/phone-tabs";
import { createHost, Host } from "../../src/services/host";
import { chatUnreadTotal } from "../../src/services/unread";
import { Label } from "../../src/components";

const agent: AgentView = {
  id: "ada",
  name: "Ada",
  systemRole: null,
  instructions: "",
  persona: "",
  model: "claude-sonnet",
  runtime: "codex",
  thinkingLevel: null,
  machineId: null,
  plugins: [],
  skippedPlugins: [],
  avatarSeed: null,
  avatarSeeds: [],
  home: "",
  homeProjectId: "p1",
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
};

const project: ProjectView = {
  id: "p1",
  machineId: "m1",
  path: "/workspace/eta",
  display: "~/workspace/eta",
  name: "eta",
  kind: "project",
  ownerAgentId: null,
  archived: false,
  createdAt: 0,
  updatedAt: 0,
};

function chat(
  id: string,
  name: string,
  unread: number,
  archived = false,
): ConversationSummary {
  return {
    id,
    projectId: "p1",
    kind: "group",
    name,
    archived,
    stewardId: null,
    participants: [
      { agentId: "ada", sessionId: null, lastSeq: 0, status: "idle" },
    ],
    lastSeq: unread,
    readSeq: 0,
    unread,
    preview: "A reply",
    lastMessageAt: Date.UTC(2026, 10, 28, 11, 0),
    createdAt: 0,
    updatedAt: 0,
  };
}

function Fixture(props: { layout: Layout }) {
  const host = createHost();
  const list = <T,>(items: T[]) => ({
    version: 1,
    revisions: {},
    sections: { list: items },
  });
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      agents: list([agent]),
      projects: list([project]),
      conversations: list([
        chat("c2", "Release coordination with a long title", 2),
        chat("c100", "Launch notes", 100),
        chat("c0", "Quiet chat", 0),
        chat("c9", "Old chat", 9, true),
      ]),
      inbox: list([]),
      tasks: list([]),
      captain: { version: 1, revisions: {}, sections: { operations: [] } },
      routines: list([]),
    },
  }));
  const noop = () => {};
  const phone = props.layout === "phone";
  const total = () => chatUnreadTotal(host.conversations());
  return (
    <Palette.Provider value={() => palette(colorScheme())}>
      <Host.Provider value={host}>
        <View style={{ flex: 1, padding: space[8] }}>
          <View testID="chat-total">
            <Label>{String(total())}</Label>
          </View>
          <If
            when={phone}
            else={
              <NavItem
                item={["chat", "chat", "chat"]}
                layout="desktop"
                count={total()}
                selected
                onPress={noop}
              />
            }
          >
            <PhoneNavigation page="chat" onNavigate={noop} />
          </If>
          <View style={{ width: phone ? "100%" : 320, flex: 1 }}>
            <ChatList
              layout={props.layout}
              selected=""
              onConversation={noop}
              onCreate={noop}
              onArchived={noop}
              onPalette={noop}
            />
          </View>
        </View>
      </Host.Provider>
    </Palette.Provider>
  );
}

void Storage.getItem("layout").then((layout) =>
  mount(() => <Fixture layout={layout === "phone" ? "phone" : "desktop"} />),
);
