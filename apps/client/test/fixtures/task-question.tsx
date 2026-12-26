import type {
  BoardTaskDetail,
  InteractionView,
  TaskRunView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { PanelTask } from "../../src/pages/chat/panel-task";
import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";

/*
 * Task #1, which Ada executes, whose run asked "Which branch should I cut?" and waits. The task
 * opens on its page at the window's layout, or (yuki://fixture/panel) in the chat's task panel.
 * Answering marks the question answered, as the host does, and says what was sent.
 */
const start = Date.now() - 60_000;

const run: TaskRunView = {
  id: "r1",
  agentId: null,
  status: "running",
  queueReason: null,
  machineId: null,
  sessionId: "s-task",
  continuesRunId: null,
  workspace: null,
  nudged: false,
  error: null,
  createdAt: start,
  startedAt: start,
  finishedAt: null,
};

const task = {
  executionConversationId: "execution",
  id: "t1",
  number: 1,
  title: "Cut the release branch",
  status: "in_progress",
  createdBy: { kind: "user" },
  assigneeAgentId: "ada",
  conversationId: "group",
  runStatus: "running",
  comments: 0,
  createdAt: start,
  updatedAt: start,
  description: "Cut the branch the release builds from.",
  artifacts: [],
  projectId: null,
  workspace: {
    mode: "local",
    base: { kind: "head" },
    path: null,
    branch: null,
  },
  originConversationId: "group",
  runs: [run],
} as unknown as BoardTaskDetail;

const question = (status: InteractionView["status"]): InteractionView => ({
  id: "q-task",
  sessionId: "s-task",
  questionId: "call-1",
  agentId: "ada",
  conversationId: "group",
  replyId: null,
  prompt: "Which branch should I cut?",
  options: ["main", "release/0.9"],
  multi: false,
  status,
  answer: null,
  revision: status === "pending" ? 1 : 2,
  createdAt: start + 1000,
  updatedAt: start + 1000,
});

function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });
  const panel = UrlScheme.url() === "yuki://fixture/panel";
  const unsupported = UrlScheme.url() === "yuki://fixture/no-answer-op";
  const native = unsupported || UrlScheme.url() === "yuki://fixture/native";
  const readOnly = UrlScheme.url() === "yuki://fixture/readonly";
  const parked = UrlScheme.url() === "yuki://fixture/parked";
  const currentTask = parked ? { ...task, status: "later" } : task;
  const sent = signal("");
  const prompt = "Which branch should I cut?";
  const entry = {
    ...question("pending"),
    id: "ask:reply",
    conversationId: "execution",
    replyId: "reply",
  };
  const reply = {
    id: "reply",
    conversationId: "execution",
    seq: 1,
    kind: "message",
    author: "agent",
    agentId: "ada",
    status: "waiting_for_input",
    text: "",
    thinking: "",
    createdAt: start,
    updatedAt: start,
    revision: 1,
    rootMessageId: null,
    replyToId: null,
    mentions: [],
    data: {
      taskRunId: run.id,
      ask: {
        requestId: "call-1",
        questions: [
          {
            id: "branch",
            question: prompt,
            options: entry.options.map((label) => ({ label })),
            multiSelect: false,
            allowOther: false,
            secret: false,
          },
        ],
      },
    },
  };
  const seed = (status: InteractionView["status"]) =>
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: unsupported
        ? ["inbox.answer"]
        : ["inbox.answer", "conversations.answerAsk"],
      targets: {
        ...state.targets,
        agents: {
          version: 1,
          revisions: {},
          sections: { list: [{ id: "ada", name: "Ada" }] },
        },
        inbox: {
          version: 1,
          revisions: {},
          sections: {
            list: native
              ? status === "pending"
                ? [entry]
                : []
              : [
                  parked
                    ? { ...question(status), taskId: task.id, sessionId: "" }
                    : question(status),
                ],
          },
        },
        tasks: {
          version: 1,
          revisions: {},
          sections: { list: [currentTask], archived: [] },
        },
        "conversations.execution": {
          version: 1,
          revisions: {},
          sections: {
            members: [
              { agentId: "ada", status: "idle", sessionId: null, lastSeq: 0 },
            ],
            info: {
              id: "execution",
              kind: "group",
              stewardId: "ada",
              projectId: "p-primary",
              projectIds: ["p-primary"],
            },
            timeline: {
              messages: readOnly
                ? [
                    {
                      ...reply,
                      status: "done",
                      text: "Created the branch.",
                      data: { taskRunId: run.id, taskReport: true },
                    },
                  ]
                : native && status === "pending"
                  ? [reply]
                  : [],
              hasMore: false,
              held: [],
            },
          },
        },
        "tasks.t1": {
          version: 1,
          revisions: {},
          sections: {
            task: readOnly ? { ...task, status: "done" } : currentTask,
            activity: [],
          },
        },
      },
    }));
  seed(readOnly ? "answered" : "pending");
  async function call(
    target: string,
    op: string,
    input?: unknown,
  ): Promise<unknown> {
    if (target === "conversations" && op === "commands") sent.set("commands");
    if (
      (target === "inbox" && op === "answer") ||
      (target === "conversations" && op === "answerAsk")
    ) {
      sent.set(JSON.stringify(input));
      seed("answered");
      return { answered: true };
    }
    return undefined;
  }
  Object.assign(host, { call });
  const layout = () =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const noop = () => {};
  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{sent() ? `Sent ${sent()}` : "Nothing sent"}</Text>
        <If
          when={panel}
          else={
            <TaskDetail
              id="t1"
              layout={layout()}
              onClose={noop}
              onTask={noop}
            />
          }
        >
          <PanelTask id="t1" layout="desktop" onClose={noop} onTask={noop} />
        </If>
      </View>
    </Host.Provider>
  );
}
mount(Fixture);
