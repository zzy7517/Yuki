import type {
  AgentRuntimeInfo,
  AgentView,
  ConversationInfo,
  ConversationSummary,
  ConversationUsage,
  MemberView,
  MessageView,
} from "@eta/client-contracts";
import { mount, signal, Text, UrlScheme, View, windowSize } from "nsh";
import { useDesktopPanel } from "../../src/app/desktop-panel";
import type { Layout } from "../../src/components";
import { Button, Palette, palette, Screen } from "../../src/components";
import type { PaletteId } from "../../src/components/palettes";
import { WindowTheme } from "../../src/components/window-style";
import { Conversation } from "../../src/pages/chat/conversation";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();

const codexRuntime: AgentRuntimeInfo = {
  id: "codex",
  label: "Codex",
  status: "available",
  models: [
    {
      id: "gpt-5.2",
      name: "GPT-5.2",
      default: true,
      efforts: ["low", "medium", "high", "xhigh"],
    },
    {
      id: "gpt-5.1-codex",
      name: "GPT-5.1 Codex",
      default: false,
      efforts: ["low", "medium", "high"],
    },
    { id: "gpt-5.1-mini", name: "GPT-5.1 Mini", default: false, efforts: [] },
    {
      id: "o3",
      name: "o3",
      default: false,
      efforts: ["low", "medium", "high"],
    },
    {
      id: "o4-mini",
      name: "o4-mini",
      default: false,
      efforts: ["low", "medium", "high"],
    },
    { id: "gpt-4.1", name: "GPT-4.1", default: false, efforts: [] },
    { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", default: false, efforts: [] },
  ],
};

function makeAgent(
  id: string,
  name: string,
  model: string | null,
  thinkingLevel: AgentView["thinkingLevel"],
  status: AgentView["status"] = "idle",
): AgentView {
  return {
    id,
    name,
    instructions: "",
    persona: "",
    runtime: "codex",
    model,
    thinkingLevel,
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
  const isReadonly = url.includes("readonly");
  const isHighContext = url.includes("high-context");
  const isDark = url.includes("dark");
  const skin: PaletteId = url.includes("win98")
    ? "win98"
    : url.includes("xp")
      ? "xp"
      : "default";
  const initialPanelOpen = url.includes("panel-open");
  const showControls = !url.includes("clean");

  const host = createHost();
  host.address.set({ origin: "http://example.invalid" });

  const activeConv = signal<"conv-a" | "conv-b">("conv-a");
  const running = signal(isRunning);
  const calls = signal<string[]>([]);
  const desktopPanel = useDesktopPanel();
  desktopPanel.set(initialPanelOpen);

  const agentAda = signal<AgentView>(
    makeAgent(
      "ada",
      "Ada",
      "codex:gpt-5.2",
      "high",
      isRunning ? "working" : "idle",
    ),
  );
  const agentBo = signal<AgentView>(
    makeAgent("bo", "Bo", "codex:gpt-5.1-codex", "medium", "idle"),
  );

  const infoA: ConversationInfo = {
    id: "conv-a",
    projectId: "proj-1",
    kind: "group",
    name: "Setsuna 输入区优化",
    goal: "",
    decided: "",
    archived: false,
    stewardId: "ada",
    directAgentId: "ada",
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
    updatedAt: now - 5_000,
  };
  const infoB: ConversationInfo = {
    ...infoA,
    id: "conv-b",
    name: "后端接口排查",
    isMain: false,
    stewardId: "bo",
    directAgentId: "bo",
  };

  const usageA: ConversationUsage = {
    conversationId: "conv-a",
    requests: 12,
    input: 2_100_000,
    output: 180_000,
    cacheRead: 111_800_000,
    cacheWrite: 120_000,
    reasoning: 42_000,
    total: 114_200_000,
    cost: 1.285,
    unpriced: 0,
    unpricedTokens: 0,
    cacheReportedPrompt: 114_000_000,
    cacheReportedRead: 111_720_000,
    cacheSavings: 14.2,
    members: [
      {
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
      },
    ],
  };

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
        ? "Optimize the Setsuna chat composer with Tone UI so key controls and session telemetry stay visible even when the right sidebar is closed."
        : "帮我看下当前聊天输入区的 Tone UI 适配方案，关掉右侧栏时也能看到关键指标和模型配置。",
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
          ? "Reviewing composer actions, model & thinking switcher, and narrow-width telemetry folding across skins..."
          : "正在梳理现有输入区操作、模型切换和会话指标，先核对各端布局与窄屏折叠规则…"
        : englishSample
          ? "Updated the composer with Tone UI primitives: attachments and frequent actions sit on the bottom-left, model & thinking switcher and Send/Stop on the bottom-right, and a compact telemetry strip below shows speed, tokens, cache hit rate, and context ring."
          : "已按 Tone UI 规范完成输入区结构梳理：框内左下角聚合附件与高频动作，右下角放置模型/思考强度切换与发送/停止按钮，框下以紧凑次要信息行展示速度、Token、缓存命中与上下文占比。",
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
      text: "检查一下会话 B 的模型和指标切换。",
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
    const ada = {
      ...agentAda(),
      status: (busy ? "working" : "idle") as AgentView["status"],
    };
    const bo = agentBo();
    const membersA: MemberView[] = [
      {
        agentId: "ada",
        sessionId: "sess-ada",
        lastSeq: 2,
        status: busy ? "working" : "idle",
        ...(busy ? { activeReplyId: "m2" } : {}),
      },
    ];
    const membersB: MemberView[] = [
      {
        agentId: "bo",
        sessionId: "sess-bo",
        lastSeq: 1,
        status: "idle",
      },
    ];
    const summaryA: ConversationSummary = {
      id: infoA.id,
      projectId: infoA.projectId,
      kind: infoA.kind,
      name: infoA.name,
      archived: false,
      stewardId: "ada",
      directAgentId: "ada",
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
      ops: isReadonly
        ? [
            "conversations.openProjectChat",
            "conversations.send",
            "conversations.stop",
            "conversations.read",
          ]
        : [
            "agents.update",
            "agents.runtimes",
            "conversations.openProjectChat",
            "conversations.send",
            "conversations.stop",
            "conversations.read",
            "conversations.attach",
            "conversations.commands",
            "conversations.resetContext",
            "conversations.switchProjectAgent",
            "sessions.resync",
          ],
      targets: {
        ...state.targets,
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
                  used: usedTokens,
                  window: windowTokens,
                  observedAt: now,
                  compactedAt: null,
                  reason: null,
                  runId: "run-1",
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
    if (target === "agents" && action === "runtimes") {
      return { runtimes: [codexRuntime] };
    }
    if (target === "agents" && action === "update") {
      const id = String(args?.agentId ?? "");
      const patch = (prev: AgentView): AgentView => ({
        ...prev,
        ...(args && "model" in args
          ? { model: (args.model as string | null) ?? null }
          : {}),
        ...(args && "thinkingLevel" in args
          ? {
              thinkingLevel:
                (args.thinkingLevel as AgentView["thinkingLevel"]) ?? null,
            }
          : {}),
      });
      if (id === "ada") agentAda.update(patch);
      if (id === "bo") agentBo.update(patch);
      syncState();
      return { agent: id === "bo" ? agentBo() : agentAda() };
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
    if (target === "sessions" && action === "resync") {
      return { session: String(args?.session ?? "") };
    }
    return {};
  }) as typeof host.call;

  const layout = (): Layout => {
    const w = windowSize().width;
    return w < 600 ? "phone" : w < 1000 ? "tablet" : "desktop";
  };
  const activePalette = () => palette(isDark ? "dark" : "light", skin);
  const noop = () => {};

  return (
    <Host.Provider value={host}>
      <WindowTheme
        paletteId={() => skin}
        fonts={() => ({ interface: "", mono: "" })}
      >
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
                    onPress={() =>
                      activeConv.set(
                        activeConv() === "conv-a" ? "conv-b" : "conv-a",
                      )
                    }
                  />
                  <Button
                    label="Toggle running"
                    onPress={() => {
                      running.set(!running());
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
      </WindowTheme>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
