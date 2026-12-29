import type { InteractionView } from "@yuki/client-contracts";
import { mount, signal, Storage, Text, UrlScheme, View, windowSize } from "nsh";
import { Question } from "../../src/pages/chat/approvals";
import { QuestionDialog } from "../../src/pages/chat/question-dialog";
import { createHost, Host } from "../../src/services/host";

// One pending question (with options and, in storage `context`, the reason it was asked) in the
// global question dialog, a sheet on a phone.
const question: InteractionView = {
  id: "q1",
  sessionId: "s1",
  questionId: "c1",
  agentId: "atlas",
  conversationId: "group",
  replyId: null,
  prompt: "Which database should we use?",
  options: ["Postgres", "SQLite"],
  multi: false,
  status: "pending",
  answer: null,
  revision: 1,
  createdAt: Date.UTC(2026, 10, 21, 9, 0),
  updatedAt: Date.UTC(2026, 10, 21, 9, 0),
};

function Fixture(props: { context?: string }) {
  const host = createHost();
  const scenario = UrlScheme.url()?.split("/").at(-1) ?? "";
  const native = scenario.startsWith("native");
  const literalIds = scenario === "native-literal-panel";
  const item: InteractionView = native
    ? {
        ...question,
        id: "ask:r:c1",
        replyId: "r",
        options: [],
        ask: {
          requestId: "c1",
          questions: [
            {
              id: literalIds ? "constructor" : "database",
              question: question.prompt,
              multiSelect: false,
              allowOther: false,
              secret: false,
              options: [
                { label: "SQLite", description: "Single file" },
                { label: "Postgres" },
              ],
            },
            {
              id: literalIds ? "__proto__" : "replica",
              question: "Use a replica?",
              optional: scenario === "native-optional-panel",
              multiSelect: false,
              allowOther: false,
              secret: false,
              options: [{ label: "Yes" }, { label: "No" }],
            },
          ],
        },
      }
    : { ...question, context: props.context };
  const sent = signal("");
  const closed = signal(false);
  Object.assign(host, {
    call: async (target: string, method: string, args?: unknown) => {
      sent.set(`${target}.${method}:${JSON.stringify(args)}`);
      return { answered: !scenario.includes("stale") };
    },
  });
  const ops = scenario === "readonly" ? [] : ["inbox.answer"];
  if (native && scenario !== "native-readonly") {
    ops.push("conversations.answerAsk");
  }
  host.state.update((state) => ({
    ...state,
    status: scenario.includes("offline") ? "reconnecting" : "open",
    ops,
    targets: {
      ...state.targets,
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "atlas", name: "Atlas" }] },
      },
      inbox: {
        version: 1,
        revisions: {},
        sections: { list: [item] },
      },
    },
  }));
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{sent() || "Not sent"}</Text>
        <Text>{closed() ? "Closed" : "Still open"}</Text>
        <Text>{host.error()}</Text>
        {scenario.endsWith("panel") ? (
          <Question item={item} keys />
        ) : (
          <QuestionDialog
            item={item}
            phone={windowSize().width < 600}
            onClose={() => {
              closed.set(true);
            }}
          />
        )}
      </View>
    </Host.Provider>
  );
}

void Storage.getItem("context").then((context) =>
  mount(() => <Fixture context={context ?? undefined} />),
);
