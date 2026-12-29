import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  InboxItemView,
  InteractionView,
  MessageView,
  ProjectView,
  SwarmSummaryMemberView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { isRecord } from "@yuki/json";
import { createHost } from "../../src/services/host";

export { Host } from "../../src/services/host";

export const now = 1_770_000_000_000;
const minutes = (count: number): number => now - count * 60_000;
export const noop = (): void => {};

function makeOp(
  target: string,
  action: string,
): { name: string; target: string; action: string } {
  return { name: `${target}.${action}`, target, action };
}

const agents: AgentView[] = [
  {
    id: "ada",
    name: "Ada",
    instructions: "",
    persona: "",
    model: null,
    runtime: "claude",
    thinkingLevel: null,
    machineId: "m1",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/home/ada",
    homeProjectId: "home-ada",
    status: "idle",
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
  {
    id: "bo",
    name: "Bo",
    instructions: "",
    persona: "",
    model: null,
    runtime: "codex",
    thinkingLevel: null,
    machineId: "m1",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/home/bo",
    homeProjectId: "home-ada",
    status: "idle",
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
];

const projects: ProjectView[] = [
  {
    id: "p-site",
    machineId: "m1",
    path: "/workspace/site",
    display: "~/workspace/site",
    name: "site",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    createdAt: minutes(60),
    updatedAt: minutes(60),
  },
];

const leaderChat: ConversationSummary = {
  id: "conv-leader",
  projectId: "p-site",
  kind: "group",
  name: "Leader",
  archived: false,
  stewardId: "ada",
  participants: [
    { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  preview: "",
  lastMessageAt: minutes(5),
  createdAt: minutes(60),
  updatedAt: minutes(5),
};

function makeTask(
  id: string,
  number: number,
  title: string,
  extra: Partial<BoardTaskView> = {},
): BoardTaskView {
  return {
    id,
    number,
    title,
    status: "in_progress",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    originConversationId: "conv-leader",
    conversationId: "conv-leader",
    projectId: "p-site",
    runId: null,
    runStatus: null,
    comments: 0,
    createdAt: minutes(30),
    updatedAt: minutes(5),
    ...extra,
  };
}

function makeSummaryMember(
  name: string,
  conversationId: string,
  extra: Partial<SwarmSummaryMemberView> = {},
): SwarmSummaryMemberView {
  return {
    name,
    role: name === "coordinator" ? "coordinator" : "worker",
    conversationId,
    agentId: name === "api" ? "bo" : "ada",
    runtime: name === "api" ? "codex" : "claude",
    model: name === "api" ? "gpt-5" : "claude-sonnet",
    parent: name === "coordinator" ? null : "coordinator",
    group: null,
    state: "waiting",
    done: false,
    killed: false,
    ...extra,
  };
}

export const swarmTask = makeTask("t-swarm", 12, "Auth overhaul", {
  executionMode: "swarm",
  status: "in_progress",
  runId: null,
  runStatus: null,
});

export const singleTask = makeTask("t-single", 13, "Fix CSS", {
  executionMode: "single",
  status: "in_progress",
  runId: null,
  runStatus: "completed",
});

export const activeSwarm: SwarmSummaryView = {
  id: "sw-active",
  title: "Auth overhaul",
  taskId: "t-swarm",
  coordinatorConversationId: "conv-coord",
  conversationIds: ["conv-coord", "conv-api"],
  members: [
    makeSummaryMember("coordinator", "conv-coord"),
    makeSummaryMember("api", "conv-api", { state: "working" }),
  ],
  done: null,
  counts: {
    members: 2,
    working: 1,
    waiting: 1,
    blocked: 0,
    starting: 0,
    stopped: 0,
    done: 0,
    workers: 1,
  },
  asks: [4, 7],
  stalls: 1,
  createdAt: minutes(25),
  updatedAt: minutes(1),
};

const workerAsk: InteractionView = {
  id: "q-worker",
  sessionId: "s-worker",
  questionId: "ask-1",
  taskId: "t-swarm",
  agentId: "bo",
  conversationId: "conv-api",
  replyId: "msg-reply-9",
  prompt: "Keep legacy cookie fallback?",
  options: ["Yes", "No"],
  multi: false,
  status: "pending",
  answer: null,
  revision: 1,
  createdAt: minutes(3),
  updatedAt: minutes(3),
};

const swarmDraftInbox: InboxItemView = {
  id: "draft:m-swarm",
  taskId: null,
  kind: "draft",
  unread: true,
  archived: false,
  snoozeUntil: null,
  held: 0,
  woke: null,
  title: "Refactor billing",
  number: null,
  detail: "",
  status: null,
  actorAgentId: "ada",
  conversationId: "conv-leader",
  messageId: "m-swarm",
  at: minutes(2),
  draft: {
    title: "Refactor billing",
    description: "Split billing pipeline across workers",
    executionMode: "swarm",
  },
};

export function makeDraftMessage(
  id: string,
  title: string,
  executionMode: "single" | "swarm",
): MessageView {
  return {
    id,
    seq: id === "m-swarm" ? 1 : 2,
    conversationId: "conv-leader",
    author: "agent",
    agentId: "ada",
    kind: "task_draft",
    text: title,
    thinking: "",
    status: "done",
    rootMessageId: null,
    replyToId: null,
    mentions: [],
    data: {
      title,
      description: `Plan for ${title}`,
      projectId: "p-site",
      assignee: "ada",
      executionMode,
    },
    revision: 1,
    createdAt: minutes(5),
    updatedAt: minutes(5),
  };
}

export function createSurfacesHost(options?: {
  onCall?: (entry: string) => void;
  includeWorkerAsk?: boolean;
}): ReturnType<typeof createHost> {
  const onCall = options?.onCall;
  const includeWorkerAsk = options?.includeWorkerAsk ?? true;
  const host = createHost({
    openSocket: (_address, events) => {
      events.open();
      events.message(
        JSON.stringify({
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          mounted: [],
          ops: [
            makeOp("inbox", "answer"),
            makeOp("inbox", "review"),
            makeOp("tasks", "create"),
            makeOp("tasks", "confirmDraft"),
            makeOp("tasks", "discardDraft"),
            makeOp("tasks", "stop"),
            makeOp("tasks", "interrupt"),
            makeOp("swarms", "list"),
            makeOp("swarms", "get"),
          ],
          state: {
            agents: { sections: { list: agents }, revisions: {} },
            projects: { sections: { list: projects }, revisions: {} },
            conversations: {
              sections: {
                list: [leaderChat],
                globalLeader: {
                  agentId: "ada",
                  conversationId: "conv-leader",
                },
              },
              revisions: {},
            },
            tasks: {
              sections: { list: [swarmTask, singleTask], archived: [] },
              revisions: {},
            },
            inbox: {
              sections: {
                list: includeWorkerAsk ? [workerAsk] : [],
                items: [swarmDraftInbox],
                reviews: [],
              },
              revisions: {},
            },
            swarms: {
              sections: { list: [activeSwarm] },
              revisions: {},
            },
          },
        }),
      );
      return {
        close: noop,
        send: (raw) => {
          const parsed: unknown = JSON.parse(raw);
          if (!isRecord(parsed) || parsed.op !== "call") {
            return;
          }
          const target = parsed.target;
          const action = parsed.action;
          const requestId = parsed.requestId;
          if (
            typeof target !== "string" ||
            typeof action !== "string" ||
            typeof requestId !== "string"
          ) {
            return;
          }
          const args = isRecord(parsed.args) ? parsed.args : {};
          const taskId = typeof args.taskId === "string" ? args.taskId : "";
          onCall?.(`${target}.${action}:${taskId}`);
          if (target === "tasks" && action === "stop") {
            events.message(
              JSON.stringify({
                type: "reply",
                ok: true,
                requestId,
                result: { task: swarmTask, stoppedWorkers: ["api"] },
              }),
            );
          }
        },
      };
    },
  });
  host.start({ origin: "http://surfaces-test.invalid" });
  return host;
}
