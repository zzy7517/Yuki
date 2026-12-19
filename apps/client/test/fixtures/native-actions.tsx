import { mount, signal, Text, View, windowSize } from "nsh";
import { createHost, Host } from "../../src/services/host";
import { Screen, type Layout } from "../../src/components";
import { Conversation } from "../../src/pages/chat/conversation";

function Fixture() {
  const host = createHost();
  const state = (sections: Record<string, unknown>) => ({
    version: 1,
    revisions: {},
    sections,
  });
  const member = {
    agentId: "ada",
    sessionId: "first",
    lastSeq: 2,
    status: "idle",
  };
  const summary = {
    id: "plan",
    name: "Plan",
    kind: "group",
    projectId: "p",
    stewardId: "ada",
    participants: [member],
    archived: false,
    lastSeq: 2,
    readSeq: 2,
  };
  const reply = {
    id: "reply",
    conversationId: "plan",
    seq: 2,
    kind: "message",
    author: "agent",
    agentId: "ada",
    text: "The result",
    status: "done",
    thinking: "",
    mentions: [],
    createdAt: 12,
    data: { forkSession: "first", forkAnchor: "turn1" },
  };
  host.state.update((s) => ({
    ...s,
    status: "open",
    targets: {
      ...s.targets,
      conversations: state({ list: [summary] }),
      "conversations.plan": state({
        info: summary,
        members: [member],
        timeline: { messages: [reply], hasMore: false, held: [] },
      }),
      "sessions.first": state({
        liveFacts: { goals: true },
        nativeGoal: { objective: "Ship", status: "active" },
        nativeChildren: [
          {
            id: "x",
            name: "Review",
            model: "mini",
            status: "completed",
            background: true,
            output: "Native reply",
          },
        ],
      }),
      agents: state({ list: [{ id: "ada", name: "Ada", runtime: "codex" }] }),
    },
    ops: [
      "sessions.nativeActions",
      "sessions.sideQuestion",
      "sessions.fork",
      "sessions.exportVoyage",
      "sessions.setGoal",
      "sessions.clearGoal",
      "conversations.attach",
      "conversations.resetContext",
      "conversations.commands",
    ],
  }));
  host.address.set({ origin: "http://example.invalid" });
  const calls = signal<string[]>([]);
  host.call = (async (target: string, action: string, input: unknown) => {
    const args = input as {
      session?: string;
      question?: string;
      name?: string;
      messageId?: string;
      confirmed?: boolean;
      status?: string;
    };
    calls.update((list) => [
      ...list,
      [target + "." + action, args?.session, args?.messageId, args?.status]
        .filter(Boolean)
        .join(" "),
    ]);
    if (action === "exportVoyage" && args.confirmed) {
      return { path: "/host/session.jsonl", count: 3 };
    }
    if (action === "nativeActions") {
      return { fork: true, sideQuestion: true, structuredOutput: true };
    }
    if (action === "fork") {
      return { conversationId: "copy", name: args.name };
    }
    if (action === "sideQuestion") {
      return { answer: "Aside " + args.question };
    }
    if (action === "setGoal") {
      return { set: true };
    }
    if (action === "commands") {
      return { commands: [], status: "ok" };
    }
    return undefined;
  }) as typeof host.call;
  const layout = (): Layout => (windowSize().width < 600 ? "phone" : "desktop");
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <Conversation
            id="plan"
            layout={layout()}
            onTask={noop}
            onRelatedTask={noop}
            onAccessLost={noop}
            onCloseTask={noop}
          />
          <Text>{calls().join("\n")}</Text>
        </View>
      </Screen.Provider>
    </Host.Provider>
  );
}
mount(Fixture);
