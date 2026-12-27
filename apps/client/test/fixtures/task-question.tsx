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

const longMarkdownContext = [
  "Reviewed all 18 files under `app/front/src/pages/vipAdmin/ProductManage/` and mapped every pain point:",
  "",
  "### Current Root Causes",
  "1. **Missing back action**: `SKURulePage/SKUForm` has no top close button; the only return control is buried below 15+ fields.",
  "2. **State reset on exit**: `ProductManage/index.tsx` unmounts `<Product />` when toggling `isRulePage`, resetting `activeTabKey` and scroll position.",
  "3. **Flat product cards**: Primary tabs render 10+ `productType` cards vertically without a secondary selector.",
  "4. **Unstructured SKU tables**: `sku` rows lack grouping, search, and `Remark` columns while hardcoding `CNY` prices.",
  "",
  "---",
  "",
  "### Proposed Plan",
  ...Array.from(
    { length: 24 },
    (_, i) =>
      `- **Step ${i + 1}**: Preserve \`ProductManage\` filter, active tab, and scroll offset across drawer open/close transitions with zero backend schema changes.`,
  ),
  "",
  "FINAL_CONTEXT_MARKER: confirm rollout scope before editing.",
].join("\n");

const longOptions = [
  "Ship recommended master-detail layout with drawer editor and grouped SKUs",
  "Use top secondary tab pills instead of a left sidebar",
  "Keep standalone full-page SKU rule editor with top back bar and retained state",
  "I have other adjustments (describe in reply)",
];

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
  const longContext = UrlScheme.url() === "yuki://fixture/long-context";
  const longFreeform = UrlScheme.url() === "yuki://fixture/long-freeform";
  const currentTask = parked ? { ...task, status: "later" } : task;
  const sent = signal("");
  const prompt = "Which branch should I cut?";
  const durableQuestion = (
    status: InteractionView["status"],
  ): InteractionView => {
    const base = parked
      ? { ...question(status), taskId: task.id, sessionId: "" }
      : question(status);
    if (longContext) {
      return {
        ...base,
        prompt: "Please confirm the vipAdmin ProductManage redesign plan.",
        context: longMarkdownContext,
        options: longOptions,
      };
    }
    if (longFreeform) {
      return {
        ...base,
        prompt: "Describe any adjustments before I start implementing.",
        context: longMarkdownContext,
        options: [],
      };
    }
    return base;
  };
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
  const timelineMessages = (status: InteractionView["status"]) => {
    if (readOnly) {
      return [
        {
          ...reply,
          status: "done",
          text: "Created the branch.",
          data: { taskRunId: run.id, taskReport: true },
        },
      ];
    }
    if (longContext || longFreeform) {
      return [
        {
          ...reply,
          status: "done",
          text: "Finished inspecting all 18 files.",
          data: { taskRunId: run.id },
        },
      ];
    }
    if (native && status === "pending") {
      return [reply];
    }
    return [];
  };
  const seed = (status: InteractionView["status"]) => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: unsupported
        ? ["inbox.answer"]
        : [
            "inbox.answer",
            "conversations.answerAsk",
            "tasks.createSubtask",
            "conversations.send",
          ],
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
              : [durableQuestion(status)],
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
              messages: timelineMessages(status),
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
  };
  seed(readOnly ? "answered" : "pending");
  async function call(
    target: string,
    op: string,
    input?: unknown,
  ): Promise<unknown> {
    if (target === "conversations" && op === "commands") {
      sent.set("commands");
    }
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
