import type { InteractionView } from "@yuki/client-contracts";
import { mount, Storage, View, windowSize } from "nsh";
import { QuestionDialog } from "../../src/pages/chat/pending";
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
  host.state.update((state) => ({
    ...state,
    status: "open",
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
        sections: { list: [{ ...question, context: props.context }] },
      },
    },
  }));
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <QuestionDialog
          item={{ ...question, context: props.context }}
          phone={windowSize().width < 600}
          onClose={() => {}}
        />
      </View>
    </Host.Provider>
  );
}

void Storage.getItem("context").then((context) =>
  mount(() => <Fixture context={context ?? undefined} />),
);
