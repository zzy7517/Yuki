import { grow, Label, Screen, space } from "../../src/ui";
import type {
  AgentView,
  ConversationSummary,
  ProjectView,
} from "@yuki/client-contracts";
import { mount, UrlScheme, View } from "nsh";

import { ChatList } from "../../src/navigation/chat-list";
import { createHost, Host, relativeTime } from "../../src/services/host";

const agentTemplate: Omit<AgentView, "id" | "name" | "systemRole"> = {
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

const agents: AgentView[] = [
  { ...agentTemplate, id: "ada", name: "Ada", systemRole: null },
  { ...agentTemplate, id: "bo", name: "Bo", systemRole: null },
  { ...agentTemplate, id: "captain", name: "Captain", systemRole: "captain" },
];

const projects: ProjectView[] = [
  {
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
  },
];

const list = <T,>(items: T[]) => ({
  version: 1,
  revisions: {},
  sections: { list: items },
});
const noop = () => {};
function Fixture(props: { showRefs: boolean }) {
  const now = Date.now();
  const times = [
    now - 10_000,
    now - 30 * 60_000,
    now - 12 * 3_600_000,
    now - 2 * 86_400_000,
  ] as const;

  const conversations: ConversationSummary[] = [
    {
      id: "c1",
      projectId: "p1",
      kind: "group",
      name: "Mobile layout verification and QA thread",
      archived: false,
      stewardId: null,
      participants: [
        { agentId: "ada", sessionId: null, lastSeq: 0, status: "idle" },
      ],
      lastSeq: 1,
      readSeq: 1,
      unread: 0,
      preview: "Verified phone spacing across row headers and badges",
      lastMessageAt: times[0],
      createdAt: times[0],
      updatedAt: times[0],
    },
    {
      id: "c2",
      projectId: "p1",
      kind: "group",
      name: "Release coordination with long conversation title",
      archived: false,
      stewardId: null,
      participants: [
        { agentId: "ada", sessionId: null, lastSeq: 0, status: "idle" },
        { agentId: "bo", sessionId: null, lastSeq: 0, status: "idle" },
      ],
      lastSeq: 3,
      readSeq: 1,
      unread: 2,
      preview: "Checking unread dot alignment beside multi-char timestamps",
      lastMessageAt: times[1],
      createdAt: times[1],
      updatedAt: times[1],
    },
    {
      id: "c3",
      projectId: "p1",
      kind: "group",
      name: "Design system token cleanup for mobile rows",
      archived: false,
      stewardId: null,
      participants: [
        { agentId: "bo", sessionId: null, lastSeq: 0, status: "idle" },
      ],
      lastSeq: 1,
      readSeq: 1,
      unread: 0,
      preview: "Auditing narrow phone containers for text wrapping",
      lastMessageAt: times[2],
      createdAt: times[2],
      updatedAt: times[2],
    },
    {
      id: "c4",
      projectId: "p1",
      kind: "group",
      name: "Client runtime localization and date formatting",
      archived: false,
      stewardId: null,
      participants: [
        { agentId: "ada", sessionId: null, lastSeq: 0, status: "idle" },
      ],
      lastSeq: 1,
      readSeq: 1,
      unread: 0,
      preview: "Short month-day timestamps must stay on one line",
      lastMessageAt: times[3],
      createdAt: times[3],
      updatedAt: times[3],
    },
  ];

  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      agents: list(agents),
      projects: list(projects),
      conversations: list(conversations),
      captain: { version: 1, revisions: {}, sections: { operations: [] } },
      routines: list([]),
    },
  }));

  return (
    <Screen.Provider value={() => "phone"}>
      <Host.Provider value={host}>
        <View style={{ flex: 1 }}>
          <View testID="list-root" style={grow}>
            <ChatList
              layout="phone"
              selected=""
              onConversation={noop}
              onCreate={noop}
              onArchived={noop}
              onPalette={noop}
            />
          </View>
          <If when={props.showRefs}>
            <View
              testID="time-refs"
              style={{
                alignItems: "flex-start",
                paddingHorizontal: space[16],
                paddingVertical: space[4],
              }}
            >
              <Each of={[...times]}>
                {(at) => (
                  <Label variant="caption" tone="muted" lines={1}>
                    {relativeTime(at())}
                  </Label>
                )}
              </Each>
            </View>
          </If>
        </View>
      </Host.Provider>
    </Screen.Provider>
  );
}

mount(() => <Fixture showRefs={UrlScheme.url()?.endsWith("/refs") === true} />);
