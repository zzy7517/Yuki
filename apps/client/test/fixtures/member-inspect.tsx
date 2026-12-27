import type { Layout } from "../../src/ui";
import type { AgentView, ConversationSummary } from "@yuki/client-contracts";
import { memberSnapshot } from "../../../../test/fixtures/member-context";

import { mount, Storage, View, windowSize } from "nsh";
import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

/**
 * Group "Website redesign", one member per state of a member's Inspect:
 * - Ada: a session with a two-block prompt, two tools and a finished run;
 * - Cody (Claude Code): a session whose view carries the host's side of the prompt and tools;
 * - Dana: a session the host cannot open (`target:missing`);
 * - Eve: a session whose view has no `prompt` and no `tools` yet;
 * - Fay: a session whose view has not arrived (its `resync` never answers).
 */
const participant = (agentId: string) => ({
  agentId,
  sessionId: `s-${agentId}`,
  lastSeq: 0,
  status: "idle" as const,
});

const summary: ConversationSummary = {
  id: "group",
  projectId: "project",
  kind: "group",
  name: "Website redesign",
  archived: false,
  stewardId: "ada",
  participants: ["ada", "cody", "dana", "eve", "fay"].map(participant),
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
};

const agent = (id: string, name: string, runtime?: string) =>
  ({ id, name, runtime }) as AgentView;

const state = (sections: Record<string, unknown>) => ({
  sections,
  revisions: {},
  version: 0,
});

const transcript = {
  messages: [
    {
      entryId: "e1",
      seq: 1,
      at: 1,
      message: { role: "user", content: "check the OG image" },
    },
    {
      entryId: "e2",
      seq: 2,
      at: 2,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "The OG image is 1200×630." }],
      },
    },
  ],
};

const prompt = {
  stableChars: 30,
  adaptiveChars: 12,
  sections: [
    { name: "base", stable: true, text: "You are Ada, a careful helper." },
    { name: "memory", stable: false, text: "Prefers short." },
  ],
};

const tools = [
  {
    name: "esmrun",
    description:
      "Run JavaScript in this session's realm.\nThe last expression is the result.",
  },
  { name: "mention", description: "Say something to other members." },
];

/**
 * Which member the phone's info sheet inspects: the chat's own active agent, the one its header
 * and composer are about. A test names the member whose Context it reads.
 */
function Fixture(props: { directAgentId?: string | undefined }) {
  const host = createHost();
  const active = props.directAgentId;
  const chat: ConversationSummary =
    active === undefined
      ? summary
      : {
          ...summary,
          type: "project",
          directAgentId: active,
          leaderId: active,
          stewardId: active,
        };
  host.state.update((s) => ({
    ...s,
    status: "open",
    ops: ["conversations.inventory"],
    missing: { ...s.missing, "sessions.s-dana": true },
    targets: {
      ...s.targets,
      conversations: state({ list: [chat] }),
      agents: state({
        list: [
          agent("ada", "Ada"),
          agent("cody", "Cody", "claude"),
          agent("dana", "Dana"),
          agent("eve", "Eve"),
          agent("fay", "Fay"),
        ],
      }),
      "sessions.s-ada": state({
        ...memberSnapshot("s-ada", "acp"),
        transcript,
        prompt,
        tools,
        model: { id: "fake:fake-model", thinkingLevel: "off" },
      }),
      "sessions.s-cody": state({ transcript, prompt, tools }),
      "sessions.s-eve": state({ transcript: { messages: [] } }),
      "conversations.group": state({
        info: chat,
        timeline: { messages: [], hasMore: false, held: [] },
      }),
    },
  }));
  host.address.set({ origin: "http://example.invalid" });
  host.call = (async (_target: string, action: string, args: unknown) => {
    const session = (args as { session?: string } | undefined)?.session;
    if (action === "inventory") {
      const input = args as {
        projectId: string;
        agentId: string;
        kind: string;
      };
      return {
        kind: "ok",
        view: "all",
        items: [
          { name: [input.agentId, input.projectId, input.kind].join("-") },
        ],
      };
    }
    if (action === "resync" && session === "s-fay") {
      return new Promise(() => {});
    }
    if (action === "resync" && session === "s-dana") {
      throw new Error("no such session: s-dana");
    }
    return undefined;
  }) as typeof host.call;
  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Conversation
          id="group"
          layout={layout()}
          onTask={noop}
          onRelatedTask={noop}
          onAccessLost={noop}
          onCloseTask={noop}
        />
      </View>
    </Host.Provider>
  );
}
async function main() {
  const active = await Storage.getItem("active");
  mount(() => <Fixture directAgentId={active === null ? undefined : active} />);
}

void main();
