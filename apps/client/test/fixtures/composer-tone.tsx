import { type Layout, Button, Palette, Screen } from "../../src/ui";
import type {
  AgentView,
  ConversationInfo,
  ConversationSummary,
  ConversationUsage,
  MemberView,
  MessageView,
} from "@yuki/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { useDesktopPanel } from "../../src/app/desktop-panel";
import { palette } from "../../src/components";

import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();

function makeAgent(
  id: string,
  name: string,
  model: string | null,
  status: AgentView["status"] = "idle",
): AgentView {
  return {
    id,
    name,
    instructions: "",
    persona: "",
    runtime: "codex",
    model,
    thinkingLevel: null,
    machineId: null,
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/workspace/setsuna",
    homeProjectId: "proj-1",
    status,
    createdAt: now - 1000,
    updatedAt: now - 1000,
  };
}

function Fixture() {
  const rawUrl = UrlScheme.url() ?? "";
  const query =
    (globalThis as { location?: { search?: string } }).location?.search ?? "";
  const url = `${rawUrl} ${query}`;
  const isRunning = url.includes("running");
  const isEmptyMetrics = url.includes("empty-metrics");
  const isHighContext = url.includes("high-context");
  const isTinyMetrics = url.includes("tiny-metrics");
  const withDetails = url.includes("details");
  const isHostOnlyBreakdown = url.includes("host-only");
  const isCachedBreakdown = url.includes("cached");
  const isDark = url.includes("dark");
  const initialPanelOpen = url.includes("panel-open");
  const showControls = !url.includes("clean");

  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });

  const activeConv = signal<"conv-a" | "conv-b">("conv-a");
  const activeAgentA = signal<"ada" | "bo">("ada");
  const boReplied = signal(false);
  const running = signal(isRunning);
  const calls = signal<string[]>([]);
  const desktopPanel = useDesktopPanel();
  desktopPanel.set(initialPanelOpen);

  const agentAda = makeAgent(
    "ada",
    "Ada",
    "codex:gpt-5.2",
    isRunning ? "working" : "idle",
  );
  const agentBo = makeAgent("bo", "Bo", "codex:gpt-5.1-codex", "idle");

  const englishSample = url.includes("en-sample");
  const messagesA = (busy: boolean): MessageView[] => [
    {
      id: "m1",
      conversationId: "conv-a",
      seq: 1,
      kind: "message",
      author: "user",
      agentId: null,
      text: englishSample
        ? "Optimize the Setsuna chat composer with Tone UI so key agent controls and session telemetry stay visible even when the right sidebar is closed."
        : "帮我看下当前聊天输入区的 Tone UI 适配方案，关掉右侧栏时也能看到当前智能体的关键指标和常用操作。",
      thinking: "",
      status: "done",
      revision: 1,
      mentions: [],
      rootMessageId: null,
      replyToId: null,
      data: {},
      createdAt: now - 120_000,
      updatedAt: now - 120_000,
    },
    {
      id: "m2",
      conversationId: "conv-a",
      seq: 2,
      kind: "message",
      author: "agent",
      agentId: "ada",
      text: busy
        ? englishSample
          ? "Reviewing composer actions, agent switcher, and narrow-width telemetry folding across skins..."
          : "正在梳理输入区操作、智能体切换和会话指标，先核对各端布局与窄屏折叠规则…"
        : englishSample
          ? "Updated the composer with Tone UI primitives: attachments and agent switching sit on the bottom-left, Send/Stop on the bottom-right, and a compact telemetry strip below shows the active agent's speed, tokens, cache hit rate, and context ring."
          : "已按 Tone UI 规范完成输入区优化：框内左下角聚合附件与智能体切换，右下角放置发送/停止按钮，框下以紧凑次要信息行展示当前智能体的速度、Token、缓存命中、上下文占比与会话详情。",
      thinking: "",
      status: busy ? "working" : "done",
      revision: 2,
      mentions: [],
      rootMessageId: "m1",
      replyToId: "m1",
      data: {},
      createdAt: now - 60_000,
      updatedAt: now - 10_000,
    },
  ];

  const messagesB: MessageView[] = [
    {
      id: "mb1",
      conversationId: "conv-b",
      seq: 1,
      kind: "message",
      author: "user",
      agentId: null,
      text: "检查一下会话 B 的智能体和指标切换。",
      thinking: "",
      status: "done",
      revision: 1,
      mentions: [],
      rootMessageId: null,
      replyToId: null,
      data: {},
      createdAt: now - 90_000,
      updatedAt: now - 90_000,
    },
  ];

  function syncState() {
    const busy = running();
    const chosen = activeAgentA();
    const ada = {
      ...agentAda,
      status: (busy && chosen === "ada"
        ? "working"
        : "idle") as AgentView["status"],
    };
    const bo = { ...agentBo };

    const infoA: ConversationInfo = {
      id: "conv-a",
      projectId: "proj-1",
      kind: "group",
      name: "Setsuna 输入区优化",
      goal: "",
      decided: "",
      archived: false,
      stewardId: chosen,
      directAgentId: chosen,
      type: "project",
      isMain: true,
      abilities: {
        edit: true,
        reset: "chat",
        retry: true,
        slash: true,
        switchAgent: true,
        address: false,
      },
      readSeq: 2,
      lastSeq: 2,
      createdAt: now - 300_000,
      updatedAt: now - 5000,
    };
    const infoB: ConversationInfo = {
      ...infoA,
      id: "conv-b",
      name: "后端接口排查",
      isMain: false,
      stewardId: "bo",
      directAgentId: "bo",
    };

    const membersA: MemberView[] = [
      {
        agentId: "ada",
        sessionId: "sess-ada",
        lastSeq: 2,
        status: busy && chosen === "ada" ? "working" : "idle",
        ...(busy && chosen === "ada" ? { activeReplyId: "m2" } : {}),
      },
      ...(boReplied()
        ? [
            {
              agentId: "bo",
              sessionId: "sess-bo-a",
              lastSeq: 3,
              status: "idle" as const,
            },
          ]
        : []),
    ];
    const membersB: MemberView[] = [
      {
        agentId: "bo",
        sessionId: "sess-bo",
        lastSeq: 1,
        status: "idle",
      },
    ];

    const adaMemberUsage = isTinyMetrics
      ? {
          agentId: "ada",
          requests: 1,
          input: 512,
          output: 240,
          cacheRead: 180,
          cacheWrite: 0,
          reasoning: 0,
          total: 932,
          cost: 0.0007,
          unpriced: 0,
          cacheReportedPrompt: 692,
          cacheReportedRead: 664,
          cacheSavings: 0.003,
        }
      : {
          agentId: "ada",
          requests: 12,
          input: 2_100_000,
          output: 180_000,
          cacheRead: 111_800_000,
          cacheWrite: 120_000,
          reasoning: 42_000,
          total: 114_200_000,
          cost: 1.285,
          unpriced: 0,
          cacheReportedPrompt: 114_000_000,
          cacheReportedRead: 111_720_000,
          cacheSavings: 14.2,
        };
    const boMemberUsage = {
      agentId: "bo",
      requests: 1,
      input: 10_000,
      output: 2000,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: null,
      total: 12_000,
      cost: 0.03,
      unpriced: 0,
      cacheReportedPrompt: 0,
      cacheReportedRead: 0,
      cacheSavings: 0,
    };
    const usageA: ConversationUsage = {
      conversationId: "conv-a",
      requests: adaMemberUsage.requests + (boReplied() ? 1 : 0),
      input: adaMemberUsage.input + (boReplied() ? boMemberUsage.input : 0),
      output: adaMemberUsage.output + (boReplied() ? boMemberUsage.output : 0),
      cacheRead: adaMemberUsage.cacheRead,
      cacheWrite: adaMemberUsage.cacheWrite,
      reasoning: adaMemberUsage.reasoning,
      total: adaMemberUsage.total + (boReplied() ? boMemberUsage.total : 0),
      cost: adaMemberUsage.cost + (boReplied() ? boMemberUsage.cost : 0),
      unpriced: 0,
      unpricedTokens: 0,
      cacheReportedPrompt: adaMemberUsage.cacheReportedPrompt,
      cacheReportedRead: adaMemberUsage.cacheReportedRead,
      cacheSavings: adaMemberUsage.cacheSavings,
      members: boReplied() ? [adaMemberUsage, boMemberUsage] : [adaMemberUsage],
    };

    const summaryA: ConversationSummary = {
      id: infoA.id,
      projectId: infoA.projectId,
      kind: infoA.kind,
      name: infoA.name,
      archived: false,
      stewardId: chosen,
      directAgentId: chosen,
      type: "project",
      isMain: true,
      participants: membersA,
      lastSeq: 2,
      readSeq: 2,
      unread: 0,
      preview: "",
      lastMessageAt: now - 10_000,
      createdAt: infoA.createdAt,
      updatedAt: infoA.updatedAt,
    };
    const summaryB: ConversationSummary = {
      ...summaryA,
      id: infoB.id,
      name: infoB.name,
      stewardId: "bo",
      directAgentId: "bo",
      participants: membersB,
    };
    const usedTokens = isHighContext ? 184_000 : 128_000;
    const windowTokens = 200_000;

    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "conversations.openProjectChat",
        "conversations.send",
        "conversations.stop",
        "conversations.read",
        "conversations.attach",
        "conversations.commands",
        "conversations.resetContext",
        "conversations.switchProjectAgent",
        "sessions.resync",
        ...(withDetails
          ? (["sessions.breakdown", "sessions.stopTask"] as const)
          : []),
        "sessions.setGoal",
        "sessions.clearGoal",
        "artifacts.list",
      ],
      targets: {
        ...state.targets,
        artifacts: {
          version: 1,
          revisions: {},
          sections: { list: [] },
        },
        agents: {
          version: 1,
          revisions: {},
          sections: { list: [ada, bo] },
        },
        projects: {
          version: 1,
          revisions: {},
          sections: {
            list: [
              {
                id: "proj-1",
                name: "Setsuna",
                kind: "project",
                path: "/workspace/setsuna",
                display: "/workspace/setsuna",
                leaderAgentId: "ada",
                directories: [
                  { id: "dir-1", path: "/workspace/setsuna", primary: true },
                ],
              },
            ],
          },
        },
        conversations: {
          version: 1,
          revisions: {},
          sections: { list: [summaryA, summaryB] },
        },
        "conversations.conv-a": {
          version: 1,
          revisions: {},
          sections: {
            info: infoA,
            members: membersA,
            timeline: { messages: messagesA(busy), hasMore: false, held: [] },
            usage: isEmptyMetrics ? null : usageA,
          },
        },
        "conversations.conv-b": {
          version: 1,
          revisions: {},
          sections: {
            info: infoB,
            members: membersB,
            timeline: { messages: messagesB, hasMore: false, held: [] },
            usage: null,
          },
        },
        "sessions.sess-ada": {
          version: 1,
          revisions: {},
          sections: {
            model: { id: ada.model ?? "gpt-5.2" },
            rate: isEmptyMetrics
              ? null
              : {
                  tokensPerSec: 33.3,
                  basis: busy ? "estimate" : "measured",
                },
            context: isEmptyMetrics
              ? undefined
              : {
                  session: "sess-ada",
                  source: "oar",
                  model: ada.model ?? "codex:gpt-5.2",
                  used: isTinyMetrics ? 56_000 : usedTokens,
                  window: windowTokens,
                  observedAt: now,
                  compactedAt: null,
                  reason: null,
                  ...(isTinyMetrics
                    ? { observation: "last-observed" as const }
                    : { runId: "run-1", observation: "live" as const }),
                },
            ...(withDetails
              ? {
                  tasks: [
                    {
                      id: "step-1",
                      content: "Audit composer layout",
                      status: "completed",
                    },
                    {
                      id: "step-2",
                      content: "Verify narrow viewport",
                      status: "in_progress",
                    },
                  ],
                  nativeChildren: [
                    {
                      id: "child-1",
                      name: "UI verifier",
                      status: "completed",
                      background: true,
                      model: "mini",
                      summary: "Checked 4 skins",
                    },
                  ],
                  nativeGoal: {
                    objective: "Ship Tone composer",
                    status: "active",
                    turns: 2,
                    maxTurns: 10,
                    tokens: 18_000,
                    maxTokens: 100_000,
                  },
                  ...(isHostOnlyBreakdown
                    ? {
                        liveFacts: {
                          effort: null,
                          serviceTier: null,
                          goals: false,
                          attribution: "none" as const,
                          contextBreakdown: false,
                        },
                      }
                    : isCachedBreakdown
                      ? { liveFacts: null }
                      : {}),
                }
              : {}),
          },
        },
        "sessions.sess-bo-a": {
          version: 1,
          revisions: {},
          sections: {
            model: { id: bo.model ?? "gpt-5.1-codex" },
            rate: { tokensPerSec: 48, basis: "measured" },
            context: {
              session: "sess-bo-a",
              source: "oar",
              model: bo.model ?? "codex:gpt-5.1-codex",
              used: 16_000,
              window: 200_000,
              observedAt: now,
              compactedAt: null,
              reason: null,
              runId: "run-3",
              observation: "live",
            },
          },
        },
        "sessions.sess-bo": {
          version: 1,
          revisions: {},
          sections: {
            model: { id: bo.model ?? "gpt-5.1-codex" },
            rate: null,
            context: {
              session: "sess-bo",
              source: "oar",
              model: bo.model ?? "codex:gpt-5.1-codex",
              used: 24_000,
              window: 200_000,
              observedAt: now,
              compactedAt: null,
              reason: null,
              runId: "run-2",
              observation: "live",
            },
          },
        },
      },
    }));
  }

  syncState();

  host.call = (async (
    target: string,
    action: string,
    args?: Record<string, unknown>,
  ) => {
    calls.update((prev) => [
      ...prev,
      `${target}.${action} ${JSON.stringify(args ?? {})}`,
    ]);
    if (target === "conversations" && action === "switchProjectAgent") {
      const next = String(args?.agentId ?? "ada") as "ada" | "bo";
      activeAgentA.set(next);
      syncState();
      return { agentId: next };
    }
    if (target === "conversations" && action === "stop") {
      running.set(false);
      syncState();
      return { stopped: true };
    }
    if (target === "conversations" && action === "send") {
      return {
        message: {
          id: String(args?.clientId ?? "m-new"),
          data: {},
          conversationId: String(args?.conversationId ?? activeConv()),
        },
      };
    }
    if (target === "conversations" && action === "commands") {
      return {
        status: "ready",
        commands: [
          { name: "clear", description: "Clear conversation context" },
          { name: "compact", description: "Compact conversation history" },
        ],
      };
    }
    if (target === "sessions" && action === "breakdown") {
      const sampleHostSources = {
        basis: "observed" as const,
        runtime: isCachedBreakdown ? "claude" : "codex",
        observedAt: now - 30_000,
        totalChars: 2400,
        sources: [
          {
            kind: "instructions" as const,
            status: "injected" as const,
            chars: 1200,
            mode: "appendSystemPrompt",
          },
          {
            kind: "mcp_servers" as const,
            status: "injected" as const,
            count: 2,
            items: [{ name: "yuki" }, { name: "yuki-browser" }],
          },
          {
            kind: "briefing" as const,
            status: "injected" as const,
            chars: 1200,
            mode: "briefing",
          },
        ],
      };
      if (isHostOnlyBreakdown) {
        return {
          breakdown: null,
          hostSources: sampleHostSources,
          runtimeBreakdown: {
            status: "unsupported",
            live: true,
            supported: false,
            cached: false,
            observedAt: null,
          },
        };
      }
      if (isCachedBreakdown) {
        return {
          breakdown: {
            tokens: 128_000,
            contextWindow: 200_000,
            categories: [
              { name: "System prompt", kind: "used", tokens: 120_000 },
              {
                name: "Memory files",
                kind: "used",
                tokens: 8000,
                items: [{ name: "AGENTS.md", tokens: 8000 }],
              },
            ],
          },
          hostSources: sampleHostSources,
          runtimeBreakdown: {
            status: "cached",
            live: false,
            supported: true,
            cached: true,
            observedAt: now - 120_000,
          },
        };
      }
      return {
        breakdown: url.includes("empty")
          ? null
          : {
              tokens: 128_000,
              contextWindow: 200_000,
              categories: [
                { name: "System prompt", kind: "used", tokens: 120_000 },
                {
                  name: "Memory files",
                  kind: "used",
                  tokens: 8000,
                  items: [{ name: "AGENTS.md", tokens: 8000 }],
                },
                { name: "MCP tools", kind: "deferred", tokens: 500 },
                { name: "Free space", kind: "free", tokens: 72_000 },
              ],
            },
      };
    }
    if (target === "sessions" && action === "stopTask") {
      return { stopped: true };
    }
    if (target === "sessions" && action === "setGoal") {
      return { set: true };
    }
    if (target === "sessions" && action === "resync") {
      return { session: String(args?.session ?? "") };
    }
    return {};
  }) as typeof host.call;

  const layout = (): Layout => {
    const w = windowSize().width;
    return w < 600 ? "phone" : w < 1000 ? "tablet" : "desktop";
  };
  const activePalette = () => palette(isDark ? "dark" : "light");
  const noop = () => {};

  return (
    <Host.Provider value={host}>
      <Palette.Provider value={activePalette}>
        <Screen.Provider value={layout}>
          <View
            style={{
              flex: 1,
              backgroundColor: activePalette().canvas,
            }}
          >
            <If when={showControls}>
              <View style={{ flexDirection: "row", gap: 4, padding: 4 }}>
                <Button
                  label="Switch chat"
                  onPress={() => {
                    activeConv.set(
                      activeConv() === "conv-a" ? "conv-b" : "conv-a",
                    );
                  }}
                />
                <Button
                  label="Toggle running"
                  onPress={() => {
                    running.set(!running());
                    syncState();
                  }}
                />
                <Button
                  label="Record Bo reply"
                  onPress={() => {
                    boReplied.set(true);
                    syncState();
                  }}
                />
              </View>
            </If>
            <View style={{ flex: 1, minHeight: 0 }}>
              <Each of={[activeConv()]} key={(id) => id}>
                {(id) => (
                  <Conversation
                    id={id()}
                    layout={layout()}
                    onTask={noop}
                    onRelatedTask={noop}
                    onAccessLost={noop}
                    onCloseTask={noop}
                  />
                )}
              </Each>
            </View>
            <If when={showControls}>
              <Text testID="calls-log">{calls().join("\n")}</Text>
            </If>
          </View>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
