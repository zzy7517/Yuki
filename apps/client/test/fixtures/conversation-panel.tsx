import { Modal } from "../../src/ui";
import type {
  AgentView,
  BoardTaskDetail,
  BoardTaskView,
  CaptainOperationView,
  ConversationSummary,
  InteractionView,
  MessageView,
  TaskActivityView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";

import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

/*
 * A group with a past and a question waiting, for its panel (docs/DESIGN.md §2): the state line,
 * the Context tab, and the question answered where it waits. Picked by the opening URL:
 * yuki://fixture/single a question with one answer (the default);
 * yuki://fixture/multi  a question several options may answer;
 * yuki://fixture/quiet  no question, no task to check: the line says who is working;
 * yuki://fixture/onreply  a question with one answer, asked in the last reply on screen, so the
 *                     transcript carries its card too;
 * yuki://fixture/proposal  the question, and a proposal of Captain's waiting for approval, its
 *                     card in the transcript;
 * yuki://fixture/proposalonly  that proposal and no question;
 * yuki://fixture/crowded  five questions and six tasks to check: more than the panel's bottom
 *                     holds.
 */
const summary: ConversationSummary = {
  id: "group",
  projectId: "project",
  kind: "group",
  name: "Website redesign",
  archived: false,
  stewardId: "ada",
  participants: [
    { agentId: "ada", sessionId: "s-ada", lastSeq: 0, status: "working" },
    { agentId: "lin", sessionId: "s-lin", lastSeq: 0, status: "idle" },
    {
      agentId: "grace",
      sessionId: "s-grace",
      lastSeq: 0,
      status: "waiting_for_input",
    },
  ],
  lastSeq: 40,
  readSeq: 40,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
};

const minute = 60_000;
/** Half an hour ago: everything in the group happened after it. */
const base = Date.now() - 30 * minute;

const message = (seq: number): MessageView => {
  const agent = seq % 2 === 0;
  return {
    id: `m${seq}`,
    conversationId: "group",
    seq,
    kind: "message",
    author: agent ? "agent" : "user",
    status: "done",
    revision: 1,
    agentId: agent ? "ada" : null,
    text: agent ? `Reply number ${seq}.` : `Prompt number ${seq}.`,
    thinking: "",
    rootMessageId: agent ? `m${seq - 1}` : null,
    replyToId: agent ? `m${seq - 1}` : null,
    mentions: [],
    // The rest is older than anything the activity names.
    createdAt: base - (41 - seq) * minute,
    updatedAt: base - (41 - seq) * minute,
    data: {},
  };
};

/** Lin's turn, two minutes and three seconds long. */
const linReply: MessageView = {
  ...message(4),
  agentId: "lin",
  text: "Login API done, see auth.md.",
  createdAt: base + 2 * minute,
  updatedAt: base + 2 * minute + 123_000,
};

/** Grace's turn, which failed. */
const graceReply: MessageView = {
  ...message(30),
  agentId: "grace",
  status: "failed",
  text: "The docs fetch failed.",
  createdAt: base + 10 * minute,
  updatedAt: base + 11 * minute,
};

/** Ada's turn, still running. */
const adaReply: MessageView = {
  ...message(40),
  status: "working",
  text: "Looking at the tokens next.",
  createdAt: base + 12 * minute,
  updatedAt: base + 12 * minute,
};

const question = (
  multi: boolean,
  replyId: string | null,
  id = "q1",
): InteractionView => ({
  id,
  sessionId: "s-grace",
  questionId: `c-${id}`,
  agentId: "grace",
  conversationId: "group",
  replyId,
  prompt: "Which database should we use?",
  options: ["Postgres", "SQLite"],
  multi,
  status: "pending",
  answer: null,
  revision: 1,
  createdAt: base + 13 * minute,
  updatedAt: base + 13 * minute,
});

/** A proposal of Captain's, waiting for the user's approval, and its row in the transcript. */
const proposal: CaptainOperationView = {
  id: "op-pending",
  kind: "create_group",
  actorAgentId: "captain",
  requiresApproval: true,
  status: "pending",
  payload: {
    name: "api-refactor",
    path: "/w/api-refactor",
    memberIds: ["lin"],
    originConversationId: "group",
  },
  result: null,
  error: null,
  createdAt: base + 14 * minute,
  updatedAt: base + 14 * minute,
};
const proposalRow: MessageView = {
  ...message(42),
  id: "m42",
  seq: 42,
  kind: "system",
  author: "system",
  agentId: null,
  text: "",
  createdAt: base + 14 * minute,
  updatedAt: base + 14 * minute,
  data: {
    event: "captain_proposal",
    kind: "create_group",
    operationId: proposal.id,
    proposal: { name: "api-refactor" },
  },
};

function fixtureRequest() {
  const rest = (UrlScheme.url() ?? "yuki://fixture/single").replace(
    "yuki://fixture/",
    "",
  );
  return rest.split("?")[0] || "single";
}

function Fixture() {
  const host = createHost();
  const req = fixtureRequest();
  const global = req === "leader" || req === "leader-inbox";
  const captain = req === "captain";
  const withFiles = req === "files-artifacts";
  const withArtifacts = req === "files-artifacts" || req === "artifacts-only";
  const withInboxReview = req === "leader-inbox";
  const scenario = captain
    ? "quiet"
    : req === "leader"
      ? "proposal"
      : req === "leader-inbox"
        ? "onreply"
        : withArtifacts
          ? "quiet"
          : req;
  const messages = [
    ...Array.from({ length: 41 }, (_, i) => message(i)).map((row) =>
      row.id === "m4"
        ? linReply
        : row.id === "m30"
          ? graceReply
          : row.id === "m40"
            ? adaReply
            : row,
    ),
    ...(scenario === "proposal" || scenario === "proposalonly"
      ? [proposalRow]
      : []),
  ];
  const asked: InteractionView[] = [];
  if (scenario === "parked") {
    asked.push({ ...question(false, null), taskId: "t12" });
  } else if (scenario === "crowded") {
    for (let i = 1; i <= 5; i++) {
      asked.push(question(false, null, `q${i}`));
    }
  } else if (scenario !== "quiet" && scenario !== "proposalonly") {
    asked.push(
      question(scenario === "multi", scenario === "onreply" ? "m40" : null),
    );
  }
  const operations: CaptainOperationView[] = [];
  if (captain) {
    operations.push({
      ...proposal,
      payload: { ...proposal.payload, originConversationId: "outside" },
    });
  } else if (scenario === "proposal" || scenario === "proposalonly") {
    operations.push(proposal);
  }
  const list = <T,>(items: T[]) => ({
    sections: { list: items },
    revisions: {},
    version: 0,
  });
  const quiet = scenario === "quiet";
  type Row = Pick<
    BoardTaskView,
    | "id"
    | "number"
    | "title"
    | "conversationId"
    | "status"
    | "runStatus"
    | "comments"
    | "createdAt"
    | "updatedAt"
  >;
  const activeStatus = quiet ? "todo" : "in_review";
  /** The task Lin made, with its page: one run, ended, and the move to review. */
  const t12: Row = {
    id: "t12",
    number: 12,
    title: "Implement the login API",
    conversationId: "group",
    status: scenario === "parked" ? "later" : activeStatus,
    runStatus: "completed",
    comments: 0,
    createdAt: base + minute,
    updatedAt: base + 5 * minute,
  };
  const t13: Row = {
    id: "t13",
    number: 13,
    title: "Write the docs",
    conversationId: "group",
    status: "todo",
    runStatus: null,
    comments: 0,
    createdAt: base + 6 * minute,
    updatedAt: base + 6 * minute,
  };
  /** Five more tasks to check, where the bottom of the panel is crowded. */
  const toCheck: Row[] = Array.from({ length: 5 }, (_, i): Row => {
    const at = base + (20 + i) * minute;
    return {
      id: `t${14 + i}`,
      number: 14 + i,
      title: `Review number ${14 + i}`,
      conversationId: "group",
      status: "in_review",
      runStatus: "completed",
      comments: 0,
      createdAt: at,
      updatedAt: at,
    };
  });
  const seed = (inbox: InteractionView[], ops = operations) => {
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: [
        "inbox.answer",
        ...(captain ? ["captain.decideOperation"] : []),
        ...(global ? ["conversations.ensureGlobalLeader"] : []),
        ...(withInboxReview ? ["inbox.review"] : []),
        ...(withFiles
          ? [
              "taskWorkspace.status",
              "taskWorkspace.tree",
              "taskWorkspace.file",
              "taskWorkspace.save",
            ]
          : []),
        ...(withArtifacts ? ["artifacts.list"] : []),
      ],
      targets: {
        ...s.targets,
        ...(withArtifacts
          ? {
              artifacts: {
                version: 1,
                revisions: {},
                sections: { list: [] },
              },
            }
          : {}),
        agents: list([
          { id: "ada", name: "Ada" },
          { id: "lin", name: "Lin" },
          { id: "grace", name: "Grace" },
        ] as AgentView[]),
        inbox: list(inbox),
        // The operations are one section of Captain's, by its own name.
        captain: { ...list([]), sections: { operations: ops } },
        conversations: global
          ? {
              ...list([summary]),
              sections: {
                list: [summary],
                globalLeader: { conversationId: "group", agentId: "ada" },
              },
            }
          : list([summary]),
        "conversations.group": {
          version: 1,
          revisions: {},
          sections: {
            timeline: { messages, hasMore: false, held: [] },
          },
        },
        tasks: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                ...t12,
                createdBy: { kind: "agent", agentId: "lin" },
                assigneeAgentId: "lin",
                runStartedAt: base + minute,
              },
              {
                ...t13,
                createdBy: { kind: "user", agentId: null },
                assigneeAgentId: null,
              },
              ...(scenario === "crowded"
                ? toCheck.map((row) => ({
                    ...row,
                    createdBy: { kind: "agent", agentId: "ada" },
                    assigneeAgentId: "ada",
                    runStartedAt: row.createdAt,
                  }))
                : []),
            ],
          },
        },
        ...(quiet
          ? {}
          : {
              "tasks.t12": {
                version: 1,
                revisions: {},
                sections: {
                  task: {
                    ...t12,
                    description: "",
                    projectId: "project",
                    workspace: {
                      mode: "worktree",
                      path: "/w",
                      base: null,
                      branch: null,
                    },
                    originConversationId: "group",
                    createdBy: { kind: "agent", agentId: "lin" },
                    assigneeAgentId: "lin",
                    artifacts: [],
                    runs: [
                      {
                        id: "r1",
                        agentId: null,
                        status: "completed",
                        queueReason: null,
                        machineId: null,
                        sessionId: "s-lin",
                        continuesRunId: null,
                        workspace: "/w",
                        nudged: false,
                        error: null,
                        createdAt: base + minute,
                        startedAt: base + minute,
                        finishedAt: base + 4 * minute,
                      },
                    ],
                  } satisfies BoardTaskDetail,
                  activity: [
                    {
                      id: "a1",
                      kind: "status",
                      runId: null,
                      actor: { kind: "system", agentId: null },
                      body: null,
                      data: { from: "in_progress", to: "in_review" },
                      createdAt: base + 5 * minute,
                    },
                  ] satisfies TaskActivityView[],
                },
              },
            }),
      },
    }));
  };
  const answered = signal("");
  const decided = signal("");
  const opened = signal("");
  const dialog = signal(false);
  const first = signal("");
  /** What still waits: a question answered or a proposal decided leaves its list. */
  let inboxLeft = asked;
  let proposalsLeft = operations;
  seed(inboxLeft, proposalsLeft);
  host.address.set({ origin: "http://example.invalid" });
  async function call(
    target: string,
    op: string,
    input?: unknown,
  ): Promise<unknown> {
    if (target === "inbox" && op === "answer") {
      const { id, response } = input as { id: string; response: unknown };
      answered.set(`${id} ${JSON.stringify(response)}`);
      inboxLeft = inboxLeft.filter((one) => one.id !== id);
      seed(inboxLeft, proposalsLeft);
      return { answered: true };
    }
    if (target === "captain" && op === "decideOperation") {
      const { operationId, decision } = input as {
        operationId: string;
        decision: string;
      };
      decided.set(`${operationId} ${decision}`);
      proposalsLeft = proposalsLeft.filter((one) => one.id !== operationId);
      seed(inboxLeft, proposalsLeft);
    }
    return undefined;
  }
  Object.assign(host, { call });
  const noop = () => {};
  function Chat() {
    return (
      <Conversation
        captain={captain}
        id="group"
        layout={
          windowSize().width < 600
            ? "phone"
            : windowSize().width < 1200
              ? "tablet"
              : "desktop"
        }
        taskId={opened() || undefined}
        onTask={opened.set}
        onRelatedTask={noop}
        onAccessLost={noop}
        onCloseTask={noop}
      />
    );
  }
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <View
          role="button"
          accessibilityLabel="First button"
          onPress={() => {
            first.set("First pressed");
          }}
        >
          <Text>First button</Text>
        </View>
        <View
          role="button"
          accessibilityLabel="Open dialog"
          onPress={() => {
            dialog.set(true);
          }}
        >
          <Text>Open dialog</Text>
        </View>
        <Text>{opened() ? `Opened task ${opened()}` : "No task opened"}</Text>
        <Text>
          {answered() ? `Answered ${answered()}` : "Nothing answered"}
        </Text>
        <Text>{decided() ? `Decided ${decided()}` : "Nothing decided"}</Text>
        <Text>{first() || "First idle"}</Text>
        <Chat />
        <If when={dialog()}>
          <Modal
            title="A dialog"
            width={360}
            onClose={() => {
              dialog.set(false);
            }}
          >
            <Text>A dialog is open</Text>
          </Modal>
        </If>
      </View>
    </Host.Provider>
  );
}
mount(Fixture);
