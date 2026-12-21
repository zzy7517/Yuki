import type {
  ConversationInfo,
  ConversationUsage,
  MemberView,
} from "@yuki/client-contracts";
import { mount, signal, View, windowSize } from "nsh";
import type { Layout } from "../../src/components";
import { Button, Screen } from "../../src/components";
import { PhoneConversationInfo } from "../../src/pages/chat/conversation-info";
import { ConversationMembers } from "../../src/pages/chat/member-list";
import { useSessionDetails } from "../../src/pages/chat/session-details";
import { ComposerStatusBar } from "../../src/pages/chat/prompt-composer";
import { createHost, Host } from "../../src/services/host";

function layoutOf(width: number): Layout {
  return width >= 1200 ? "desktop" : width >= 600 ? "tablet" : "phone";
}

const now = Date.now();

const info: ConversationInfo = {
  id: "conv-group",
  name: "Design sync",
  kind: "group",
  projectId: "proj-1",
  stewardId: "ada",
  archived: false,
  goal: "",
  decided: "",
  readSeq: 0,
  lastSeq: 0,
  createdAt: now - 600_000,
  updatedAt: now - 10_000,
};

const members: MemberView[] = [
  {
    agentId: "ada",
    sessionId: "sess-ada",
    status: "idle",
  } as MemberView,
  {
    agentId: "bo",
    sessionId: "sess-bo",
    status: "idle",
  } as MemberView,
];

const convUsage: ConversationUsage = {
  conversationId: "conv-group",
  requests: 5,
  input: 30_000,
  output: 8_000,
  cacheRead: 70_000,
  cacheWrite: 2_000,
  reasoning: null,
  total: 110_000,
  cost: 0.415,
  unpriced: 1,
  unpricedTokens: 10_000,
  cacheReportedPrompt: 92_000,
  cacheReportedRead: 70_000,
  cacheSavings: 0.28,
  members: [
    {
      agentId: "ada",
      requests: 3,
      input: 20_000,
      output: 6_000,
      cacheRead: 70_000,
      cacheWrite: 2_000,
      reasoning: null,
      total: 98_000,
      cost: 0.415,
      unpriced: 0,
      cacheReportedPrompt: 92_000,
      cacheReportedRead: 70_000,
      cacheSavings: 0.28,
    },
    {
      agentId: "bo",
      requests: 2,
      input: 10_000,
      output: 2_000,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: null,
      total: 12_000,
      cost: null,
      unpriced: 1,
      cacheReportedPrompt: 0,
      cacheReportedRead: 0,
      cacheSavings: 0,
    },
  ],
};

function Fixture() {
  const host = createHost();
  const activeAgent = signal<"ada" | "bo" | "cy">("ada");
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      agents: {
        version: 1,
        revisions: {},
        sections: {
          list: [
            { id: "ada", name: "Ada", model: "claude:claude-opus-5" },
            { id: "bo", name: "Bo", model: "custom:local-ft" },
            { id: "cy", name: "Cy", model: "claude:claude-sonnet-4" },
          ],
        },
      },
      projects: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "proj-1", name: "Yuki", kind: "project" }] },
      },
      "conversations.conv-group": {
        version: 1,
        revisions: {},
        sections: { info, members, timeline: [], usage: convUsage },
      },
      "sessions.sess-ada": {
        version: 1,
        revisions: {},
        sections: {
          context: {
            session: "sess-ada",
            source: "oar",
            model: "claude:claude-opus-5",
            used: 64_000,
            window: 200_000,
            observedAt: now,
            compactedAt: null,
            reason: null,
            runId: "run-1",
            observation: "live",
          },
          spend: {
            input: { value: 20_000, coverage: "complete" },
            output: { value: 6_000, coverage: "complete" },
            cache: { value: 72_000, coverage: "complete" },
          },
          tools: [],
        },
      },
      "sessions.sess-bo": {
        version: 1,
        revisions: {},
        sections: {
          context: {
            session: "sess-bo",
            source: "oar",
            model: "custom:local-ft",
            used: 10_000,
            window: 100_000,
            observedAt: now,
            compactedAt: null,
            reason: null,
            runId: "run-1",
            observation: "live",
          },
          spend: {
            input: { value: 10_000, coverage: "complete" },
            output: { value: 2_000, coverage: "complete" },
            cache: null,
          },
          tools: [],
        },
      },
    },
  }));
  const layout = () => layoutOf(windowSize().width);
  const activeSession = () =>
    activeAgent() === "ada"
      ? "sess-ada"
      : activeAgent() === "bo"
        ? "sess-bo"
        : undefined;
  const noop = () => {};
  function StatusBar() {
    const details = useSessionDetails(info.id, activeAgent, activeSession);
    return (
      <ComposerStatusBar
        details={details}
        rateSessionId={activeSession()}
        narrow={layout() === "phone"}
        expandedDetail={null}
        onToggleDetail={noop}
      />
    );
  }
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1, gap: 8 }}>
          <View style={{ flexDirection: "row", gap: 4 }}>
            <Button label="Use Ada" onPress={() => activeAgent.set("ada")} />
            <Button label="Use Bo" onPress={() => activeAgent.set("bo")} />
            <Button label="Use Cy" onPress={() => activeAgent.set("cy")} />
          </View>
          <StatusBar />
          <If
            when={layout() === "phone"}
            else={
              <View style={{ width: 400, flex: 1 }}>
                <ConversationMembers
                  members={members}
                  group
                  info={info}
                  leaderId={activeAgent()}
                  expandedSession=""
                  onToggleSteps={noop}
                  onInvite={noop}
                  onRemove={noop}
                />
              </View>
            }
          >
            <PhoneConversationInfo
              id={info.id}
              name={info.name}
              projects={["Yuki"]}
              members={members}
              leaderId={activeAgent()}
              onClose={noop}
              onInspect={noop}
              onTask={noop}
            />
          </If>
        </View>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
