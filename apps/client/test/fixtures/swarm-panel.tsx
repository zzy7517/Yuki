import type {
  AgentView,
  ConversationSummary,
  MessageView,
  ProjectView,
  PromptShortcutView,
  SwarmPostView,
  SwarmSnapshotView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { colorScheme, mount, signal, Storage, Text, View } from "nsh";
import { NotificationHost } from "../../src/components/notifications";
import { useComposerSlash } from "../../src/pages/chat/composer-slash";
import { Conversation } from "../../src/pages/chat/conversation";
import { ConversationTimeline } from "../../src/pages/chat/conversation-timeline";
import { SwarmPanel } from "../../src/pages/chat/swarm/swarm-panel";
import { SwarmStrip } from "../../src/pages/chat/swarm/swarm-strip";
import { createHost, Host } from "../../src/services/host";
import { createConversationSwarm } from "../../src/services/swarms";
import {
  Button,
  dark,
  Fonts,
  light,
  Palette,
  Screen,
  type Layout,
} from "../../src/ui";

const WIRE_PROTOCOL_VERSION = 1;
const now = 1_770_000_000_000;
const minutes = (count: number): number => now - count * 60_000;
const noop = (): void => {};
const fixtureColors = () => (colorScheme() === "dark" ? dark : light);

type SocketEvents = Parameters<
  NonNullable<NonNullable<Parameters<typeof createHost>[0]>["openSocket"]>
>[1];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const op = (target: string, action: string) => ({
  name: `${target}.${action}`,
  target,
  action,
});

function opsForScenario(legacy: boolean, readOnly: boolean) {
  if (legacy) {
    return [op("conversations", "update")];
  }
  if (readOnly) {
    return [
      op("conversations", "update"),
      op("swarms", "list"),
      op("swarms", "get"),
    ];
  }
  return [
    op("conversations", "update"),
    op("swarms", "list"),
    op("swarms", "get"),
    op("swarms", "post"),
    op("swarms", "kill"),
    op("swarms", "end"),
  ];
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

const conversations: ConversationSummary[] = [
  {
    id: "conv-coord",
    projectId: "p-site",
    kind: "group",
    name: "Login audit",
    archived: false,
    stewardId: "ada",
    participants: [
      { agentId: "ada", sessionId: null, lastSeq: 1, status: "idle" },
    ],
    lastSeq: 1,
    readSeq: 1,
    unread: 0,
    preview: "",
    lastMessageAt: minutes(1),
    createdAt: minutes(20),
    updatedAt: minutes(1),
  },
];

function makeInitialSnapshot(
  withAsks: boolean,
  titleOverride?: string,
  options?: {
    taskId?: string | null;
    zeroWorkers?: boolean;
    manyPosts?: boolean;
    longTailPost?: boolean;
    shortInitial?: boolean;
  },
): SwarmSnapshotView {
  const zeroWorkers = options?.zeroWorkers === true;
  const manyPosts = options?.manyPosts === true;
  const longTailPost = options?.longTailPost === true;
  const shortInitial = options?.shortInitial === true;
  let posts: SwarmPostView[] = [];
  if (!zeroWorkers && shortInitial) {
    posts = [
      {
        seq: 50,
        agent: "api",
        text: "Short initial post #50",
        time: minutes(10),
        to: ["coordinator"],
        refs: [],
      },
      {
        seq: 51,
        agent: "web",
        text: "Short initial post #51",
        time: minutes(8),
        to: ["coordinator"],
        refs: [],
      },
    ];
  } else if (!zeroWorkers && manyPosts) {
    posts = Array.from({ length: 26 }, (_, idx) => {
      const seq = 50 + idx;
      const longTailText = Array.from(
        { length: 14 },
        (_line, line) =>
          `Expanded tall post #75 detail line ${String(line + 1)} verifying bottom follow on expand`,
      ).join("\n");
      let text = `Board update #${String(seq)} verifying auto-scroll to latest post`;
      if (seq === 75) {
        text = longTailPost
          ? longTailText
          : "Board update #75 verifying auto-scroll to latest post, see #50";
      }
      return {
        seq,
        agent: idx % 2 === 0 ? "api" : "web",
        text,
        time: minutes(30 - idx),
        to: ["coordinator"],
        ...(idx === 20 || idx === 21 ? { channel: "design" } : {}),
        refs: seq === 75 && !longTailPost ? [50] : [],
      };
    });
  } else if (!zeroWorkers) {
    posts = [
      {
        seq: 50,
        agent: "coordinator",
        text: "@api audit token verification and report back",
        time: minutes(15),
        to: ["api"],
        kind: "brief",
        refs: [],
      },
      {
        seq: 51,
        agent: "coordinator",
        text: "@shard-1 check rate limiter edge cases too",
        time: minutes(15) + 30_000,
        to: ["shard-1"],
        kind: "brief",
        refs: [],
      },
      {
        seq: 52,
        agent: "api",
        text: withAsks
          ? "@you should we keep legacy cookie fallback for v1?"
          : "@coordinator checked token parser, looks clean",
        time: minutes(10),
        to: withAsks ? ["you"] : ["coordinator"],
        refs: [51],
      },
      {
        seq: 53,
        agent: "shard-1",
        text: "[done] @coordinator finished rate-limiter checks",
        time: minutes(6),
        to: ["coordinator"],
        kind: "done",
        refs: [],
      },
      {
        seq: 54,
        agent: "web",
        text: "@web-css align login error banner spacing",
        time: minutes(4),
        to: ["web-css"],
        channel: "design",
        refs: [],
      },
      {
        seq: 55,
        agent: "web-css",
        text: "@web checked #51 and earlier note #12 in design thread",
        time: minutes(2),
        to: ["web"],
        channel: "design",
        refs: [51, 12],
      },
    ];
  }
  const coordinatorMember: SwarmSnapshotView["members"][number] = {
    name: "coordinator",
    role: "coordinator",
    conversationId: "conv-coord",
    agentId: "ada",
    runtime: "claude",
    model: "claude:claude-sonnet-4",
    parent: null,
    group: null,
    state: "waiting",
    done: false,
    posts: zeroWorkers ? 0 : 1,
    lastPostAt: zeroWorkers ? null : minutes(15),
    activity: null,
    unread: 0,
    brief: null,
    channels: [],
    workdir: null,
    joinedAt: minutes(20),
  };
  const members: SwarmSnapshotView["members"] = zeroWorkers
    ? [coordinatorMember]
    : [
        coordinatorMember,
        {
          name: "api",
          role: "worker",
          conversationId: "conv-api",
          agentId: "bo",
          runtime: "codex",
          model: "codex:gpt-5",
          parent: "coordinator",
          group: null,
          state: "working",
          done: false,
          posts: 3,
          lastPostAt: minutes(10),
          activity: "Auditing token verifier",
          unread: 2,
          brief: "Audit auth routes",
          channels: [],
          workdir: "/workspace/site/.worktrees/api",
          branch: "swarm/api-auth",
          joinedAt: minutes(19),
        },
        {
          name: "shard-1",
          role: "worker",
          conversationId: "conv-shard-1",
          agentId: "ada",
          runtime: "claude",
          model: "claude:claude-sonnet-4",
          parent: "coordinator",
          group: "shard",
          state: "waiting",
          done: true,
          posts: 1,
          lastPostAt: minutes(6),
          activity: null,
          unread: 0,
          brief: "Audit rate limiter",
          channels: [],
          workdir: null,
          joinedAt: minutes(18),
        },
        {
          name: "web",
          role: "worker",
          conversationId: "conv-web",
          agentId: "ada",
          runtime: "claude",
          model: "claude:claude-sonnet-4",
          parent: "coordinator",
          group: null,
          state: withAsks ? "blocked" : "waiting",
          done: false,
          posts: 1,
          lastPostAt: minutes(4),
          activity: null,
          unread: 0,
          brief: "Review login UI",
          channels: ["design"],
          workdir: null,
          joinedAt: minutes(17),
        },
        {
          name: "web-css",
          role: "worker",
          conversationId: "conv-web-css",
          agentId: "ada",
          runtime: "claude",
          model: "claude:claude-sonnet-4",
          parent: "web",
          group: null,
          state: "waiting",
          done: false,
          posts: 1,
          lastPostAt: minutes(2),
          activity: null,
          unread: 0,
          brief: "Polish banner spacing",
          channels: ["design"],
          workdir: null,
          joinedAt: minutes(16),
        },
        {
          name: "old-helper",
          role: "worker",
          conversationId: "conv-old",
          agentId: "bo",
          runtime: "codex",
          model: "codex:gpt-5",
          parent: "coordinator",
          group: null,
          state: "killed",
          done: false,
          posts: 0,
          lastPostAt: null,
          activity: null,
          unread: 0,
          brief: "Retired helper",
          channels: [],
          workdir: null,
          joinedAt: minutes(15),
        },
      ];
  let total = 650;
  if (zeroWorkers) {
    total = 0;
  } else if (manyPosts || shortInitial) {
    total = posts.length;
  }
  return {
    etag: "etag-1",
    me: "coordinator",
    swarm: {
      id: "sw-site",
      title:
        titleOverride !== undefined && titleOverride !== ""
          ? titleOverride
          : "Auth hardening",
      ...(options?.taskId !== undefined ? { taskId: options.taskId } : {}),
      coordinatorConversationId: "conv-coord",
      createdAt: minutes(20),
      updatedAt: minutes(2),
      done: null,
      counts: zeroWorkers
        ? {
            members: 1,
            working: 0,
            waiting: 1,
            blocked: 0,
            starting: 0,
            stopped: 0,
            done: 0,
            workers: 0,
          }
        : {
            members: 5,
            working: 1,
            waiting: withAsks ? 1 : 2,
            blocked: withAsks ? 1 : 0,
            starting: 1,
            stopped: 0,
            done: 1,
            workers: 4,
          },
      stalls: zeroWorkers ? 0 : 1,
      asks: !zeroWorkers && withAsks ? [52] : [],
    },
    members,
    posts,
    total,
    edges: zeroWorkers
      ? []
      : [
          { from: "coordinator", to: "api", count: 2, last: 51 },
          {
            from: "api",
            to: withAsks ? "you" : "coordinator",
            count: 1,
            last: 52,
          },
          { from: "shard-1", to: "coordinator", count: 1, last: 53 },
          { from: "web", to: "web-css", count: 1, last: 54 },
          { from: "web-css", to: "web", count: 1, last: 55 },
        ],
    channels: zeroWorkers ? [] : [{ name: "design" }],
    plan: zeroWorkers
      ? null
      : {
          goal: {
            title: "Harden authentication flow",
            line: "Verify JWT validation, rate limits, and error banners.",
          },
          tasks: {
            api: "Audit token verifier routes",
            shard: "Run shard group rate-limit suite",
            web: "Check login form error banner",
          },
          threads: [
            {
              id: "backend",
              title: "Backend",
              goal: "API & rate limiting",
              tasks: ["api", "shard"],
            },
          ],
        },
  };
}

function summaryFromSnapshot(snapshot: SwarmSnapshotView): SwarmSummaryView {
  return {
    id: snapshot.swarm.id,
    title: snapshot.swarm.title,
    ...(snapshot.swarm.taskId !== undefined
      ? { taskId: snapshot.swarm.taskId }
      : {}),
    coordinatorConversationId: snapshot.swarm.coordinatorConversationId,
    conversationIds: snapshot.members
      .filter((member) => member.state !== "killed")
      .map((member) => member.conversationId),
    members: snapshot.members.map((member) => ({
      name: member.name,
      role: member.role,
      conversationId: member.conversationId,
      agentId: member.agentId,
      runtime: member.runtime,
      model: member.model,
      parent: member.parent,
      group: member.group,
      state: member.state,
      done: member.done,
      killed: member.state === "killed",
    })),
    done: snapshot.swarm.done,
    counts: snapshot.swarm.counts,
    asks: snapshot.swarm.asks,
    stalls: snapshot.swarm.stalls,
    createdAt: snapshot.swarm.createdAt,
    updatedAt: snapshot.swarm.updatedAt,
  };
}

function makeDeliveryMessages(): MessageView[] {
  let seq = 0;
  const sys = (text: string, data: Record<string, unknown>): MessageView => {
    seq += 1;
    return {
      id: `swarm-sys-${String(seq)}`,
      conversationId: "conv-api",
      seq,
      kind: "system",
      author: "system",
      status: "done",
      revision: 1,
      agentId: null,
      text,
      thinking: "",
      rootMessageId: null,
      replyToId: null,
      mentions: [],
      createdAt: minutes(10 - seq),
      updatedAt: minutes(10 - seq),
      data,
    };
  };
  return [
    sys("You own the **token verifier** audit.", {
      event: "swarm_delivery",
      swarmId: "sw-site",
      swarmTitle: "Auth hardening",
      deliveryKind: "intro",
      postSeqs: [1],
      from: "coordinator",
    }),
    sys("Please confirm the cookie fallback behavior.", {
      event: "swarm_delivery",
      swarmId: "sw-site",
      swarmTitle: "Auth hardening",
      deliveryKind: "wake",
      postSeqs: [7],
      from: "web",
    }),
    sys("Two new board updates arrived for your review.", {
      event: "swarm_delivery",
      swarmId: "sw-site",
      swarmTitle: "Auth hardening",
      deliveryKind: "wake",
      postSeqs: [10, 11],
      from: null,
    }),
    sys("Swarm session revived after reconnect.", {
      event: "swarm_delivery",
      swarmId: "sw-site",
      swarmTitle: "Auth hardening",
      deliveryKind: "revive",
      postSeqs: [],
      from: null,
    }),
    sys("No post since last wake; please report status.", {
      event: "swarm_delivery",
      swarmId: "sw-site",
      swarmTitle: "Auth hardening",
      deliveryKind: "nudge",
      postSeqs: [14],
      from: "monitor",
    }),
  ];
}

function SwarmShell(props: {
  host: ReturnType<typeof createHost>;
  phone: boolean;
  active: () => boolean;
  onOpenConversation: (id: string) => void;
}) {
  const swarm = createConversationSwarm({
    host: props.host,
    conversationId: () => "conv-coord",
    active: props.active,
  });
  return (
    <View style={{ flex: 1, justifyContent: "flex-end" }}>
      <SwarmStrip swarm={swarm} phone={props.phone} />
      <SwarmPanel
        swarm={swarm}
        phone={props.phone}
        onOpenConversation={props.onOpenConversation}
      />
    </View>
  );
}

function SlashGuardProbe(props: { swarmSupported: boolean }) {
  const host = createHost();
  const swarmShortcut: PromptShortcutView = {
    id: "ps-swarm",
    slug: "swarm",
    name: "Swarm prompt",
    description: "Custom user prompt named swarm",
    prompt: "Expand swarm prompt",
    projectId: null,
    machineId: null,
    runtime: null,
    createdAt: now,
    updatedAt: now,
  };
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: props.swarmSupported
      ? ["prompts.list", "swarms.get"]
      : ["prompts.list"],
    targets: {
      ...state.targets,
      prompts: {
        sections: { list: [swarmShortcut] },
        revisions: {},
        version: 1,
      },
    },
  }));
  const input = signal("/swarm");
  return (
    <Host.Provider value={host}>
      <SlashGuardInner
        label={props.swarmSupported ? "capable" : "legacy"}
        text={input}
      />
    </Host.Provider>
  );
}

function SlashGuardInner(props: { label: string; text: () => string }) {
  const slash = useComposerSlash({
    conversationId: "conv-coord",
    projectId: () => "p-site",
    scope: () => ({ projectId: "p-site", machineId: "m1", runtime: "claude" }),
    commandsEnabled: () => true,
    membersCount: () => 1,
    isTaskChat: () => false,
    namedOnly: () => false,
    answering: () => undefined,
    text: props.text,
    onClear: noop,
  });
  return (
    <Text
      testID={`slash-intercept-${props.label}`}
    >{`${props.label}:${String(slash.canInterceptEnter())}`}</Text>
  );
}

function SwarmPanelFixture(props: {
  resolvedLayout: Layout;
  scenario: string;
  title?: string;
}) {
  const { resolvedLayout, scenario, title } = props;
  const legacy = scenario === "legacy";
  const readOnly = scenario === "readonly";
  const noAsks = scenario === "no-asks";
  const taskEager = scenario === "task-eager";
  const boardScroll = scenario === "board-scroll";
  const boardScrollExpand = scenario === "board-scroll-expand";
  const boardScrollUp = scenario === "board-scroll-up";
  const boardScrollShort = scenario === "board-scroll-short";
  const ordinaryChat = scenario === "ordinary-chat";
  const noticesMode = scenario === "notices";
  const slashGuardMode = scenario === "slash-guard";

  const fonts = signal({ interface: "", mono: "" });

  if (slashGuardMode) {
    return (
      <Palette.Provider value={fixtureColors}>
        <Fonts.Provider value={fonts}>
          <Screen.Provider value={() => resolvedLayout}>
            <View style={{ padding: 16, gap: 8 }}>
              <SlashGuardProbe swarmSupported />
              <SlashGuardProbe swarmSupported={false} />
            </View>
          </Screen.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    );
  }

  if (noticesMode) {
    const noticeHost = createHost();
    noticeHost.state.update((state) => ({
      ...state,
      status: "open",
      targets: {
        ...state.targets,
        agents: { sections: { list: agents }, revisions: {}, version: 1 },
      },
    }));
    return (
      <Palette.Provider value={fixtureColors}>
        <Fonts.Provider value={fonts}>
          <Screen.Provider value={() => resolvedLayout}>
            <Host.Provider value={noticeHost}>
              <View style={{ flex: 1 }}>
                <ConversationTimeline
                  title="API"
                  accessible
                  messages={{ rows: makeDeliveryMessages() }}
                  members={[]}
                  target="conversations.conv-api"
                  loaded
                  noCachedMessages={false}
                  phone={resolvedLayout === "phone"}
                  onAccessLost={noop}
                  onTask={noop}
                  onWidgetDraft={noop}
                  onQuote={noop}
                />
              </View>
            </Host.Provider>
          </Screen.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    );
  }

  const calls = signal<string[]>([]);
  const openedChat = signal("");
  const mounted = signal(true);
  const active = signal(true);
  let snapshotState = makeInitialSnapshot(!noAsks && !taskEager, title, {
    ...(taskEager ? { taskId: "t-swarm", zeroWorkers: true } : {}),
    ...(boardScroll || boardScrollExpand || boardScrollUp
      ? { manyPosts: true }
      : {}),
    ...(boardScrollExpand ? { longTailPost: true } : {}),
    ...(boardScrollShort ? { shortInitial: true } : {}),
  });
  let socketEvents: SocketEvents | undefined = undefined;
  let unchangedMode = false;
  let failPost = false;
  let version = 1;

  const ops = opsForScenario(legacy, readOnly);

  const host = createHost({
    openSocket: (_address, events) => {
      socketEvents = events;
      events.open();
      events.message(
        JSON.stringify({
          type: "hello",
          protocolVersion: WIRE_PROTOCOL_VERSION,
          mounted: [],
          ops,
          state: {
            agents: { sections: { list: agents }, revisions: {} },
            projects: { sections: { list: projects }, revisions: {} },
            conversations: {
              sections: { list: conversations },
              revisions: {},
            },
            ...(ordinaryChat
              ? {
                  "conversations.conv-coord": {
                    sections: {
                      info: {
                        id: "conv-coord",
                        projectId: "p-site",
                        kind: "group",
                        name: "Login audit",
                        archived: false,
                        stewardId: "ada",
                        readSeq: 1,
                        createdAt: minutes(20),
                        updatedAt: minutes(1),
                      },
                      members: [
                        {
                          agentId: "ada",
                          sessionId: null,
                          lastSeq: 1,
                          status: "idle",
                        },
                      ],
                      timeline: { messages: [], held: [], hasMore: false },
                    },
                    revisions: {},
                  },
                }
              : {}),
            inbox: { sections: { list: [] }, revisions: {} },
            tasks: { sections: { list: [] }, revisions: {} },
            ...(legacy
              ? {}
              : {
                  swarms: {
                    sections: {
                      list: [summaryFromSnapshot(snapshotState)],
                    },
                    revisions: {},
                  },
                }),
          },
        }),
      );
      const liveTimers: ReturnType<typeof setTimeout>[] = [];
      const emitLivePost = (text: string): void => {
        version += 1;
        const nextSeq = (snapshotState.posts.at(-1)?.seq ?? 55) + 1;
        snapshotState = {
          ...snapshotState,
          etag: `etag-${String(version)}`,
          posts: [
            ...snapshotState.posts,
            {
              seq: nextSeq,
              agent: "api",
              text,
              time: now,
              to: ["coordinator"],
              refs: [],
            },
          ],
          total: snapshotState.total + 1,
          swarm: {
            ...snapshotState.swarm,
            title: "Auth hardening v2",
            updatedAt: now,
          },
        };
        events.message(
          JSON.stringify({
            type: "event",
            target: "swarms",
            name: "swarm_changed",
            data: {
              swarmId: "sw-site",
              conversationIds: ["conv-coord", "conv-api"],
            },
          }),
        );
      };
      if (scenario === "board-scroll") {
        // Push two live arrivals on deterministic fake-clock timestamps while Board stays open:
        // #76 is intentionally multi-line (>48px) to prove tall growth does not unpin auto-follow;
        // #77 arrives after the test jumps to #50 to prove `#ref` jump pauses auto-follow.
        liveTimers.push(
          setTimeout(() => {
            emitLivePost(
              "@coordinator tall live post #76 line 1\nline 2 verification\nline 3 verification\nline 4 verification",
            );
          }, 600),
          setTimeout(() => {
            emitLivePost("@coordinator later live post #77 after ref jump");
          }, 1600),
        );
      }
      if (scenario === "board-scroll-up") {
        liveTimers.push(
          setTimeout(() => {
            emitLivePost("@coordinator live post #76 while scrolled up");
          }, 600),
          setTimeout(() => {
            emitLivePost("@coordinator live post #77 after re-pinning");
          }, 1600),
        );
      }
      if (scenario === "board-scroll-short") {
        liveTimers.push(
          setTimeout(() => {
            version += 1;
            const burst: SwarmPostView[] = Array.from(
              { length: 24 },
              (_, idx) => {
                const seq = 52 + idx;
                return {
                  seq,
                  agent: idx % 2 === 0 ? "api" : "web",
                  text: `Burst post #${String(seq)} growing short board past viewport`,
                  time: now + idx * 1000,
                  to: ["coordinator"],
                  refs: [],
                };
              },
            );
            snapshotState = {
              ...snapshotState,
              etag: `etag-${String(version)}`,
              posts: [...snapshotState.posts, ...burst],
              total: snapshotState.total + burst.length,
              swarm: { ...snapshotState.swarm, updatedAt: now },
            };
            events.message(
              JSON.stringify({
                type: "event",
                target: "swarms",
                name: "swarm_changed",
                data: {
                  swarmId: "sw-site",
                  conversationIds: ["conv-coord", "conv-api"],
                },
              }),
            );
          }, 500),
          setTimeout(() => {
            emitLivePost("@coordinator post #76 after user scrolled up");
          }, 1400),
        );
      }

      return {
        close: () => {
          for (const timer of liveTimers) {
            clearTimeout(timer);
          }
        },
        send: (raw) => {
          const parsed: unknown = JSON.parse(raw);
          if (!isRecord(parsed) || typeof parsed.op !== "string") {
            return;
          }
          if (
            parsed.op !== "call" ||
            typeof parsed.target !== "string" ||
            typeof parsed.action !== "string" ||
            typeof parsed.requestId !== "string"
          ) {
            return;
          }
          const target = parsed.target;
          const action = parsed.action;
          const requestId = parsed.requestId;
          const args = isRecord(parsed.args) ? parsed.args : {};

          if (target === "swarms" && action === "get") {
            const cid =
              typeof args.conversationId === "string"
                ? args.conversationId
                : "";
            const etag = typeof args.etag === "string" ? args.etag : "";
            calls.update((prev) => [...prev, `swarms.get:${cid}:${etag}`]);
            if (unchangedMode && etag === snapshotState.etag) {
              events.message(
                JSON.stringify({
                  type: "reply",
                  ok: true,
                  requestId,
                  result: { unchanged: true, etag },
                }),
              );
              return;
            }
            events.message(
              JSON.stringify({
                type: "reply",
                ok: true,
                requestId,
                result: snapshotState,
              }),
            );
            return;
          }

          if (target === "swarms" && action === "post") {
            const text = typeof args.text === "string" ? args.text : "";
            const channel =
              typeof args.channel === "string" ? args.channel : "";
            const hasAs = "as" in args;
            calls.update((prev) => [
              ...prev,
              `swarms.post:${text}:${channel}:hasAs=${String(hasAs)}`,
            ]);
            if (failPost) {
              failPost = false;
              events.message(
                JSON.stringify({
                  type: "reply",
                  ok: false,
                  requestId,
                  error: "Board temporarily locked",
                }),
              );
              return;
            }
            version += 1;
            const nextSeq = (snapshotState.posts.at(-1)?.seq ?? 55) + 1;
            const created: SwarmPostView = {
              seq: nextSeq,
              agent: "you",
              text,
              time: now,
              to: text.includes("@api") ? ["api"] : [],
              ...(channel !== "" ? { channel } : {}),
              refs: [],
            };
            snapshotState = {
              ...snapshotState,
              etag: `etag-${String(version)}`,
              posts: [...snapshotState.posts, created],
              total: snapshotState.total + 1,
              swarm: {
                ...snapshotState.swarm,
                asks: [],
                updatedAt: now,
              },
            };
            events.message(
              JSON.stringify({
                type: "reply",
                ok: true,
                requestId,
                result: { post: created, etag: snapshotState.etag },
              }),
            );
            return;
          }

          if (target === "swarms" && action === "kill") {
            const name = typeof args.name === "string" ? args.name : "";
            calls.update((prev) => [...prev, `swarms.kill:${name}`]);
            version += 1;
            snapshotState = {
              ...snapshotState,
              etag: `etag-${String(version)}`,
              members: snapshotState.members.map((member) =>
                member.name === name ? { ...member, state: "killed" } : member,
              ),
            };
            events.message(
              JSON.stringify({
                type: "reply",
                ok: true,
                requestId,
                result: { killed: [name], etag: snapshotState.etag },
              }),
            );
            return;
          }

          if (target === "swarms" && action === "end") {
            calls.update((prev) => [...prev, "swarms.end"]);
            version += 1;
            const done = {
              seq: 99,
              at: now,
              summary: "All auth checks accepted.",
            };
            snapshotState = {
              ...snapshotState,
              etag: `etag-${String(version)}`,
              swarm: {
                ...snapshotState.swarm,
                done,
                asks: [],
                updatedAt: now,
              },
            };
            events.message(
              JSON.stringify({
                type: "reply",
                ok: true,
                requestId,
                result: { done, etag: snapshotState.etag },
              }),
            );
          }
        },
      };
    },
  });

  host.start({ origin: "http://swarm-panel-test.invalid" });

  return (
    <Palette.Provider value={fixtureColors}>
      <Fonts.Provider value={fonts}>
        <Screen.Provider value={() => resolvedLayout}>
          <Host.Provider value={host}>
            <View style={{ flex: 1 }}>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 8,
                  padding: 8,
                }}
              >
                <Text testID="opened-chat">{`opened:${openedChat()}`}</Text>
                <Text testID="rpc-calls">{`calls:${calls().join("|")}`}</Text>
                <Button
                  label="Emit changed"
                  onPress={() => {
                    version += 1;
                    const nextSeq = (snapshotState.posts.at(-1)?.seq ?? 55) + 1;
                    snapshotState = {
                      ...snapshotState,
                      etag: `etag-${String(version)}`,
                      posts: [
                        ...snapshotState.posts,
                        {
                          seq: nextSeq,
                          agent: "api",
                          text: "@coordinator live event update landed",
                          time: now,
                          to: ["coordinator"],
                          refs: [],
                        },
                      ],
                      total: snapshotState.total + 1,
                      swarm: {
                        ...snapshotState.swarm,
                        title: "Auth hardening v2",
                        updatedAt: now,
                      },
                    };
                    socketEvents?.message(
                      JSON.stringify({
                        type: "event",
                        target: "swarms",
                        name: "swarm_changed",
                        data: {
                          swarmId: "sw-site",
                          conversationIds: ["conv-coord", "conv-api"],
                        },
                      }),
                    );
                  }}
                />
                <Button
                  label="Mode unchanged"
                  onPress={() => {
                    unchangedMode = true;
                  }}
                />
                <Button
                  label="Fail post"
                  onPress={() => {
                    failPost = true;
                  }}
                />
                <Button
                  label="Toggle active"
                  onPress={() => {
                    active.set(!active());
                  }}
                />
                <Button
                  label="Unmount strip"
                  onPress={() => {
                    mounted.set(false);
                  }}
                />
              </View>

              <If when={mounted()}>
                <If
                  when={ordinaryChat}
                  else={
                    <SwarmShell
                      host={host}
                      phone={resolvedLayout === "phone"}
                      active={active}
                      onOpenConversation={(id) => {
                        openedChat.set(id);
                      }}
                    />
                  }
                >
                  <View style={{ flex: 1 }}>
                    <Conversation
                      id="conv-coord"
                      layout={resolvedLayout}
                      onTask={noop}
                      onRelatedTask={noop}
                      onAccessLost={noop}
                      onCloseTask={noop}
                    />
                  </View>
                </If>
              </If>
            </View>
            <NotificationHost />
          </Host.Provider>
        </Screen.Provider>
      </Fonts.Provider>
    </Palette.Provider>
  );
}

const [storedLayout, storedScenario, storedTitle] = await Promise.all([
  Storage.getItem("layout"),
  Storage.getItem("scenario"),
  Storage.getItem("title"),
]);
const resolvedLayout: Layout =
  storedLayout === "phone" || storedLayout === "tablet"
    ? storedLayout
    : "desktop";
const scenario = storedScenario ?? "full";
mount(() => (
  <SwarmPanelFixture
    resolvedLayout={resolvedLayout}
    scenario={scenario}
    {...(storedTitle !== null && storedTitle !== ""
      ? { title: storedTitle }
      : {})}
  />
));
