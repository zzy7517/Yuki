import { Button, Fonts, Palette, Screen, layer, sizes } from "../../src/ui";
import type {
  AgentView,
  ArtifactSummary,
  BoardTaskView,
  InboxItemView,
  InteractionView,
  MachineView,
  ProjectView,
} from "@yuki/client-contracts";
import {
  colorScheme,
  mount,
  Overlay,
  signal,
  Text,
  UrlScheme,
  View,
} from "nsh";
import { palette } from "../../src/components";
import { NotificationHost } from "../../src/components/notifications";

import {
  ConversationPanel,
  type PanelTab,
} from "../../src/pages/chat/conversation-panel";
import { createHost, Host } from "../../src/services/host";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

const rawUrl = UrlScheme.url() ?? "";
const query = (() => {
  const at = rawUrl.indexOf("?");
  return at === -1
    ? new URLSearchParams()
    : new URLSearchParams(rawUrl.slice(at + 1));
})();

const scenario = query.get("scenario") ?? "mixed";
const needs = scenario === "needs";
const showControls = query.get("controls") === "1";
const forcedScheme = query.get("scheme") as "light" | "dark" | null;

const now = Date.now();
const chatId = "global-leader-chat";

const agent = (
  id: string,
  name: string,
  runtime: AgentView["runtime"],
  machineId: string | null = null,
): AgentView => ({
  id,
  name,
  instructions: "",
  persona: "",
  runtime,
  model: `${runtime}:default`,
  thinkingLevel: null,
  machineId,
  plugins: [],
  skippedPlugins: [],
  systemRole: null,
  avatarSeed: null,
  avatarSeeds: [],
  home: `/home/${id}`,
  homeProjectId: `home-${id}`,
  status: "idle",
  createdAt: 0,
  updatedAt: 0,
});

const agents: AgentView[] = [
  agent("a-codex", "Codex Worker", "codex"),
  agent("a-claude", "Claude Worker", "claude"),
  agent("a-cursor", "Cursor Worker", "cursor"),
  agent("a-grok", "Grok Worker", "grok", "m-dev"),
];

const machines = [
  { id: "m-local", kind: "primary", name: "This computer", status: "online" },
  { id: "m-dev", kind: "ssh", name: "dev", status: "offline" },
] as unknown as MachineView[];

const project = (id: string, name: string): ProjectView => ({
  id,
  machineId: "m-local",
  path: `/workspace/${id}`,
  display: `~/workspace/${id}`,
  name,
  kind: "project",
  ownerAgentId: null,
  archived: false,
  leaderAgentId: "a-codex",
  createdAt: 0,
  updatedAt: 0,
});

const projects: ProjectView[] = [
  project("p-setsuna", "setsuna"),
  project("p-layerfs", "layerfs"),
  project("p-orca", "orca"),
  project("p-companion", "yuki-mobile-companion-workspace"),
];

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
    createdBy: { kind: "agent", agentId: "a-codex" },
    assigneeAgentId: "a-codex",
    originConversationId: chatId,
    conversationId: chatId,
    projectId: "p-setsuna",
    runStatus: null,
    comments: 0,
    createdAt: now - 5 * day,
    updatedAt: now - 30 * minute,
    ...extra,
  };
}

/** Background tasks from other chats so the global total (87) differs sharply from this chat. */
function otherChatTasks(count: number): BoardTaskView[] {
  return Array.from({ length: count }, (_, i) =>
    makeTask(`other-${i}`, 10 + i, `Other project task ${i + 1}`, {
      originConversationId: "other-chat",
      conversationId: "other-chat",
      projectId: i % 2 === 0 ? "p-layerfs" : "p-orca",
      status: i % 3 === 0 ? "done" : "in_progress",
      runStatus: i % 3 === 0 ? "completed" : "running",
      runStartedAt: now - (i + 2) * minute,
    }),
  );
}

function initialTasks(): BoardTaskView[] {
  if (needs) {
    return [
      makeTask("live", 390, "同步搜索索引", {
        nextAction: "answer_question",
        runStatus: "running",
        runStartedAt: now - 6 * minute,
      }),
      makeTask("other", 381, "修复移动端登录", {
        status: "in_review",
        runStatus: "completed",
        projectId: "p-orca",
        originConversationId: null,
        createdBy: { kind: "user", agentId: null },
      }),
      makeTask("private", 382, "隐藏任务", {
        status: "in_review",
        projectId: "hidden",
        originConversationId: null,
      }),
      makeTask("queue", 388, "更新预览环境", { runStatus: "queued" }),
    ];
  }
  if (scenario === "empty") {
    return otherChatTasks(20);
  }
  if (scenario === "alignment") {
    return [
      makeTask("a-rev-now", 240, "验证审核中刚刚更新时的图标对齐", {
        status: "in_review",
        assigneeAgentId: "a-claude",
        projectId: "p-setsuna",
        runStatus: "completed",
        lastActivityAt: now - 20_000,
      }),
      makeTask("a-rev-min", 239, "验证审核中双位数分钟前的图标对齐", {
        status: "in_review",
        assigneeAgentId: "a-codex",
        projectId: "p-setsuna",
        runStatus: "completed",
        lastActivityAt: now - 59 * minute,
      }),
      makeTask("a-rev-hr", 238, "验证审核中小时前的图标对齐", {
        status: "in_review",
        assigneeAgentId: "a-cursor",
        projectId: "p-layerfs",
        runStatus: "completed",
        lastActivityAt: now - 2 * hour,
      }),
      makeTask("a-rev-day", 237, "验证审核中多天前的图标对齐", {
        status: "in_review",
        assigneeAgentId: "a-claude",
        projectId: "p-orca",
        runStatus: "completed",
        lastActivityAt: now - 10 * day,
      }),
      makeTask("a-run-sub", 236, "验证运行不足一分钟时的蓝圈对齐", {
        status: "in_progress",
        assigneeAgentId: "a-codex",
        projectId: "p-setsuna",
        runId: "run-a-sub",
        runStatus: "starting",
        runStartedAt: now - 20_000,
        lastActivityAt: now - 20_000,
      }),
      makeTask("a-run-3m", 235, "验证运行三分钟时的蓝圈对齐", {
        status: "in_progress",
        assigneeAgentId: "a-claude",
        projectId: "p-setsuna",
        runId: "run-a-3m",
        runStatus: "running",
        runStartedAt: now - 3 * minute,
        lastActivityAt: now - 1 * minute,
      }),
      makeTask("a-run-12m", 234, "验证运行十二分钟时的蓝圈对齐", {
        status: "in_progress",
        assigneeAgentId: "a-cursor",
        projectId: "p-layerfs",
        runId: "run-a-12m",
        runStatus: "running",
        runStartedAt: now - 12 * minute,
        lastActivityAt: now - 1 * minute,
      }),
      makeTask("a-run-2h", 233, "验证运行两小时时的蓝圈对齐", {
        status: "in_progress",
        assigneeAgentId: "a-codex",
        projectId: "p-orca",
        runId: "run-a-2h",
        runStatus: "running",
        runStartedAt: now - 2 * hour,
        lastActivityAt: now - 5 * minute,
      }),
      makeTask("a-run-10d", 232, "验证运行十天时的蓝圈对齐", {
        status: "in_progress",
        assigneeAgentId: "a-claude",
        projectId: "p-setsuna",
        runId: "run-a-10d",
        runStatus: "running",
        runStartedAt: now - 10 * day,
        lastActivityAt: now - 1 * hour,
      }),
      makeTask("a-run-nomark", 231, "验证无运行时标志行与有标志行蓝圈对齐", {
        status: "in_progress",
        assigneeAgentId: "deleted-agent",
        projectId: "p-setsuna",
        runId: "run-a-nomark",
        runStatus: "running",
        runStartedAt: now - 4 * minute,
        lastActivityAt: now - 1 * minute,
      }),
      makeTask("a-inline", 230, "验证文字状态行间距与截断不受图标对齐影响", {
        status: "in_progress",
        assigneeAgentId: "a-cursor",
        projectId: "p-companion",
        runStatus: "interrupted",
        lastActivityAt: now - 42 * minute,
      }),
    ];
  }
  if (scenario === "history-only") {
    return [
      makeTask("t-194", 194, "重构任务侧栏执行者标志与改派同步逻辑", {
        status: "done",
        assigneeAgentId: "a-codex",
        projectId: "p-setsuna",
        runStatus: "completed",
        lastActivityAt: now - 1 * day,
      }),
      makeTask("t-193", 193, "补齐长标题在窄屏抽屉里的换行与省略测试", {
        status: "done",
        assigneeAgentId: "a-claude",
        projectId: "p-layerfs",
        runStatus: "completed",
        lastActivityAt: now - 2 * day,
      }),
      makeTask("t-184", 184, "废弃旧版轮询拉取状态方案", {
        status: "cancelled",
        assigneeAgentId: "a-cursor",
        projectId: "p-orca",
        runStatus: "interrupted",
        lastActivityAt: now - 3 * day,
      }),
      ...otherChatTasks(20),
    ];
  }
  const here: BoardTaskView[] = [
    // Done & cancelled mixed in input to verify grouping & folding
    makeTask("t-194", 194, "重构任务侧栏执行者标志与改派同步逻辑", {
      status: "done",
      assigneeAgentId: "a-codex",
      projectId: "p-setsuna",
      runStatus: "completed",
      lastActivityAt: now - 1 * day,
    }),
    makeTask("t-184", 184, "废弃旧版轮询拉取状态方案", {
      status: "cancelled",
      assigneeAgentId: "a-claude",
      projectId: "p-orca",
      runStatus: "interrupted",
      lastActivityAt: now - 3 * day,
    }),
    // Waiting on user (Needs you)
    makeTask(
      "t-197",
      197,
      "修复工作区差异视图在超长中文文件名、深层嵌套目录路径与多端窄屏侧栏下的换行裁剪和滚动定位问题",
      {
        status: "in_review",
        assigneeAgentId: "a-claude",
        projectId: "p-setsuna",
        runStatus: "completed",
        lastActivityAt: now - 2 * hour,
      },
    ),
    makeTask(
      "t-196",
      196,
      "为桌面端任务详情页补充顶部快捷操作与键盘无障碍焦点环验证",
      {
        status: "in_review",
        assigneeAgentId: "a-codex",
        projectId: "p-setsuna",
        runStatus: "completed",
        lastActivityAt: now - 3 * hour,
      },
    ),
    makeTask(
      "t-195",
      195,
      "确认远端索引重建失败时是否默认保留旧快照并等待用户确认",
      {
        status: "blocked",
        assigneeAgentId: "a-cursor",
        projectId: "p-layerfs",
        runStatus: "interrupted",
        lastActivityAt: now - 18 * minute,
      },
    ),
    makeTask("t-192", 192, "清理旧协议兼容层并移除已废弃的同步握手分支", {
      status: "blocked",
      assigneeAgentId: "a-grok",
      projectId: "p-orca",
      runStatus: null,
      waitingOn: [
        {
          taskId: "t-184",
          number: 184,
          title: "废弃旧版轮询拉取状态方案",
          status: "cancelled",
          state: "cancelled",
          via: null,
        },
      ],
      lastActivityAt: now - 1 * hour,
    }),
    makeTask("t-191", 191, "修复 SSH 远端构建脚本在断开重连后的产物校验失败", {
      status: "in_progress",
      assigneeAgentId: "a-claude",
      projectId: "p-setsuna",
      runStatus: "failed",
      lastActivityAt: now - 12 * minute,
    }),
    // Running (actively executing tasks)
    makeTask(
      "t-198",
      198,
      "精简 Yuki Leader 右侧任务栏，优先展示待处理任务并折叠历史",
      {
        status: "in_progress",
        assigneeAgentId: "a-codex",
        projectId: "p-setsuna",
        runId: "run-198",
        runStatus: "running",
        runStartedAt: now - 6 * minute,
        lastActivityAt: now - 1 * minute,
      },
    ),
    makeTask("t-190", 190, "启动多项目蜂巢工位链路增量同步验证", {
      status: "in_progress",
      assigneeAgentId: "a-claude",
      projectId: "p-orca",
      runId: "run-190",
      runStatus: "starting",
      runStartedAt: now - 25_000,
      lastActivityAt: now - 25_000,
    }),
    makeTask("t-189", 189, "在 dev 远端主机执行冷启动缓存命中基准测试", {
      status: "in_progress",
      assigneeAgentId: "a-grok",
      projectId: "p-layerfs",
      runStatus: "queued",
      queueReason: "machine_offline",
      lastActivityAt: now - 25 * minute,
    }),
    makeTask("t-188", 188, "重构移动端离线草稿同步队列与冲突恢复状态机", {
      status: "in_progress",
      assigneeAgentId: "a-cursor",
      projectId: "p-companion",
      runStatus: "interrupted",
      lastActivityAt: now - 42 * minute,
    }),
    makeTask("t-187", 187, "整理设计系统颜色 token 对比度校验基线", {
      status: "in_progress",
      assigneeAgentId: "a-codex",
      projectId: "p-setsuna",
      runStatus: null,
      updatedAt: now - 53 * minute,
    }),
    makeTask("t-186", 186, "等待上游内核模块合并后再接入零拷贝缓存接口", {
      status: "blocked",
      assigneeAgentId: "a-claude",
      projectId: "p-layerfs",
      runStatus: null,
      lastActivityAt: now - 1 * hour,
    }),
    makeTask("t-185", 185, "补充跨平台无头回归截图对照文档", {
      status: "todo",
      assigneeAgentId: "deleted-agent",
      projectId: "p-setsuna",
      runStatus: null,
      waitingOn: [
        {
          taskId: "t-198",
          number: 198,
          title: "精简 Yuki Leader 右侧任务栏，优先展示待处理任务并折叠历史",
          status: "in_progress",
          state: "waiting",
          via: null,
        },
      ],
      lastActivityAt: now - 2 * hour,
    }),
  ];
  // Total 87 tasks globally (14 in this chat + 73 elsewhere)
  return [...here, ...otherChatTasks(73)];
}

function initialArchived(): BoardTaskView[] {
  if (needs || scenario === "empty") {
    return [];
  }
  return [
    makeTask("t-170", 170, "初始版 Leader 任务列表原型", {
      status: "done",
      assigneeAgentId: "a-claude",
      projectId: "p-setsuna",
      runStatus: "completed",
      archivedAt: now - 5 * day,
      lastActivityAt: now - 7 * day,
    }),
  ];
}

function initialInboxItems(): InboxItemView[] {
  if (needs) {
    const results = [
      "定时运行失败，无法连接。",
      "回归测试通过，耗时 42 秒。",
    ].map<InboxItemView>((detail, i) => ({
      id: `schedule:r${i}`,
      taskId: null,
      kind: "schedule",
      unread: true,
      archived: false,
      snoozeUntil: null,
      held: 0,
      woke: null,
      title: "同步搜索索引",
      number: null,
      detail,
      status: i === 0 ? "failed" : "succeeded",
      actorAgentId: "a-codex",
      conversationId: i === 0 ? null : "archived-run",
      messageId: i === 0 ? null : "r1",
      at: now - i * minute,
    }));
    const first = results.at(0);
    if (!first) {
      throw new Error("Missing scheduled run");
    }
    return [
      ...results,
      { ...first, id: "schedule:archived", archived: true },
      { ...first, id: "schedule:later", snoozeUntil: now + hour },
      {
        ...first,
        id: "report:worker",
        kind: "comment",
        report: true,
        taskId: "live",
        detail: "Worker update",
      },
    ];
  }
  if (scenario !== "mixed") {
    return [];
  }
  return [
    {
      id: "t-195",
      taskId: "t-195",
      kind: "question",
      unread: true,
      archived: false,
      snoozeUntil: null,
      held: 0,
      woke: null,
      title: "确认远端索引重建失败时是否默认保留旧快照并等待用户确认",
      number: 195,
      detail: "重建失败时是否保留旧快照？",
      status: "blocked",
      actorAgentId: "a-cursor",
      conversationId: chatId,
      messageId: "q-195",
      at: now - 18 * minute,
      surfacedAt: now - 18 * minute,
    },
  ];
}

function Fixture() {
  const host = createHost();
  const tasks = signal<BoardTaskView[]>(initialTasks());
  const archived = signal<BoardTaskView[]>(initialArchived());
  const inboxItems = signal<InboxItemView[]>(initialInboxItems());
  const pendingInteractions = signal<InteractionView[]>(
    needs
      ? [
          {
            id: "decision",
            taskId: "live",
            sessionId: "s1",
            questionId: "decision",
            agentId: "a-codex",
            conversationId: chatId,
            replyId: null,
            prompt: "本次更新采用哪种索引策略？",
            context: "推荐增量更新，避免中断搜索服务。",
            options: [
              "增量更新",
              "全量重建，保留旧索引直到新索引通过完整性校验，期间暂停增量写入。校验失败时继续使用旧索引，恢复写入后重新执行。",
            ],
            multi: false,
            status: "pending",
            answer: null,
            revision: 1,
            createdAt: now,
            updatedAt: now,
          },
        ]
      : [],
  );
  const markdown = query.get("markdown") === "1";
  const layoutMode = query.get("layout") === "phone" ? "phone" : "desktop";
  const reviews = needs
    ? [
        {
          id: "rev",
          taskId: "other",
          summary: markdown
            ? [
                "## 移动端登录修复说明",
                "",
                "- 修复 **OAuth 回调** 在 `iOS_WKWebView` 下的重定向丢失问题",
                "- 补充 [回归测试报告](https://example.com/report) 与真机验证记录",
                "",
                "| 平台 | 结果 |",
                "| :--- | :--- |",
                "| Android | 通过 |",
                "| iOS | 通过 |",
              ].join("\n")
            : "登录回调已修复，附 Android 和 iOS 的回归记录。",
          at: now - minute,
        },
        {
          id: "hidden-review",
          taskId: "private",
          summary: "Invisible delivery",
          at: now,
        },
      ]
    : [];
  let channels = needs
    ? [1, -1].map((sign) => ({
        id: `ch${sign}`,
        name: "客服机器人",
        platform: "telegram",
        agentId: "a-claude",
        enabled: true,
        status: "connected",
        allowedSenders: [],
        pairing: {
          code: "one-time",
          senderId: sign === 1 ? "2048" : "expired-sender",
          expiresAt: now + sign * minute,
        },
      }))
    : [];
  let version = 0;
  const retry = query.get("retry") === "1";
  const attempts = signal(0);
  const waitingFailure = signal(false);
  let release: (() => void) | undefined;
  if (query.get("native") === "1") {
    pendingInteractions.update((items) =>
      items.map((q) => ({
        ...q,
        replyId: "reply",
        questionId: "request",
        ask: {
          requestId: "request",
          questions: [
            {
              id: "branch",
              question: "选择部署分支",
              multiSelect: false,
              allowOther: false,
              secret: false,
              options: [
                { label: "stable", description: "推荐，已通过测试" },
                { label: "next" },
              ],
            },
          ],
        },
      })),
    );
  }
  if (query.get("draft") === "1") {
    const template = inboxItems().at(0);
    if (!template) {
      throw new Error("Expected a scheduled run");
    }
    inboxItems.update((rows) => [
      ...rows,
      {
        ...template,
        id: "draft:proposal",
        conversationId: chatId,
        kind: "draft",
        status: null,
        taskId: null,
        draftTaskId: "live",
        messageId: "proposal",
        draft: {
          title: "更新索引文档",
          description: "补充升级步骤。",
          projectId: "p-orca",
        },
      },
    ]);
  }
  const tab = signal<PanelTab>("NeedsYou");
  const arrivals = query.get("arrivals") === "1";
  const initialPending = pendingInteractions();
  if (arrivals) {
    pendingInteractions.set([]);
    channels = [];
    inboxItems.set([]);
    reviews.length = 0;
  }
  const model = signal("");
  const openedTask = signal("");
  const openedOverview = signal(0);
  const openedArtifact = signal("");
  const lastRpc = signal("");
  const withArtifacts = query.get("artifacts") === "1";
  const makeArtifact = (
    id: string,
    title: string,
    kind: ArtifactSummary["kind"],
    extra: Partial<ArtifactSummary> = {},
  ): ArtifactSummary => ({
    id,
    title,
    kind,
    currentVersion: 1,
    filename: `${id}.${kind === "svg" ? "svg" : "md"}`,
    contentType: kind === "svg" ? "image/svg+xml" : "text/markdown",
    size: 1024,
    sha256: `sha-${id}`,
    summary: "",
    projectId: "p-orca",
    taskId: "other",
    conversationId: null,
    originMessageId: null,
    createdBy: { kind: "agent", agentId: "a-codex" },
    sourceMachineId: null,
    pinned: false,
    kvBytes: 0,
    archivedAt: null,
    createdAt: now - 2 * hour,
    updatedAt: now - 5 * minute,
    ...extra,
  });
  const artifacts: ArtifactSummary[] = withArtifacts
    ? [
        makeArtifact("art-login-report", "移动端登录回归报告", "markdown", {
          currentVersion: 2,
          pinned: true,
          size: 4096,
        }),
        makeArtifact("art-login-trace", "OAuth 回调抓包图", "svg", {
          size: 2048,
          updatedAt: now - 10 * minute,
        }),
        makeArtifact("art-archived", "已归档旧稿", "markdown", {
          archivedAt: now - hour,
        }),
        makeArtifact("art-other-task", "无关任务产物", "markdown", {
          taskId: "live",
          projectId: "p-setsuna",
        }),
      ]
    : [];

  host.call = (async (domain: string, method: string, args?: unknown) => {
    lastRpc.set(`${domain}.${method}:${JSON.stringify(args ?? {})}`);
    if (needs) {
      const input = args && typeof args === "object" ? args : {};
      const ids = "ids" in input && Array.isArray(input.ids) ? input.ids : [];
      attempts.update((n) => n + 1);
      if (retry && attempts() === 1) {
        waitingFailure.set(true);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        waitingFailure.set(false);
        throw new Error("本次回复未送达。");
      }
      if (method === "answer" || method === "answerAsk") {
        pendingInteractions.set([]);
      }
      if (method === "confirmDraft" || method === "discardDraft") {
        inboxItems.update((rows) => rows.filter((i) => i.kind !== "draft"));
      }
      if (method === "review") {
        reviews.shift();
      }
      if (domain === "tasks" && method === "update") {
        const taskId = "taskId" in input ? String(input.taskId) : "";
        const status = "status" in input ? String(input.status) : "";
        if (taskId && (status === "later" || status === "in_review")) {
          tasks.update((all) =>
            all.map((t) =>
              t.id === taskId
                ? { ...t, status: status as BoardTaskView["status"] }
                : t,
            ),
          );
        }
      }
      if (method === "markRead") {
        const unread = "unread" in input ? Boolean(input.unread) : false;
        inboxItems.update((rows) =>
          rows.map((r) => (ids.includes(r.id) ? { ...r, unread } : r)),
        );
      }
      if (domain === "channels") {
        channels = [];
      }
      sync();
    }
    return { answered: true };
  }) as typeof host.call;

  function sync() {
    version++;
    host.state.set({
      ...host.state(),
      status: "open",
      ops: [
        ...(needs
          ? [
              "inbox.review",
              "inbox.answer",
              "inbox.markRead",
              "tasks.confirmDraft",
              "tasks.discardDraft",
              "tasks.update",
              "conversations.answerAsk",
              "channels.confirmPair",
              "channels.rejectPair",
            ]
          : []),
        ...(withArtifacts ? ["artifacts.list"] : []),
        "tasks.list",
        "tasks.interrupt",
        "tasks.rerun",
        "sessions.nativeActions",
      ],
      targets: {
        channels: {
          version,
          revisions: { list: String(version) },
          sections: { list: channels },
        },
        agents: {
          version: 1,
          revisions: { list: "1" },
          sections: { list: agents },
        },
        machines: {
          version: 1,
          revisions: { list: "1" },
          sections: { list: machines },
        },
        projects: {
          version: 1,
          revisions: { list: "1" },
          sections: { list: projects },
        },
        tasks: {
          version: 1,
          revisions: { list: "1", archived: "1" },
          sections: { list: tasks(), archived: archived() },
        },
        ...(withArtifacts
          ? {
              artifacts: {
                version: 1,
                revisions: { list: "1" },
                sections: { list: artifacts },
              },
            }
          : {}),
        inbox: {
          version: 1,
          revisions: {
            list: String(version),
            items: String(version),
            reviews: String(version),
          },
          sections: {
            list: pendingInteractions(),
            items: inboxItems(),
            reviews: [...reviews],
          },
        },
      },
    });
  }

  sync();

  const noop = () => {};
  const scheme = () => forcedScheme ?? colorScheme();

  return (
    <Screen.Provider value={() => layoutMode}>
      <Palette.Provider value={() => palette(scheme(), "default")}>
        <Fonts.Provider value={() => ({ interface: "", mono: "" })}>
          <Host.Provider value={host}>
            <View
              style={{
                flex: 1,
                ...(needs && layoutMode !== "phone"
                  ? { alignItems: "flex-end" }
                  : {}),
              }}
            >
              <View
                style={{
                  flex: 1,
                  width: needs && layoutMode !== "phone" ? sizes.panel : "100%",
                }}
              >
                <ConversationPanel
                  id={chatId}
                  layout={layoutMode}
                  drawer={false}
                  tab={tab}
                  global
                  model={model}
                  members={[]}
                  group={false}
                  memberSteps=""
                  onToggleSteps={noop}
                  onInvite={noop}
                  onRemove={noop}
                  onTask={(id) => {
                    openedTask.set(id);
                  }}
                  onOpenOverview={() => {
                    openedOverview.update((n) => n + 1);
                  }}
                  onRelatedTask={noop}
                  onCloseTask={noop}
                  onCloseDrawer={noop}
                  onOpenArtifact={(input) => {
                    openedArtifact.set(JSON.stringify(input));
                  }}
                />
              </View>
              <NotificationHost phone={layoutMode === "phone"} depth={0} />
              <If when={needs && showControls}>
                <Text>{`attempts:${attempts()}`}</Text>
                <If when={arrivals}>
                  <Button
                    label="Receive question"
                    onPress={() => {
                      pendingInteractions.set(initialPending);
                      sync();
                    }}
                  />
                  <Button
                    label="Withdraw question"
                    onPress={() => {
                      pendingInteractions.set([]);
                      sync();
                    }}
                  />
                </If>
                <If when={query.get("reconnect") === "1"}>
                  <Button
                    label="Disconnect"
                    onPress={() => {
                      host.state.set({
                        ...host.state(),
                        status: "reconnecting",
                      });
                    }}
                  />
                  <Button
                    label="Reconnect after remote changes"
                    onPress={() => {
                      pendingInteractions.set([]);
                      channels = [];
                      tasks.update((all) =>
                        all.map((t) =>
                          t.id === "live" ? { ...t, status: "cancelled" } : t,
                        ),
                      );
                      sync();
                    }}
                  />
                </If>
                <If when={retry}>
                  <Text>{host.error()}</Text>
                  <If when={waitingFailure()}>
                    <Overlay
                      style={{
                        position: "absolute",
                        left: 0,
                        bottom: 0,
                        zIndex: layer.toast,
                      }}
                    >
                      <Button label="Fail reply" onPress={() => release?.()} />
                    </Overlay>
                  </If>
                </If>
                <Text testID="needs-rpc">{lastRpc()}</Text>
                <Text testID="needs-opened">{openedTask()}</Text>
                <Text testID="needs-artifact">{openedArtifact()}</Text>
              </If>
              <If when={!needs && showControls}>
                <View testID="fixture-controls" style={{ flexShrink: 0 }}>
                  <Text testID="opened-task">{`opened:${openedTask()}`}</Text>
                  <Text testID="opened-overview">{`overview:${openedOverview()}`}</Text>
                  <Text testID="last-rpc">{`rpc:${lastRpc()}`}</Text>
                  <Button
                    label="Promote #198 to review"
                    onPress={() => {
                      tasks.update((all) =>
                        all.map((t) =>
                          t.id === "t-198"
                            ? {
                                ...t,
                                status: "in_review",
                                runStatus: "completed",
                                lastActivityAt: now,
                              }
                            : t,
                        ),
                      );
                      sync();
                    }}
                  />
                  <Button
                    label="Complete #197"
                    onPress={() => {
                      tasks.update((all) =>
                        all.map((t) =>
                          t.id === "t-197"
                            ? {
                                ...t,
                                status: "done",
                                runStatus: "completed",
                                lastActivityAt: now,
                              }
                            : t,
                        ),
                      );
                      sync();
                    }}
                  />
                  <Button
                    label="Fail #190"
                    onPress={() => {
                      tasks.update((all) =>
                        all.map((t) =>
                          t.id === "t-190"
                            ? {
                                ...t,
                                status: "in_progress",
                                runStatus: "failed",
                                lastActivityAt: now,
                              }
                            : t,
                        ),
                      );
                      sync();
                    }}
                  />
                  <Button
                    label="Answer #195"
                    onPress={() => {
                      inboxItems.update((all) =>
                        all.map((i) =>
                          i.id === "t-195" ? { ...i, archived: true } : i,
                        ),
                      );
                      sync();
                    }}
                  />
                  <Button
                    label="Reopen #194"
                    onPress={() => {
                      tasks.update((all) =>
                        all.map((t) =>
                          t.id === "t-194"
                            ? {
                                ...t,
                                status: "in_progress",
                                runStatus: "running",
                                runStartedAt: now - 2 * minute,
                                lastActivityAt: now,
                              }
                            : t,
                        ),
                      );
                      sync();
                    }}
                  />
                  <Button
                    label="Reassign #198"
                    onPress={() => {
                      tasks.update((all) =>
                        all.map((t) =>
                          t.id === "t-198"
                            ? { ...t, assigneeAgentId: "a-cursor" }
                            : t,
                        ),
                      );
                      sync();
                    }}
                  />
                </View>
              </If>
            </View>
          </Host.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    </Screen.Provider>
  );
}

mount(Fixture);
