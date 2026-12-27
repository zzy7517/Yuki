import type {
  BoardTaskDetail,
  ComputerUseAsk,
  ConversationSummary,
  InboxItemView,
  InteractionView,
  MessageView,
  TaskRunView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { Screen, sizes, type Layout } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";
import { Question } from "../../src/pages/chat/approvals";
import { Conversation } from "../../src/pages/chat/conversation";
import { NeedsYouDrawer } from "../../src/pages/chat/needs-you-drawer";
import { Pending, QuestionDialog } from "../../src/pages/chat/pending";
import { TaskDetail } from "../../src/pages/tasks/task-detail";
import { createHost, Host } from "../../src/services/host";

/*
 * One approval to operate an app, as the host puts it (`InteractionView.computerUse`, its
 * options the contract's three answers, `COMPUTER_USE_DECISIONS`), on each surface that draws a
 * question. The opening URL says which (yuki://fixture/<name>):
 *   card              the card alone, with the window's keys (as the chat's panel draws it; on
 *                     the phone layout, as its drawer does)
 *   sheet             the question dialog, a sheet on a phone
 *   reply             a conversation, the approval on its last reply: the card under the row
 *   panel             a conversation, the panel open: the card where the panel lists what waits
 *   strip             a conversation, the panel closed, the approval on an early reply: the
 *                     strip above the transcript names it
 *   docked            a task's page, the approval asked by its run: the card docked under the chat
 *   pending           the inbox page, the approval as a row: its card under the list (a sheet on
 *                     a phone)
 *   drawer            the global Leader's reading drawer, the card inside it (a sheet on a phone)
 *   card-words        the card alone, as a host of another version sends it: `computerUse` with
 *                     three options in words, which is no approval to answer here
 * A name ending in `-stale` has the host answer `answered: false`, as it does when the request
 * was settled elsewhere; `-unsigned` has an app with no signer; `-unknown-tool` asks with a tool
 * this client has no words for. A host that refuses an allow for the code is another fixture
 * (`computer-use-refused.tsx`).
 */

const start = Date.now() - 60_000;

/** The three answers as the host lists them: the contract's codes, in its order. */
const answers: readonly string[] = ["allow_once", "allow_always", "refuse"];

const signed: ComputerUseAsk = {
  appName: "Notes",
  bundleId: "com.apple.Notes",
  signer: "Software Signing",
  tool: "computer_click",
  proofCode: "4821",
};

const question = (
  replyId: string | null,
  ask: ComputerUseAsk,
  options: readonly string[],
): InteractionView => ({
  id: "q-cu",
  sessionId: replyId === null ? "s-task" : "s-ada",
  questionId: "c-cu",
  agentId: "Ada",
  conversationId: "group",
  replyId,
  computerUse: ask,
  prompt: `Allow the agent to operate "${ask.appName}" (${ask.bundleId}) with ${ask.tool}?`,
  context:
    ask.signer === undefined
      ? "The app is not signed or is ad-hoc signed."
      : `Signed by ${ask.signer}.`,
  options: [...options],
  multi: false,
  status: "pending",
  answer: null,
  revision: 1,
  createdAt: start,
  updatedAt: start,
});

const summary: ConversationSummary = {
  id: "group",
  projectId: "project",
  kind: "group",
  name: "Release",
  archived: false,
  stewardId: "Ada",
  participants: [
    { agentId: "Ada", sessionId: "s-ada", lastSeq: 0, status: "idle" },
  ],
  lastSeq: 40,
  readSeq: 40,
  unread: 0,
  preview: "",
  lastMessageAt: null,
  createdAt: 0,
  updatedAt: 0,
};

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
    agentId: agent ? "Ada" : null,
    text: agent ? `Reply number ${seq}.` : `Prompt number ${seq}.`,
    thinking: "",
    rootMessageId: agent ? `m${seq - 1}` : null,
    replyToId: agent ? `m${seq - 1}` : null,
    mentions: [],
    createdAt: start - (41 - seq) * 1000,
    updatedAt: start - (41 - seq) * 1000,
    data: {},
  };
};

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

const task: BoardTaskDetail = {
  executionConversationId: "execution",
  id: "t1",
  number: 1,
  title: "File the receipts",
  status: "in_progress",
  createdBy: { kind: "user", agentId: null },
  assigneeAgentId: "Ada",
  conversationId: "group",
  runStatus: "running",
  comments: 0,
  createdAt: start,
  updatedAt: start,
  description: "Put the receipts in Notes.",
  artifacts: [],
  projectId: null,
  workspace: { mode: "local", base: null, path: null, branch: null },
  originConversationId: "group",
  runs: [run],
};

const row: InboxItemView = {
  id: "row-cu",
  taskId: null,
  kind: "question",
  unread: true,
  archived: false,
  snoozeUntil: null,
  held: 0,
  woke: null,
  title: "File the receipts",
  number: 7,
  detail: "Which app?",
  status: null,
  actorAgentId: "Ada",
  conversationId: "group",
  messageId: "q-cu",
  at: start,
  surfacedAt: start,
};

const noop = () => {};

/** The message the approval sits under, for the surfaces that draw it in a conversation. */
function replyOf(surface: string): string | null {
  if (surface === "reply") {
    return "m40";
  }
  if (surface === "strip") {
    return "m4";
  }
  return null;
}

/** The app asked about: an unsigned one, one asked at with a tool this client has no words for
 * (as a later host may send), else the signed one. */
function askOf(name: string): ComputerUseAsk {
  if (name.endsWith("-unsigned")) {
    return {
      appName: "Terminal",
      bundleId: "com.apple.Terminal",
      tool: "computer_type",
      proofCode: "4821",
    };
  }
  if (name.endsWith("-unknown-tool")) {
    return { ...signed, tool: "computer_drag" };
  }
  return signed;
}

/** The layout a window of this width gets, as the client's rule has it. */
function layoutOf(width: number): Layout {
  if (width < 600) {
    return "phone";
  }
  return width < 1200 ? "tablet" : "desktop";
}

function Fixture() {
  const host = createHost();
  const name = UrlScheme.url()?.replace("yuki://fixture/", "") ?? "card";
  // The surface, without the suffix that changes what the host sends.
  const surface = name.replace(/-(stale|unsigned|unknown-tool|words)$/u, "");
  const has = (suffix: string): boolean => name.endsWith(suffix);
  const stale = has("-stale");
  const ask = askOf(name);
  // An older host worded the three answers itself: that is not the contract's, and no approval.
  const options: readonly string[] = has("-words")
    ? ["允许这一轮", "一直允许", "不允许"]
    : answers;
  const onReply = replyOf(surface);
  const asked = signal<InteractionView[]>([question(onReply, ask, options)]);
  const rows = signal<InboxItemView[]>([row]);
  const sent = signal("Nothing sent");
  const resolved = signal("");
  const phoneLayout = windowSize().width < 600;
  const layout = (): Layout => layoutOf(windowSize().width);

  const seed = (): void => {
    host.state.update((s) => ({
      ...s,
      status: "open",
      ops: ["inbox.answer"],
      targets: {
        ...s.targets,
        agents: {
          version: 1,
          revisions: {},
          sections: { list: [{ id: "Ada", name: "Ada" }] },
        },
        inbox: {
          version: 1,
          revisions: {},
          sections: { list: asked(), items: rows(), reviews: [] },
        },
        conversations: {
          version: 1,
          revisions: {},
          sections: { list: [summary] },
        },
        "conversations.group": {
          version: 1,
          revisions: {},
          sections: {
            timeline: {
              messages: Array.from({ length: 41 }, (_, i) => message(i)),
              hasMore: false,
              held: [],
            },
          },
        },
        ...(surface === "docked"
          ? {
              tasks: {
                version: 1,
                revisions: {},
                sections: { list: [task], archived: [] },
              },
              "tasks.t1": {
                version: 1,
                revisions: {},
                sections: { task, activity: [] },
              },
              "conversations.execution": {
                version: 1,
                revisions: {},
                sections: {
                  members: [
                    {
                      agentId: "Ada",
                      status: "idle",
                      sessionId: null,
                      lastSeq: 0,
                    },
                  ],
                  info: {
                    id: "execution",
                    kind: "group",
                    stewardId: "Ada",
                    projectId: "p-primary",
                    projectIds: ["p-primary"],
                  },
                  timeline: { messages: [], hasMore: false, held: [] },
                },
              },
            }
          : {}),
      },
    }));
  };
  seed();
  host.address.set({ origin: "http://example.invalid" });
  Object.assign(host, {
    call: async (target: string, op: string, input?: unknown) => {
      if (target === "inbox" && op === "answer") {
        sent.set(JSON.stringify(input));
        if (!stale) {
          asked.set([]);
          seed();
        }
        return { answered: !stale };
      }
      return undefined;
    },
  });

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1 }}>
          <Text>{sent()}</Text>
          <Text>{resolved() ? "Drawer: resolved" : "Drawer: open"}</Text>
          <If when={surface === "card"}>
            <View style={{ width: sizes.panel, alignSelf: "flex-end" }}>
              {/* Answered, the card goes, as it does when the host publishes the new list. */}
              <If when={asked()[0]}>
                {(item) => <Question item={item()} keys />}
              </If>
            </View>
          </If>
          <If when={surface === "sheet"}>
            <If when={asked()[0]}>
              {(item) => <QuestionDialog item={item()} phone onClose={noop} />}
            </If>
          </If>
          <If
            when={
              surface === "reply" || surface === "panel" || surface === "strip"
            }
          >
            <Conversation
              id="group"
              layout={layout()}
              onTask={noop}
              onRelatedTask={noop}
              onAccessLost={noop}
              onCloseTask={noop}
            />
          </If>
          <If when={surface === "docked"}>
            <TaskDetail
              id="t1"
              layout={layout()}
              onClose={noop}
              onTask={noop}
            />
          </If>
          <If when={surface === "pending"}>
            <Pending
              layout={layout()}
              onTask={noop}
              onRoutines={noop}
              onConversation={noop}
            />
          </If>
          <If when={surface === "drawer"}>
            <NeedsYouDrawer
              item={() => ({
                kind: "decision",
                id: "q-cu",
                at: start,
                question: question(null, ask, options),
                origin: "Release · Release",
                conversationId: "group",
              })}
              index={() => 0}
              total={() => 1}
              now={() => Date.now()}
              phone={() => phoneLayout}
              canOpenSource={() => false}
              feedbackFor={() => ""}
              returningFor={() => false}
              onFeedbackChange={noop}
              onReturningChange={noop}
              onPrev={noop}
              onNext={noop}
              onOpenSource={noop}
              onResolved={() => {
                resolved.set("yes");
              }}
              onClose={noop}
            />
          </If>
        </View>
        <NotificationHost />
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
