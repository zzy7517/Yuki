import { type Layout, Fonts, Palette, Screen } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import type {
  AgentView,
  BoardTaskDetail,
  BoardTaskStatus,
  BoardTaskView,
  ConversationSummary,
  InboxItemView,
  MachineView,
  MessageView,
  ProjectView,
} from "@yuki/client-contracts";
import type { ChatWidth } from "../../src/pages/settings/appearance";
import { palette } from "../../src/components";
import {
  colorScheme,
  signal,
  Storage,
  Text,
  UrlScheme,
  View,
  windowSize,
} from "nsh";

import type { PaletteId } from "../../src/components/palettes";
import { storedPalette } from "../../src/app/appearance-preferences";
import { Workspace } from "../../src/app/workspace";
import { TaskWorkspace } from "../../src/pages/tasks/task-workspace";
import { setUsageShown } from "../../src/pages/tasks/usage";
import { createHost, Host } from "../../src/services/host";

const fixedNow = Date.now();
const today = new Date(fixedNow).setHours(0, 0, 0, 0);

function layoutOf(width: number): Layout {
  return width >= 1200 ? "desktop" : width >= 600 ? "tablet" : "phone";
}

const machines: MachineView[] = [
  {
    id: "m-local",
    name: "MacBook-Pro-96",
    kind: "primary",
  } as unknown as MachineView,
  {
    id: "m-lab",
    name: "gpu-cluster-02",
    kind: "ssh",
  } as unknown as MachineView,
];

const makeAgent = (
  id: string,
  name: string,
  runtime: string,
  model: string,
  machineId = "m-local",
  status: "idle" | "busy" = "idle",
): AgentView =>
  ({
    id,
    name,
    instructions: "",
    persona: "",
    runtime,
    model,
    thinkingLevel: "high",
    machineId,
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: `/home/${id}`,
    homeProjectId: `home-${id}`,
    status,
    createdAt: fixedNow - 86_400_000,
    updatedAt: fixedNow - 3_600_000,
  }) as unknown as AgentView;

const baseAgents: AgentView[] = [
  makeAgent("ada", "Ada", "codex", "codex:gpt-5.3-codex", "m-local", "busy"),
  makeAgent(
    "mira",
    "Mira",
    "claude",
    "claude:claude-opus-4-6",
    "m-local",
    "busy",
  ),
  makeAgent("kai", "Kai", "cursor", "cursor:composer-2", "m-local", "idle"),
  makeAgent("sora", "Sora", "grok", "grok:grok-4", "m-lab", "idle"),
];

const baseProjects: ProjectView[] = [
  {
    id: "p-setsuna",
    machineId: "m-local",
    path: "/workspace/setsuna",
    display: "~/setsuna",
    name: "Setsuna",
    kind: "project",
    ownerAgentId: null,
    leaderAgentId: "ada",
    archived: false,
    git: true,
    description: "Multi-agent industrial workspace",
    tasks: { total: 5, done: 1 },
    lastActivityAt: fixedNow - 120_000,
    createdAt: fixedNow - 86_400_000,
    updatedAt: fixedNow - 120_000,
  },
  {
    id: "p-layerfs",
    machineId: "m-local",
    path: "/workspace/layerfs",
    display: "~/layerfs",
    name: "LayerFS",
    kind: "project",
    ownerAgentId: null,
    leaderAgentId: "mira",
    archived: false,
    git: true,
    description: "Copy-on-write snapshot filesystem",
    tasks: { total: 4, done: 1 },
    lastActivityAt: fixedNow - 240_000,
    createdAt: fixedNow - 86_400_000,
    updatedAt: fixedNow - 240_000,
  },
  {
    id: "p-orca",
    machineId: "m-lab",
    path: "/srv/orca-gateway",
    display: "~/orca-gateway",
    name: "Orca Gateway",
    kind: "project",
    ownerAgentId: null,
    leaderAgentId: "sora",
    archived: false,
    git: true,
    description: "Edge routing & inference gateway",
    tasks: { total: 2, done: 0 },
    lastActivityAt: fixedNow - 900_000,
    createdAt: fixedNow - 86_400_000,
    updatedAt: fixedNow - 900_000,
  },
];

function buildCrowdedTasks(): BoardTaskView[] {
  const historicalDone: BoardTaskView[] = Array.from(
    { length: 215 },
    (_, i) => {
      const num = i + 1;
      const proj = expectPresent(baseProjects[i % baseProjects.length]);
      return {
        id: `t-done-${num}`,
        number: num,
        completedAt: fixedNow - (300 - i) * 3_600_000,
        title: `历史已完成任务 #${num}`,
        status: "done",
        projectId: proj.id,
        projectIds: [proj.id],
        conversationId: "conv-leader",
        originConversationId: "conv-leader",
        createdBy: { kind: "agent", agentId: "ada" },
        assigneeAgentId: expectPresent(baseAgents[i % baseAgents.length]).id,
        runStatus: "completed",
        lastActivityAt: fixedNow - (300 - i) * 3_600_000,
        comments: 1,
        createdAt: fixedNow - (320 - i) * 3_600_000,
        updatedAt: fixedNow - (300 - i) * 3_600_000,
      } as unknown as BoardTaskView;
    },
  );

  const openSpecs: Array<{
    number: number;
    title: string;
    status: BoardTaskStatus;
    runStatus: BoardTaskView["runStatus"];
    queueReason?: string;
    projectIdx: number;
    agentId: string;
  }> = [
    {
      number: 247,
      title: "bot 缓存改造：加载瘦身与冷启动优化",
      status: "in_review",
      runStatus: "completed",
      projectIdx: 0,
      agentId: "ada",
    },
    {
      number: 251,
      title: "intl-chat 聊天页面精修与排版校准",
      status: "in_review",
      runStatus: "completed",
      projectIdx: 1,
      agentId: "mira",
    },
    {
      number: 267,
      title: "落地「小助手消息」统一路由层",
      status: "in_review",
      runStatus: "completed",
      projectIdx: 0,
      agentId: "kai",
    },
    {
      number: 275,
      title: "红娘预约系统：添加跳转入口与状态同步",
      status: "in_review",
      runStatus: "completed",
      projectIdx: 2,
      agentId: "sora",
    },
    {
      number: 276,
      title: "红娘小助手优化：显示上下文摘要",
      status: "in_review",
      runStatus: "completed",
      projectIdx: 0,
      agentId: "ada",
    },
    {
      number: 277,
      title: "排查 intl-review 必需参数缺失问题",
      status: "in_progress",
      runStatus: "running",
      projectIdx: 1,
      agentId: "mira",
    },
    {
      number: 278,
      title: "红娘预约系统：更改预约时段校验逻辑",
      status: "in_progress",
      runStatus: "running",
      projectIdx: 0,
      agentId: "ada",
    },
    {
      number: 279,
      title: "同步远端节点配额账本与告警阈值",
      status: "in_progress",
      runStatus: "queued",
      queueReason: "machine_offline",
      projectIdx: 2,
      agentId: "sora",
    },
    {
      number: 280,
      title: "红娘陪聊队列搜不到用户根因排查",
      status: "in_progress",
      runStatus: "completed",
      projectIdx: 1,
      agentId: "kai",
    },
    {
      number: 281,
      title: "排查红娘入组但无 VIP 标识边界",
      status: "in_progress",
      runStatus: "completed",
      projectIdx: 0,
      agentId: "mira",
    },
    {
      number: 282,
      title: "通常版 CoCo 介绍页数据回落异常",
      status: "in_progress",
      runStatus: "failed",
      projectIdx: 2,
      agentId: "ada",
    },
    {
      number: 283,
      title: "排查 intl-chat 聊天接入超时重试",
      status: "blocked",
      runStatus: null,
      projectIdx: 1,
      agentId: "sora",
    },
    {
      number: 284,
      title: "Review intl-moderation 策略变更 PR",
      status: "todo",
      runStatus: null,
      projectIdx: 0,
      agentId: "kai",
    },
    {
      number: 285,
      title: "调研开源项目 alint-dev 规则集成",
      status: "todo",
      runStatus: null,
      projectIdx: 1,
      agentId: "mira",
    },
    {
      number: 286,
      title: "修复 GET /v2/feed 分页游标重复",
      status: "todo",
      runStatus: null,
      projectIdx: 2,
      agentId: "ada",
    },
    {
      number: 287,
      title: "排查 guanzhu 列表看不到新关注记录",
      status: "backlog",
      runStatus: null,
      projectIdx: 0,
      agentId: "kai",
    },
  ];

  const activeOpen: BoardTaskView[] = openSpecs.map((spec, idx) => {
    const proj = expectPresent(baseProjects[spec.projectIdx]);
    return {
      id: `t-open-${spec.number}`,
      number: spec.number,
      title: spec.title,
      status: spec.status,
      projectId: proj.id,
      projectIds: [proj.id],
      conversationId: "conv-leader",
      originConversationId: "conv-leader",
      createdBy: { kind: "agent", agentId: "ada" },
      assigneeAgentId: spec.agentId,
      runStatus: spec.runStatus,
      queueReason: spec.queueReason,
      runStartedAt:
        spec.runStatus === "running"
          ? fixedNow - (idx + 1) * 60_000
          : fixedNow - 20 * 60_000,
      lastActivityAt: fixedNow - (idx + 1) * 60_000,
      comments: 2,
      createdAt: fixedNow - 3_600_000,
      updatedAt: fixedNow - (idx + 1) * 60_000,
    } as unknown as BoardTaskView;
  });

  return [...historicalDone, ...activeOpen];
}

function buildTasks(scenario: string): BoardTaskView[] {
  if (scenario === "empty") {
    return [];
  }
  if (scenario === "crowded") {
    return buildCrowdedTasks();
  }
  if (scenario === "reviews") {
    const delivery = (
      number: number,
      title: string,
      agent: string,
      minutes: number,
      wait: number,
    ): BoardTaskView => {
      const reviewStartedAt = fixedNow - wait * 60_000;
      const runStartedAt = reviewStartedAt - minutes * 60_000;
      return {
        id: `t-${number}`,
        number,
        title,
        status: "in_review",
        projectId: "p-setsuna",
        conversationId: "conv-leader",
        createdBy: { kind: "user", agentId: null },
        assigneeAgentId: agent,
        runStatus: "completed",
        runStartedAt,
        runFinishedAt: reviewStartedAt,
        waitPeriods: [{ status: "in_review", start: reviewStartedAt }],
        createdAt: runStartedAt,
        updatedAt: reviewStartedAt,
        comments: 1,
      };
    };
    return [
      ...buildTasks("dense"),
      {
        id: "t-207",
        number: 207,
        title: "Sync project labels",
        projectId: "p-setsuna",
        conversationId: "conv-leader",
        createdBy: { kind: "user", agentId: null },
        assigneeAgentId: "mira",
        createdAt: fixedNow - 40 * 60_000,
        updatedAt: fixedNow - 32 * 60_000,
        comments: 1,
        status: "later",
        runStatus: "running",
        runStartedAt: fixedNow - 32 * 60_000,
        waitPeriods: [{ status: "later", start: fixedNow - 20 * 60_000 }],
      },
      {
        ...delivery(205, "Restore the last project filter", "mira", 48, 48),
        // A fresh review event with 28 minutes already spent waiting before deferral.
        updatedAt: fixedNow - 5 * 60_000,
        waitPeriods: [
          {
            status: "in_review",
            start: fixedNow - 48 * 60_000,
            end: fixedNow - 20 * 60_000,
          },
          {
            status: "later",
            start: fixedNow - 20 * 60_000,
            end: fixedNow - 5 * 60_000,
          },
          { status: "in_review", start: fixedNow - 5 * 60_000 },
        ],
      },
      delivery(206, "Check keyboard navigation", "ada", 25, 11),
    ];
  }
  if (scenario === "long") {
    return buildTasks("dense").map((task) => ({
      ...task,
      title:
        "验证多项目并行执行时的跨机器检查点与长中文任务标题不会挤压工位或覆盖状态灯",
    }));
  }
  if (scenario === "single") {
    return [
      {
        id: "t-101",
        number: 101,
        title: "Calibrate primary dispatch telemetry",
        status: "in_progress",
        projectId: "p-setsuna",
        projectIds: ["p-setsuna"],
        conversationId: "conv-leader",
        originConversationId: "conv-leader",
        createdBy: { kind: "agent", agentId: "ada" },
        assigneeAgentId: "ada",
        runStatus: "running",
        runStartedAt: fixedNow - 8 * 60_000,
        lastActivityAt: fixedNow - 60_000,
        comments: 3,
        createdAt: fixedNow - 3_600_000,
        updatedAt: fixedNow - 60_000,
        usage: {
          tokens: {
            input: 420_000,
            output: 38_500,
            cacheRead: 310_000,
            cacheWrite: 45_000,
            total: 813_500,
            cost: 0.64,
            unpriced: 0,
            cacheReportedRead: 310_000,
            cacheReportedPrompt: 420_000,
          },
          model: "gpt-5.3-codex",
          models: 1,
          runs: 2,
          runsWithoutData: 0,
          liveSessionId: "sess-101",
        },
      } as unknown as BoardTaskView,
    ];
  }

  return [
    {
      id: "t-180",
      number: 180,
      title: "Orchestrate multi-project dispatch pipeline",
      status: "in_progress",
      projectId: "p-setsuna",
      projectIds: ["p-setsuna"],
      conversationId: "conv-leader",
      originConversationId: "conv-leader",
      createdBy: { kind: "agent", agentId: "ada" },
      assigneeAgentId: "ada",
      runsWithChildren: true,
      subtasks: { total: 3, done: 1 },
      runStatus: "running",
      runStartedAt: fixedNow - 14 * 60_000,
      lastActivityAt: fixedNow - 60_000,
      comments: 5,
      createdAt: fixedNow - 7_200_000,
      updatedAt: fixedNow - 60_000,
      usage: {
        tokens: {
          input: 610_000,
          output: 52_000,
          cacheRead: 480_000,
          cacheWrite: 60_000,
          total: 1_202_000,
          cost: 0.92,
          unpriced: 0,
          cacheReportedRead: 480_000,
          cacheReportedPrompt: 610_000,
        },
        model: "gpt-5.3-codex",
        models: 1,
        runs: 3,
        runsWithoutData: 0,
        liveSessionId: "sess-180",
      },
      usageWithSubtasks: {
        tokens: {
          input: 1_450_000,
          output: 148_000,
          cacheRead: 980_000,
          cacheWrite: 120_000,
          total: 2_698_000,
          cost: 2.18,
          unpriced: 0,
          cacheReportedRead: 980_000,
          cacheReportedPrompt: 1_450_000,
        },
        model: "gpt-5.3-codex",
        models: 2,
        runs: 7,
        runsWithoutData: 0,
        liveSessionId: "sess-180",
      },
    },
    {
      id: "t-181",
      number: 181,
      completedAt: Math.max(today, fixedNow - 40 * 60_000),
      title: "Normalize wire protocol task graph snapshot",
      status: "done",
      parentId: "t-180",
      projectId: "p-setsuna",
      projectIds: ["p-setsuna"],
      conversationId: "conv-leader",
      originConversationId: "conv-leader",
      createdBy: { kind: "agent", agentId: "ada" },
      assigneeAgentId: "mira",
      runStatus: "completed",
      runStartedAt: fixedNow - 55 * 60_000,
      runFinishedAt: fixedNow - 45 * 60_000,
      waitPeriods: [
        {
          status: "in_review",
          start: fixedNow - 45 * 60_000,
          end: Math.max(today, fixedNow - 40 * 60_000),
        },
      ],
      lastActivityAt: fixedNow - 40 * 60_000,
      comments: 2,
      createdAt: fixedNow - 6_800_000,
      updatedAt: fixedNow - 40 * 60_000,
      usage: {
        tokens: {
          input: 520_000,
          output: 61_000,
          cacheRead: 340_000,
          cacheWrite: 40_000,
          total: 961_000,
          cost: 0.78,
          unpriced: 0,
          cacheReportedRead: 340_000,
          cacheReportedPrompt: 520_000,
        },
        model: "claude-opus-4-6",
        models: 1,
        runs: 2,
        runsWithoutData: 0,
        liveSessionId: null,
      },
    },
    {
      id: "t-182",
      number: 182,
      downstreamBlockCount: 1,
      title: "Render honeycomb agent workstations & status conduits",
      status: "in_review",
      parentId: "t-180",
      dependsOn: [
        {
          taskId: "t-181",
          number: 181,
          title: "Normalize wire protocol task graph snapshot",
          state: "done",
          requireDone: false,
        },
      ],
      projectId: "p-setsuna",
      projectIds: ["p-setsuna"],
      conversationId: "conv-leader",
      originConversationId: "conv-leader",
      createdBy: { kind: "agent", agentId: "ada" },
      assigneeAgentId: "kai",
      runStatus: "completed",
      runStartedAt: fixedNow - 90 * 60_000,
      runFinishedAt: fixedNow - 52 * 60_000,
      waitPeriods: [{ status: "in_review", start: fixedNow - 52 * 60_000 }],
      lastActivityAt: fixedNow - 12 * 60_000,
      comments: 4,
      createdAt: fixedNow - 5_400_000,
      updatedAt: fixedNow - 12 * 60_000,
      usage: {
        tokens: {
          input: 320_000,
          output: 35_000,
          cacheRead: 160_000,
          cacheWrite: 20_000,
          total: 535_000,
          cost: 0.48,
          unpriced: 0,
          cacheReportedRead: 160_000,
          cacheReportedPrompt: 320_000,
        },
        model: "composer-2",
        models: 1,
        runs: 2,
        runsWithoutData: 0,
        liveSessionId: null,
      },
    },
    {
      id: "t-183",
      number: 183,
      title:
        "Verify cross-platform worktree snapshot recovery under concurrent SSH reconnects without dropping uncommitted edits",
      status: "todo",
      parentId: "t-180",
      dependsOn: [
        {
          taskId: "t-182",
          number: 182,
          title: "Render honeycomb agent workstations & status conduits",
          state: "delivered",
          requireDone: true,
        },
      ],
      waitingOn: [
        {
          taskId: "t-182",
          number: 182,
          title: "Render honeycomb agent workstations & status conduits",
          state: "delivered",
          via: null,
        },
      ],
      projectId: "p-setsuna",
      projectIds: ["p-setsuna"],
      conversationId: "conv-leader",
      originConversationId: "conv-leader",
      createdBy: { kind: "agent", agentId: "ada" },
      assigneeAgentId: "ada",
      runStatus: null,
      comments: 1,
      createdAt: fixedNow - 4_200_000,
      updatedAt: fixedNow - 18 * 60_000,
    },
    {
      id: "t-184",
      number: 184,
      title: "Audit design token contrast in dark and light themes",
      status: "in_progress",
      projectId: "p-setsuna",
      projectIds: ["p-setsuna"],
      conversationId: null,
      createdBy: { kind: "user", agentId: null },
      assigneeAgentId: "runtime:claude",
      runStatus: "failed",
      runStartedAt: fixedNow - 22 * 60_000,
      runFinishedAt: fixedNow - 9 * 60_000,
      lastActivityAt: fixedNow - 9 * 60_000,
      comments: 1,
      createdAt: fixedNow - 3_600_000,
      updatedAt: fixedNow - 9 * 60_000,
    },
    {
      id: "t-190",
      number: 190,
      completedAt: Math.max(today, fixedNow - 90 * 60_000),
      title: "Mount copy-on-write LayerFS store on ext4",
      status: "done",
      projectId: "p-layerfs",
      projectIds: ["p-layerfs"],
      conversationId: "conv-leader",
      originConversationId: "conv-leader",
      createdBy: { kind: "agent", agentId: "mira" },
      assigneeAgentId: "mira",
      runStatus: "completed",
      runStartedAt: fixedNow - 146 * 60_000,
      runFinishedAt: fixedNow - 122 * 60_000,
      waitPeriods: [
        {
          status: "in_review",
          start: fixedNow - 122 * 60_000,
          end: Math.max(today, fixedNow - 90 * 60_000),
        },
      ],
      lastActivityAt: fixedNow - 90 * 60_000,
      comments: 2,
      createdAt: fixedNow - 9_600_000,
      updatedAt: fixedNow - 90 * 60_000,
    },
    {
      id: "t-191",
      number: 191,
      title: "Stream incremental checkpoint deltas during active turns",
      status: "in_progress",
      dependsOn: [
        {
          taskId: "t-190",
          number: 190,
          title: "Mount copy-on-write LayerFS store on ext4",
          state: "done",
          requireDone: false,
        },
      ],
      projectId: "p-layerfs",
      projectIds: ["p-layerfs"],
      conversationId: "conv-leader",
      originConversationId: "conv-leader",
      createdBy: { kind: "agent", agentId: "mira" },
      assigneeAgentId: "mira",
      runStatus: "running",
      runStartedAt: fixedNow - 5 * 60_000,
      lastActivityAt: fixedNow - 45_000,
      comments: 3,
      createdAt: fixedNow - 5_000_000,
      updatedAt: fixedNow - 45_000,
      usage: {
        tokens: {
          input: 290_000,
          output: 44_000,
          cacheRead: 210_000,
          cacheWrite: 30_000,
          total: 574_000,
          cost: 0.56,
          unpriced: 0,
          cacheReportedRead: 210_000,
          cacheReportedPrompt: 290_000,
        },
        model: "claude-opus-4-6",
        models: 1,
        runs: 1,
        runsWithoutData: 0,
        liveSessionId: "sess-191",
      },
    },
    {
      id: "t-192",
      number: 192,
      title: "Prune orphaned snapshot branches after merge",
      status: "blocked",
      dependsOn: [
        {
          taskId: "t-189",
          number: 189,
          title: "Legacy GC sweep",
          state: "cancelled",
          requireDone: true,
        },
      ],
      waitingOn: [
        {
          taskId: "t-189",
          number: 189,
          title: "Legacy GC sweep",
          state: "cancelled",
          via: null,
        },
      ],
      projectId: "p-layerfs",
      projectIds: ["p-layerfs"],
      conversationId: "conv-leader",
      originConversationId: "conv-leader",
      createdBy: { kind: "agent", agentId: "mira" },
      assigneeAgentId: "ada",
      runStatus: null,
      lastActivityAt: fixedNow - 15 * 60_000,
      comments: 2,
      createdAt: fixedNow - 4_800_000,
      updatedAt: fixedNow - 15 * 60_000,
    },
    {
      id: "t-193",
      number: 193,
      title: "Benchmark FUSE read-ahead latency",
      status: "backlog",
      projectId: "p-layerfs",
      projectIds: ["p-layerfs"],
      conversationId: null,
      createdBy: { kind: "user", agentId: null },
      assigneeAgentId: null,
      runStatus: null,
      comments: 0,
      createdAt: fixedNow - 3_000_000,
      updatedAt: fixedNow - 50 * 60_000,
    },
    {
      id: "t-201",
      number: 201,
      title: "Sync token quota ledger on gpu-cluster-02",
      status: "in_progress",
      projectId: "p-orca",
      projectIds: ["p-orca"],
      conversationId: "conv-leader",
      originConversationId: "conv-leader",
      createdBy: { kind: "agent", agentId: "ada" },
      assigneeAgentId: "sora",
      runStatus: "queued",
      queueReason: "machine_offline",
      runStartedAt: fixedNow - 35 * 60_000,
      lastActivityAt: fixedNow - 35 * 60_000,
      comments: 1,
      createdAt: fixedNow - 4_000_000,
      updatedAt: fixedNow - 35 * 60_000,
    },
    {
      id: "t-202",
      number: 202,
      title: "Rotate upstream TLS certificates",
      status: "todo",
      dependsOn: [
        {
          taskId: "t-201",
          number: 201,
          title: "Sync token quota ledger on gpu-cluster-02",
          state: "waiting",
          requireDone: false,
        },
      ],
      waitingOn: [
        {
          taskId: "t-201",
          number: 201,
          title: "Sync token quota ledger on gpu-cluster-02",
          state: "waiting",
          via: null,
        },
      ],
      projectId: "p-orca",
      projectIds: ["p-orca"],
      conversationId: null,
      createdBy: { kind: "user", agentId: null },
      assigneeAgentId: "sora",
      runStatus: null,
      comments: 0,
      createdAt: fixedNow - 3_200_000,
      updatedAt: fixedNow - 42 * 60_000,
    },
  ] as unknown as BoardTaskView[];
}

function detailOf(task: BoardTaskView): BoardTaskDetail {
  return {
    ...task,
    executionConversationId: `exec-${task.id}`,
    description: `Detailed specification for #${task.number}: ${task.title}.`,
    artifacts: [],
    projectId: task.projectId ?? null,
    workspace: {
      mode: "worktree",
      base: null,
      path: `/w/${task.id}`,
      branch: `yuki/task-${task.number}`,
    },
    originConversationId: task.originConversationId ?? null,
    runs: [],
  } as unknown as BoardTaskDetail;
}

const bootRaw = UrlScheme.url() ?? "";
const bootQuery = new URLSearchParams(bootRaw.split("?")[1] ?? "");
const bootScenario = signal(bootQuery.get("scenario") ?? "dense");
const bootTasksOnly = signal(bootQuery.get("tasksOnly") === "1");
const bootSkin = signal<PaletteId>(storedPalette(bootQuery.get("skin")));
const bootControls = signal(bootQuery.has("controls"));

export function DispatchFixture(props: {
  scenario?: string;
  skin?: PaletteId;
  controls?: boolean;
  tasksOnly?: boolean;
}) {
  const host = createHost();
  host.address.set({ origin: "http://127.0.0.1:4317" });
  const calls = signal<string[]>([]);
  const currentScenario = () => props.scenario ?? bootScenario();
  const tasks = buildTasks(currentScenario());
  const archivedTasks: BoardTaskView[] = [
    {
      id: "t-150",
      number: 150,
      completedAt: today - 1,
      title: "Initial task board prototype",
      status: "done",
      projectId: "p-setsuna",
      projectIds: ["p-setsuna"],
      conversationId: null,
      createdBy: { kind: "user", agentId: null },
      assigneeAgentId: "ada",
      runStatus: "completed",
      archivedAt: fixedNow - 86_400_000,
      comments: 1,
      createdAt: fixedNow - 172_800_000,
      updatedAt: fixedNow - 86_400_000,
    } as unknown as BoardTaskView,
  ];
  const leaderConversation: ConversationSummary = {
    id: "conv-leader",
    type: "global_leader",
    projectId: null,
    kind: "group",
    name: "Leader",
    archived: false,
    stewardId: "ada",
    participants: ["ada"],
    lastSeq: 1,
    readSeq: 1,
    unread: 0,
    preview: "All 3 project sectors reporting live telemetry.",
    lastMessageAt: fixedNow - 120_000,
    createdAt: fixedNow - 86_400_000,
    updatedAt: fixedNow - 120_000,
  } as unknown as ConversationSummary;

  const inboxItems: InboxItemView[] =
    currentScenario() === "dense"
      ? ([
          {
            id: "inb-182",
            kind: "task_review",
            taskId: "t-182",
            taskNumber: 182,
            title: "Render honeycomb agent workstations & status conduits",
            projectId: "p-setsuna",
            conversationId: "conv-leader",
            unread: true,
            at: fixedNow - 12 * 60_000,
            createdAt: fixedNow - 12 * 60_000,
            updatedAt: fixedNow - 12 * 60_000,
          },
        ] as unknown as InboxItemView[])
      : [];

  const taskTargets: Record<string, unknown> = {};
  const convTargets: Record<string, unknown> = {
    "conversations.conv-leader": {
      version: 1,
      revisions: {},
      sections: {
        members: [
          { agentId: "ada", status: "idle", sessionId: null, lastSeq: 1 },
        ],
        info: {
          id: "conv-leader",
          type: "global_leader",
          kind: "group",
          stewardId: "ada",
          projectId: null,
          name: "Leader",
        },
        timeline: {
          messages: [
            {
              id: "m-1",
              conversationId: "conv-leader",
              seq: 1,
              kind: "message",
              author: "agent",
              agentId: "ada",
              text: "Setsuna, LayerFS, and Orca Gateway tasks are queued and running.",
              thinking: "",
              status: "done",
              revision: 1,
              rootMessageId: null,
              replyToId: null,
              mentions: [],
              createdAt: fixedNow - 120_000,
              updatedAt: fixedNow - 120_000,
              data: {},
            } satisfies MessageView,
          ],
          hasMore: false,
          held: [],
        },
      },
    },
  };

  for (const item of [...tasks, ...archivedTasks]) {
    taskTargets[`tasks.${item.id}`] = {
      version: 1,
      revisions: {},
      sections: { task: detailOf(item), activity: [] },
    };
    const execId =
      item.assigneeAgentId?.startsWith("runtime:") === true
        ? "mira"
        : (item.assigneeAgentId ?? "ada");
    convTargets[`conversations.exec-${item.id}`] = {
      version: 1,
      revisions: {},
      sections: {
        members: [
          { agentId: execId, status: "idle", sessionId: null, lastSeq: 1 },
        ],
        info: {
          id: `exec-${item.id}`,
          kind: "group",
          stewardId: execId,
          projectId: item.projectId ?? "p-setsuna",
          name: item.title,
        },
        timeline: {
          messages: [
            {
              id: `msg-${item.id}`,
              conversationId: `exec-${item.id}`,
              seq: 1,
              kind: "message",
              author: "agent",
              agentId: execId,
              text: `Working on #${item.number}: ${item.title}`,
              thinking: "",
              status: "done",
              revision: 1,
              rootMessageId: null,
              replyToId: null,
              mentions: [],
              createdAt: fixedNow - 60_000,
              updatedAt: fixedNow - 60_000,
              data: {},
            } satisfies MessageView,
          ],
          hasMore: false,
          held: [],
        },
      },
    };
  }

  const reviewsFor = (list: BoardTaskView[]) =>
    list.flatMap((task) =>
      task.status === "in_review" &&
      task.waitPeriods?.at(-1)?.status === "in_review"
        ? [
            {
              id: `review:move-${task.number}:report-${task.number}`,
              taskId: task.id,
              at: expectPresent(task.waitPeriods.at(-1)).start,
              summary:
                "Updated the task layout and verified the status indicators on desktop and phone.",
            },
          ]
        : [],
    );
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "conversations.ensureGlobalLeader",
      "conversations.openProjectChat",
      "conversations.create",
      "conversations.send",
      "agents.resolveRuntime",
      "tasks.create",
      "tasks.update",
      "tasks.archive",
      "tasks.removeDependency",
      "inbox.markRead",
      "inbox.markAllRead",
      ...(bootQuery.has("legacy") ? [] : ["inbox.review"]),
    ],
    targets: {
      ...state.targets,
      machines: { version: 1, revisions: {}, sections: { list: machines } },
      agents: { version: 1, revisions: {}, sections: { list: baseAgents } },
      projects: { version: 1, revisions: {}, sections: { list: baseProjects } },
      conversations: {
        version: 1,
        revisions: {},
        sections: {
          list: [leaderConversation],
          globalLeader: {
            agentId: "ada",
            conversationId: "conv-leader",
          },
        },
      },
      inbox: {
        version: 1,
        revisions: {},
        sections: { items: inboxItems, reviews: reviewsFor(tasks) },
      },
      tasks: {
        version: 1,
        revisions: {},
        sections: {
          list: tasks,
          archived: archivedTasks,
        },
      },
      "sessions.sess-101": {
        version: 1,
        revisions: {},
        sections: {
          metrics: { tokensPerSec: 48.6 },
          transcript: { messages: [] },
        },
      },
      "sessions.sess-180": {
        version: 1,
        revisions: {},
        sections: { metrics: { tokensPerSec: 64.2 } },
      },
      "sessions.sess-191": {
        version: 1,
        revisions: {},
        sections: {
          metrics: { tokensPerSec: 39.4 },
          transcript: { messages: [] },
        },
      },
      ...taskTargets,
      ...convTargets,
    },
  }));

  const mutateTask = (taskId: string, patch: Partial<BoardTaskView>) => {
    host.state.update((state) => {
      const current =
        (state.targets.tasks?.sections.list as BoardTaskView[]) ?? [];
      const next = current.map((one) => {
        if (one.id !== taskId) {
          return one;
        }
        const result = { ...one, ...patch };
        if (patch.status && patch.status !== one.status && !patch.waitPeriods) {
          const at = Date.now();
          const periods = (one.waitPeriods ?? []).map((p) =>
            p.end === undefined ? { ...p, end: at } : p,
          );
          if (patch.status === "later" || patch.status === "in_review") {
            periods.push({ status: patch.status, start: at });
          }
          result.waitPeriods = periods;
        }
        return result;
      });
      const updated = next.find((one) => one.id === taskId);
      return {
        ...state,
        targets: {
          ...state.targets,
          inbox: {
            version: (state.targets.inbox?.version ?? 1) + 1,
            revisions: {},
            sections: { items: inboxItems, reviews: reviewsFor(next) },
          },
          tasks: {
            version: (state.targets.tasks?.version ?? 1) + 1,
            revisions: {},
            sections: {
              ...state.targets.tasks?.sections,
              list: next,
            },
          },
          ...(updated
            ? {
                [`tasks.${taskId}`]: {
                  version: 2,
                  revisions: {},
                  sections: { task: detailOf(updated), activity: [] },
                },
              }
            : {}),
        },
      };
    });
  };

  host.call = (async (target: string, action: string, args: unknown) => {
    calls.update((previous) => [
      ...previous,
      `${target}.${action}:${JSON.stringify(args)}`,
    ]);
    if (target === "taskWorkspace" && action === "status") {
      const task = [...tasks, ...archivedTasks].find(
        (item) => item.id === (args as { taskId: string }).taskId,
      );
      if (task) {
        return {
          branch: `yuki/task-${task.number}`,
          path: `/w/${task.id}`,
          changes: [],
          plus: 0,
          minus: 0,
          truncated: false,
        };
      }
    }
    if (target === "inbox" && action === "review") {
      const { taskId, decision } = args as { taskId: string; decision: string };
      mutateTask(
        taskId,
        decision === "accept"
          ? { status: "done", completedAt: Date.now() }
          : {
              status: "in_progress",
              runStatus: "running",
              runStartedAt: Date.now(),
            },
      );
      return { taskId };
    }
    if (target === "tasks" && action === "update") {
      const payload = args as { taskId: string; status?: BoardTaskStatus };
      if (payload.status) {
        mutateTask(payload.taskId, { status: payload.status });
      }
      return { ok: true };
    }
    if (target === "tasks" && action === "removeDependency") {
      const payload = args as { taskId: string; dependsOn: string };
      const existing = host.tasks().find((one) => one.id === payload.taskId);
      if (existing) {
        mutateTask(payload.taskId, {
          status: "todo",
          dependsOn: (existing.dependsOn ?? []).filter(
            (edge) => edge.taskId !== payload.dependsOn,
          ),
          waitingOn: (existing.waitingOn ?? []).filter(
            (edge) => edge.taskId !== payload.dependsOn,
          ),
        });
      }
      return { ok: true };
    }
    if (target === "tasks" && action === "create") {
      const payload = args as { title?: string; projectId?: string | null };
      const created: BoardTaskView = {
        id: "t-299",
        number: 299,
        title: payload.title ?? "Created task",
        status: "todo",
        projectId: payload.projectId ?? "p-setsuna",
        projectIds: [payload.projectId ?? "p-setsuna"],
        conversationId: "conv-leader",
        createdBy: { kind: "user", agentId: null },
        assigneeAgentId: "ada",
        runStatus: null,
        comments: 0,
        createdAt: fixedNow,
        updatedAt: fixedNow,
      } as unknown as BoardTaskView;
      host.state.update((state) => ({
        ...state,
        targets: {
          ...state.targets,
          tasks: {
            version: (state.targets.tasks?.version ?? 1) + 1,
            revisions: {},
            sections: {
              ...state.targets.tasks?.sections,
              list: [created, ...host.tasks()],
            },
          },
          "tasks.t-299": {
            version: 1,
            revisions: {},
            sections: { task: detailOf(created), activity: [] },
          },
          "conversations.exec-t-299": convTargets[
            "conversations.exec-t-180"
          ] as never,
        },
      }));
      return { task: detailOf(created) };
    }
    return {};
  }) as typeof host.call;

  const targetNumber = currentScenario() === "single" ? 101 : 191;
  const simulate = (runStatus: "queued" | "running" | "completed") => {
    mutateTask(`t-${targetNumber}`, {
      status: runStatus === "completed" ? "in_review" : "in_progress",
      runStatus,
      ...(runStatus === "completed"
        ? {
            waitPeriods: [{ status: "in_review", start: fixedNow - 60_000 }],
            runFinishedAt: fixedNow - 60_000,
          }
        : {}),
      queueReason: runStatus === "queued" ? "machine_offline" : null,
    });
  };
  let seq = 0;
  function toolResult() {
    const key = `sessions.sess-${targetNumber}`;
    seq++;
    const message = {
      role: "toolResult",
      toolCallId: `call-${seq}`,
      toolName: "read",
      content: [],
      isError: false,
      timestamp: fixedNow,
    };
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        [key]: {
          version: seq + 1,
          revisions: {},
          sections: {
            ...state.targets[key]?.sections,
            transcript: {
              messages: [{ entryId: `e-${seq}`, seq, at: fixedNow, message }],
            },
          },
        },
      },
    }));
  }
  const layout = () => layoutOf(windowSize().width);
  const openTaskId = signal("");
  const theme = signal<"light" | "dark" | "system">("system");
  const skin = signal<PaletteId>(props.skin ?? bootSkin());
  const chatWidth = signal<ChatWidth>("standard");
  const chatRail = signal(true);
  const fonts = signal({ interface: "", mono: "" });
  const isTasksOnly = () => props.tasksOnly ?? bootTasksOnly();
  const showControls = () => props.controls ?? bootControls();

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <Fonts.Provider value={fonts}>
          <Palette.Provider value={() => palette(colorScheme(), skin())}>
            <View style={{ flex: 1 }}>
              <If when={showControls()}>
                <View
                  style={{
                    flexDirection: "row",
                    gap: 8,
                    paddingHorizontal: 8,
                    height: 24,
                    alignItems: "center",
                  }}
                >
                  <View
                    role="button"
                    accessibilityLabel="Simulate reassign t-191"
                    onPress={() => {
                      mutateTask("t-191", {
                        assigneeAgentId: "kai",
                        status: "in_review",
                        runStatus: "completed",
                        waitPeriods: [
                          { status: "in_review", start: fixedNow - 120_000 },
                        ],
                        runFinishedAt: fixedNow - 120_000,
                      });
                    }}
                  >
                    <Text>Reassign 191</Text>
                  </View>
                  <Each of={["queued", "running", "completed"] as const}>
                    {(state) => (
                      <View
                        role="button"
                        accessibilityLabel={state()}
                        onPress={() => {
                          simulate(state());
                        }}
                      >
                        <Text>{state()}</Text>
                      </View>
                    )}
                  </Each>
                  <View
                    role="button"
                    accessibilityLabel="Tool result"
                    onPress={toolResult}
                  >
                    <Text>Tool result</Text>
                  </View>
                  <View
                    role="button"
                    accessibilityLabel="Accept"
                    onPress={() => {
                      mutateTask(`t-${targetNumber}`, {
                        status: "done",
                        completedAt: Date.now(),
                      });
                    }}
                  >
                    <Text>Accept</Text>
                  </View>
                </View>
                <Text testID="fixture-calls" style={{ numberOfLines: 1 }}>
                  {calls().join(" | ")}
                </Text>
              </If>
              <If when={isTasksOnly()}>
                <TaskWorkspace
                  layout={layout()}
                  taskId={openTaskId()}
                  onOpen={openTaskId.set}
                  onRelatedTask={openTaskId.set}
                  onClose={() => {
                    openTaskId.set("");
                  }}
                  onCreate={() => {}}
                />
              </If>
              <If when={!isTasksOnly()}>
                <Workspace
                  layout={layout()}
                  theme={theme()}
                  onTheme={theme.set}
                  paletteId={skin()}
                  onPalette={skin.set}
                  chatWidth={chatWidth()}
                  onChatWidth={chatWidth.set}
                  chatRail={chatRail()}
                  onChatRail={chatRail.set}
                  onFonts={fonts.set}
                />
              </If>
            </View>
          </Palette.Provider>
        </Fonts.Provider>
      </Screen.Provider>
    </Host.Provider>
  );
}
