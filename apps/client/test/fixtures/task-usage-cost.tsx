import type {
  BoardTaskDetail,
  BoardTaskView,
  TaskTokenTotals,
  TaskUsageView,
} from "@eta/client-contracts";
import { mount, Scroll, View, windowSize } from "nsh";
import type { Layout } from "../../src/components";
import { Screen } from "../../src/components";

function layoutOf(width: number): Layout {
  return width >= 1200 ? "desktop" : width >= 600 ? "tablet" : "phone";
}
import { TaskUsageSection } from "../../src/pages/tasks/usage-section";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();

const r1Tokens: TaskTokenTotals = {
  requests: 4,
  childTokens: 20500,
  childCost: 0.05,
  childRequests: 2,
  input: 20_000,
  output: 4_000,
  cacheRead: 80_000,
  cacheWrite: 0,
  reasoning: 1_000,
  total: 104_000,
  cost: 0.24,
  unpriced: 0,
  cacheReportedPrompt: 100_000,
  cacheReportedRead: 80_000,
  cacheSavings: 0.36,
};

const r2Tokens: TaskTokenTotals = {
  requests: 1,
  estimatedRequests: 1,
  input: 16_000,
  output: 4_000,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: null,
  total: 20_000,
  cost: 0.18,
  unpriced: 0,
  cacheReportedPrompt: 0,
  cacheReportedRead: 0,
  cacheSavings: 0,
};

const r3Tokens: TaskTokenTotals = {
  requests: 1,
  input: 5_000,
  output: 1_000,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: null,
  total: 6_000,
  cost: null,
  unpriced: 1,
  unpricedTokens: 6_000,
  cacheReportedPrompt: 0,
  cacheReportedRead: 0,
  cacheSavings: 0,
};

// Non-parent task with 3 runs: exercises `ownOnly()` + `plus()` merge!
const task = {
  id: "t-multi",
  number: 70,
  title: "Multi-round priced task",
  status: "in_review",
  createdBy: { kind: "agent", agentId: "ada" },
  assigneeAgentId: "ada",
  conversationId: "group",
  runStatus: null,
  comments: 0,
  createdAt: now - 300_000,
  updatedAt: now - 60_000,
  usage: null,
} as unknown as BoardTaskView;

const detail = {
  ...task,
  runs: [],
  children: [],
} as unknown as BoardTaskDetail;

const usage: TaskUsageView = {
  taskId: "t-multi",
  includesSubtasks: true,
  taskIds: ["t-multi"],
  totals: {
    tokens: {
      input: 41_000,
      output: 9_000,
      cacheRead: 80_000,
      cacheWrite: 0,
      reasoning: 1_000,
      total: 130_000,
      cost: 0.42,
      unpriced: 1,
      unpricedTokens: 6_000,
      cacheReportedPrompt: 100_000,
      cacheReportedRead: 80_000,
      cacheSavings: 0.36,
    },
    runs: 3,
    runsWithoutData: 0,
  },
  models: [
    {
      provider: "claude",
      model: "claude-opus-5",
      tokens: r1Tokens,
      runs: 1,
      runsWithoutData: 0,
    },
    {
      provider: "openai",
      model: "gpt-5.4",
      tokens: r2Tokens,
      runs: 1,
      runsWithoutData: 0,
    },
    {
      provider: "custom",
      model: "local-unpriced",
      tokens: r3Tokens,
      runs: 1,
      runsWithoutData: 0,
    },
  ],
  runs: [
    {
      runId: "r1",
      taskId: "t-multi",
      agentId: "ada",
      mentioned: false,
      status: "completed",
      startedAt: now - 300_000,
      finishedAt: now - 240_000,
      tokens: r1Tokens,
      models: [
        { provider: "claude", model: "claude-opus-5", tokens: r1Tokens },
      ],
    },
    {
      runId: "r2",
      taskId: "t-multi",
      agentId: "ada",
      mentioned: false,
      status: "completed",
      startedAt: now - 200_000,
      finishedAt: now - 150_000,
      tokens: r2Tokens,
      models: [{ provider: "openai", model: "gpt-5.4", tokens: r2Tokens }],
    },
    {
      runId: "r3",
      taskId: "t-multi",
      agentId: "ada",
      mentioned: false,
      status: "completed",
      startedAt: now - 120_000,
      finishedAt: now - 90_000,
      tokens: r3Tokens,
      models: [
        { provider: "custom", model: "local-unpriced", tokens: r3Tokens },
      ],
    },
  ],
};

function Fixture() {
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      agents: {
        version: 1,
        revisions: {},
        sections: { list: [{ id: "ada", name: "Ada" }] },
      },
      tasks: { version: 1, revisions: {}, sections: { list: [task] } },
      "tasks.t-multi": {
        version: 1,
        revisions: {},
        sections: { task: detail, activity: [], usage },
      },
    },
  }));
  const layout = () => layoutOf(windowSize().width);
  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <Scroll style={{ flex: 1 }}>
          <View style={{ padding: 16 }}>
            <TaskUsageSection item={detail} layout={layout()} />
          </View>
        </Scroll>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
