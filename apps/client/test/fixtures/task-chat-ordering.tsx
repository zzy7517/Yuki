import type {
  AgentMessage,
  AgentView,
  GlobalLeaderView,
  MemberView,
  MessageView,
  ProjectView,
  TimelineSection,
  TranscriptSection,
  ViewMessageRow,
} from "@eta/client-contracts";
import { mount, signal, UrlScheme, View, windowSize } from "nsh";
import { Button, Label } from "../../src/components";
import { ConversationTimeline } from "../../src/pages/chat/conversation-timeline";
import { indexInserts } from "../../src/pages/chat/insert-message";
import type { TaskRoleContext } from "../../src/pages/chat/task-role";
import { createHost, Host } from "../../src/services/host";

const XIAOWAN = "agent-xiaowan";
const XIAOWAN_WORKER = "agent-xiaowan-worker";
const DEVBOX = "agent-cursor-devbox";
const CHAT = "task-105-chat";
const SESSION = "session-105";
const PROJECT = "project-cocome";

const at = (hour: number, minute: number) =>
  Date.UTC(2026, 11, 18, hour - 8, minute);

const baseMsg = (
  seq: number,
  id: string,
  fields: Partial<MessageView>,
): MessageView => ({
  id,
  conversationId: CHAT,
  seq,
  kind: "message",
  author: "user",
  agentId: null,
  text: "",
  thinking: "",
  status: "done",
  revision: 1,
  mentions: [],
  rootMessageId: id,
  replyToId: null,
  data: {},
  createdAt: at(14, 8),
  updatedAt: at(14, 8),
  ...fields,
});

const toolRows = (
  seq: number,
  id: string,
  name: string,
  input: Record<string, unknown>,
  status: "completed" | "running" = "completed",
): ViewMessageRow[] => {
  const start: ViewMessageRow = {
    seq,
    entryId: `e-${seq}`,
    at: at(14, 8) + seq * 1000,
    message: {
      role: "assistant",
      timestamp: at(14, 8) + seq * 1000,
      content: [{ type: "toolCall", id, name, arguments: input }],
    } as unknown as AgentMessage,
  };
  if (status === "running") {
    return [start];
  }
  return [
    start,
    {
      seq: seq + 1,
      entryId: `e-${seq + 1}`,
      at: at(14, 8) + (seq + 1) * 1000,
      message: {
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        isError: false,
        timestamp: at(14, 8) + (seq + 1) * 1000,
        content: [{ type: "text", text: "ok" }],
      },
    },
  ];
};

const userRow = (seq: number, text: string): ViewMessageRow => ({
  seq,
  entryId: `u-${seq}`,
  at: at(14, 8) + seq * 1000,
  message: {
    role: "user",
    content: text,
    timestamp: at(14, 8) + seq * 1000,
  },
});

const REPORT_1 =
  "首报（北京时间 12/18）| ops-cli 实查 cocome Prometheus，ParseTaskSelectAllQuery 均耗超 100 ms。";
const USER_FOLLOW = "为什么会出现这种情况，你能帮我优化吗。";
const LEADER_STEER =
  "已看到你收到的用户追问。按用户最新要求，原先只读范围可扩展到独立工作树内的针对性优化与测试。";
const REPORT_2 =
  "再汇报：已核对 24 小时分布与 SQL 索引，正在工作树内验证针对性优化。";
const FINAL_REPORT =
  "最终汇报：已完成 SQL 查询优化与回归测试，平均耗时降至 18 ms。";
const POST_LEADER = "已复核优化结论，请准备收尾。";
const USER_RUN_2 = "顺便补一条监控告警阈值建议。";
const RUN_2_PROGRESS = "第二轮进度：正在核对告警规则配置。";

function scenarioOf(): string {
  return UrlScheme.url()?.replace(/^eta:\/\/fixture\//, "") || "same-id-live";
}

function buildScenario(scenario: string) {
  const legacy = scenario.includes("legacy");
  const diffExecutor = scenario === "different-executor";
  const sameNameDiffId = scenario === "same-name-different-id";
  const finished = scenario.includes("finished");

  const executorId = diffExecutor
    ? DEVBOX
    : sameNameDiffId
      ? XIAOWAN_WORKER
      : XIAOWAN;
  const leaderId = XIAOWAN;

  const agents = [
    {
      id: XIAOWAN,
      name: "小万",
      runtime: "codex",
      model: null,
      status: "idle",
      avatarSeed: "seed-xiaowan",
    },
    {
      id: XIAOWAN_WORKER,
      name: "小万",
      runtime: "claude",
      model: null,
      status: "idle",
      avatarSeed: "seed-xiaowan",
    },
    {
      id: DEVBOX,
      name: "cursor devbox",
      runtime: "cursor",
      model: null,
      status: "idle",
      avatarSeed: "seed-devbox",
    },
  ] as unknown as AgentView[];

  const projects = [
    {
      id: PROJECT,
      name: "cocome",
      kind: "project",
      leaderAgentId: leaderId,
      archived: false,
    },
  ] as unknown as ProjectView[];

  const globalLeader: GlobalLeaderView = {
    conversationId: "global-leader-door",
    agentId: leaderId,
  };

  const u1 = baseMsg(1, "u1", {
    text: "排查 cocome 慢查询并评估恢复情况",
    createdAt: at(14, 8),
    updatedAt: at(14, 8),
  });

  const savedActivity = [
    {
      id: "call-1",
      name: "commandExecution",
      input: { cmd: "ops-cli metric cocome-core-grpc" },
      status: "completed",
    },
    {
      id: "call-c1",
      name: "mcp__yuki__comment_task",
      input: { body: REPORT_1 },
      status: "completed",
    },
    {
      id: "call-2",
      name: "commandExecution",
      input: { cmd: "ops-cli metric cocome-24h" },
      status: "completed",
    },
    {
      id: "call-3",
      name: "commandExecution",
      input: { cmd: "rg -n selectCartoonTopicsByStatusQuery" },
      status: "completed",
    },
    {
      id: "call-4",
      name: "commandExecution",
      input: { cmd: "rg -n ParseTaskSelectAllQuery" },
      status: "completed",
    },
    {
      id: "call-c2",
      name: "mcp__yuki__comment_task",
      input: { body: REPORT_2 },
      status: "completed",
    },
    {
      id: "call-5",
      name: "commandExecution",
      input: { cmd: "go test ./..." },
      status: "completed",
    },
  ];
  const savedProcess = [
    { type: "tool", id: "call-1" },
    { type: "tool", id: "call-c1" },
    { type: "tool", id: "call-2" },
    { type: "steer" },
    { type: "tool", id: "call-3" },
    { type: "steer" },
    { type: "tool", id: "call-4" },
    { type: "tool", id: "call-c2" },
    { type: "tool", id: "call-5" },
  ];

  const r1: MessageView = baseMsg(2, "r1", {
    author: "agent",
    agentId: executorId,
    status: finished ? "done" : "working",
    replyToId: "u1",
    rootMessageId: "u1",
    text: finished ? FINAL_REPORT : "",
    data: {
      taskRunId: "run-105",
      ...(legacy ? {} : { taskRole: "executor" }),
      ...(finished
        ? { taskReport: true, activity: savedActivity, process: savedProcess }
        : { runFrom: 1 }),
    },
    createdAt: at(14, 8),
    updatedAt: finished ? at(14, 12) : at(14, 11),
  });

  const c1: MessageView = baseMsg(3, "c1", {
    author: "agent",
    agentId: executorId,
    status: "done",
    rootMessageId: "c1",
    replyToId: null,
    text: REPORT_1,
    data: legacy
      ? {}
      : {
          taskRole: "executor",
          progressForRunId: "run-105",
          progressForReplyId: "r1",
        },
    createdAt: at(14, 9),
    updatedAt: at(14, 9),
  });

  const u2: MessageView = baseMsg(4, "u2", {
    author: "user",
    text: USER_FOLLOW,
    data: legacy
      ? { joined: [executorId], woke: [] }
      : {
          joined: [executorId],
          joinedReplies: { [executorId]: "r1" },
          woke: [],
        },
    createdAt: at(14, 10),
    updatedAt: at(14, 10),
  });

  const l1: MessageView = baseMsg(5, "l1", {
    author: "agent",
    agentId: leaderId,
    status: "done",
    rootMessageId: "l1",
    replyToId: null,
    text: LEADER_STEER,
    data: legacy
      ? { joined: [executorId], woke: [] }
      : {
          taskRole: "leader",
          joined: [executorId],
          joinedReplies: { [executorId]: "r1" },
          woke: [],
        },
    createdAt: at(14, 10),
    updatedAt: at(14, 10),
  });

  const c2: MessageView = baseMsg(6, "c2", {
    author: "agent",
    agentId: executorId,
    status: "done",
    rootMessageId: "c2",
    replyToId: null,
    text: REPORT_2,
    data: legacy
      ? {}
      : {
          taskRole: "executor",
          progressForRunId: "run-105",
          progressForReplyId: "r1",
        },
    createdAt: at(14, 11),
    updatedAt: at(14, 11),
  });

  const postLeader: MessageView = baseMsg(7, "l2", {
    author: "agent",
    agentId: leaderId,
    status: "done",
    rootMessageId: "l2",
    replyToId: null,
    text: POST_LEADER,
    data: legacy ? { joined: [] } : { taskRole: "leader", joined: [] },
    createdAt: at(14, 13),
    updatedAt: at(14, 13),
  });

  const liveTranscript: ViewMessageRow[] = finished
    ? []
    : [
        userRow(1, "briefing"),
        ...toolRows(2, "call-1", "commandExecution", {
          cmd: "ops-cli metric cocome-core-grpc",
        }),
        ...toolRows(4, "call-c1", "mcp__yuki__comment_task", {
          body: REPORT_1,
        }),
        ...toolRows(6, "call-2", "commandExecution", {
          cmd: "ops-cli metric cocome-24h",
        }),
        userRow(8, USER_FOLLOW),
        ...toolRows(9, "call-3", "commandExecution", {
          cmd: "rg -n selectCartoonTopicsByStatusQuery",
        }),
        userRow(11, LEADER_STEER),
        ...toolRows(12, "call-4", "commandExecution", {
          cmd: "rg -n ParseTaskSelectAllQuery",
        }),
        ...toolRows(14, "call-c2", "mcp__yuki__comment_task", {
          body: REPORT_2,
        }),
        ...toolRows(
          16,
          "call-5",
          "commandExecution",
          { cmd: "go test ./..." },
          "running",
        ),
      ];

  const messages = finished
    ? [u1, r1, c1, u2, l1, c2, postLeader]
    : [u1, r1, c1, u2, l1, c2];

  const taskContext: TaskRoleContext = {
    isTask: true,
    executorId,
    leaderIds: [leaderId],
  };

  const finishedR1: MessageView = {
    ...r1,
    status: "done",
    text: FINAL_REPORT,
    updatedAt: at(14, 12),
    data: {
      taskRunId: "run-105",
      ...(legacy ? {} : { taskRole: "executor" }),
      taskReport: true,
      activity: savedActivity,
      process: savedProcess,
    },
  };

  return {
    executorId,
    leaderId,
    agents,
    projects,
    globalLeader,
    messages,
    liveTranscript,
    taskContext,
    finishedR1,
    postLeader,
    legacy,
  };
}

function Fixture() {
  const scenario = scenarioOf();
  const data = buildScenario(scenario);
  const host = createHost();
  host.address.set({ origin: "http://example.invalid", token: "secret" });

  const calls = signal<string[]>([]);
  host.call = (async (target: string, action: string, args: unknown) => {
    calls.update((list) => [
      ...list,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    return {} as never;
  }) as typeof host.call;

  const messages = signal<MessageView[]>(data.messages);
  const transcriptRows = signal<ViewMessageRow[]>(data.liveTranscript);
  const members = signal<MemberView[]>([
    {
      agentId: data.executorId,
      sessionId: SESSION,
      status: data.messages.some((m) => m.status === "working")
        ? "working"
        : "idle",
      activeReplyId: data.messages.find((m) => m.status === "working")?.id,
      lastSeq: 1,
    },
  ]);

  const syncHost = () => {
    const timeline: TimelineSection = {
      messages: messages(),
      hasMore: false,
      held: [],
    };
    const transcript: TranscriptSection = {
      messages: transcriptRows(),
    };
    const activeRow = messages().find((m) => m.status === "working");
    members.set([
      {
        agentId: data.executorId,
        sessionId: SESSION,
        status: activeRow ? "working" : "idle",
        activeReplyId: activeRow?.id,
        lastSeq: 1,
      },
    ]);
    host.state.update((state) => ({
      ...state,
      status: "open",
      targets: {
        ...state.targets,
        agents: {
          sections: { list: data.agents },
          revisions: {},
          version: 1,
        },
        projects: {
          sections: { list: data.projects },
          revisions: {},
          version: 1,
        },
        conversations: {
          sections: { globalLeader: data.globalLeader },
          revisions: {},
          version: 1,
        },
        [`conversations.${CHAT}`]: {
          sections: { timeline, members: members() },
          revisions: {},
          version: 1,
        },
        [`sessions.${SESSION}`]: {
          sections: {
            transcript,
            core: { running: Boolean(activeRow) },
          },
          revisions: {},
          version: 1,
        },
      },
    }));
  };
  syncHost();

  const indexed = () => indexInserts(messages());

  function streamMore() {
    const base = transcriptRows().at(-1)?.seq ?? 16;
    transcriptRows.set([
      ...transcriptRows().slice(0, -1),
      ...toolRows(16, "call-5", "commandExecution", { cmd: "go test ./..." }),
      ...toolRows(
        base + 2,
        "call-6",
        "commandExecution",
        { cmd: "ops-cli verify cocome-index" },
        "running",
      ),
    ]);
    syncHost();
  }

  function finishRun() {
    messages.set(messages().map((m) => (m.id === "r1" ? data.finishedR1 : m)));
    transcriptRows.set([]);
    syncHost();
  }

  function startRun2() {
    const u3 = baseMsg(8, "u3", {
      author: "user",
      text: USER_RUN_2,
      data: { woke: [data.executorId], joined: [] },
      createdAt: at(14, 14),
      updatedAt: at(14, 14),
    });
    const r2 = baseMsg(9, "r2", {
      author: "agent",
      agentId: data.executorId,
      status: "working",
      replyToId: "u3",
      rootMessageId: "u3",
      data: {
        taskRunId: "run-106",
        ...(data.legacy ? {} : { taskRole: "executor" }),
        runFrom: 30,
      },
      createdAt: at(14, 14),
      updatedAt: at(14, 15),
    });
    const c3 = baseMsg(10, "c3", {
      author: "agent",
      agentId: data.executorId,
      status: "done",
      rootMessageId: "c3",
      replyToId: null,
      text: RUN_2_PROGRESS,
      data: data.legacy
        ? {}
        : {
            taskRole: "executor",
            progressForRunId: "run-106",
            progressForReplyId: "r2",
          },
      createdAt: at(14, 15),
      updatedAt: at(14, 15),
    });
    messages.set([
      ...messages().map((m) => (m.id === "r1" ? data.finishedR1 : m)),
      data.postLeader,
      u3,
      r2,
      c3,
    ]);
    transcriptRows.set([
      userRow(31, "run 2 briefing"),
      ...toolRows(32, "call-r2-1", "mcp__yuki__comment_task", {
        body: RUN_2_PROGRESS,
      }),
      ...toolRows(
        34,
        "call-r2-2",
        "commandExecution",
        { cmd: "cat alerts.yaml" },
        "running",
      ),
    ]);
    syncHost();
  }

  function simulateReconnect() {
    const snapshot = [...messages()];
    const transcriptSnapshot = [...transcriptRows()];
    messages.set([]);
    transcriptRows.set([]);
    syncHost();
    messages.set(snapshot);
    transcriptRows.set(transcriptSnapshot);
    syncHost();
  }

  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", gap: 4, padding: 4 }}>
          <Button label="Stream more" onPress={streamMore} />
          <Button label="Finish run" onPress={finishRun} />
          <Button label="Start run 2" onPress={startRun2} />
          <Button label="Reconnect" onPress={simulateReconnect} />
        </View>
        <View testID="call-log">
          <Each of={calls()} key={(entry) => entry}>
            {(entry) => <Label variant="caption">{entry()}</Label>}
          </Each>
        </View>
        <View testID="timeline-root" style={{ flex: 1 }}>
          <ConversationTimeline
            title="Task #105"
            accessible={true}
            onAccessLost={() => {}}
            rows={indexed().rows}
            additions={indexed().additions}
            processInserts={indexed().processInserts}
            processProgress={indexed().processProgress}
            foldedTo={indexed().foldedTo}
            taskContext={data.taskContext}
            recipients={indexed().recipients}
            members={members()}
            target={`conversations.${CHAT}`}
            loaded={true}
            noCachedMessages={false}
            hasMessages={messages().length > 0}
            paging={false}
            phone={windowSize().width < 600}
            onPageOlder={() => {}}
            onInsert={() => {}}
            onInsertClose={() => {}}
            insertPanel={() => <View />}
            onTask={() => {}}
            onWidgetDraft={() => {}}
            onQuote={() => {}}
          />
        </View>
      </View>
    </Host.Provider>
  );
}

mount(Fixture);
