import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  InboxItemView,
  InteractionView,
  MessageView,
  ProjectView,
  SwarmSummaryView,
  TimelineSection,
} from "@yuki/client-contracts";
import type { WireState } from "@yuki/client-transport";
import { effect, mount, View } from "nsh";
import { expect, test } from "nsh/test";
import { hasLiveTarget } from "../src/services/artifacts";
import { Attention } from "../src/services/attention";
import { useFeatures } from "../src/services/features";
import { createHost, Host } from "../src/services/host";
import { NotificationPreferences } from "../src/services/notification-preferences";
import { projectHistory } from "../src/services/project-chats";

const noop = (): void => {};

function makeMessage(id: string, text: string, revision: number): MessageView {
  return {
    id,
    conversationId: "conv-stream",
    seq: 1,
    kind: "message",
    author: "agent",
    agentId: "agent-0",
    text,
    thinking: "",
    status: "working",
    revision,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: {},
    createdAt: 1000,
    updatedAt: 1000 + revision,
  };
}

function seedScaleState(host: ReturnType<typeof createHost>): void {
  const agents: AgentView[] = Array.from({ length: 50 }, (_, i) => ({
    id: `agent-${i}`,
    name: `Agent ${i}`,
    runtime: "claude",
    model: "claude-sonnet",
    thinkingLevel: null,
    instructions: "",
    persona: "",
    machineId: null,
    profileId: null,
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: `/home/agent-${i}`,
    homeProjectId: `proj-${i % 40}`,
    status: "idle",
    createdAt: 1000,
    updatedAt: 1000,
  }));

  const projects: ProjectView[] = Array.from({ length: 40 }, (_, i) => ({
    id: `proj-${i}`,
    machineId: "m-1",
    name: `Project ${i}`,
    kind: "project",
    path: `/work/proj-${i}`,
    display: `/work/proj-${i}`,
    ownerAgentId: null,
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
  }));

  const conversations: ConversationSummary[] = Array.from(
    { length: 200 },
    (_, i) => ({
      id: `conv-${i}`,
      projectId: `proj-${i % 40}`,
      name: `Chat ${i}`,
      kind: "group",
      type: "project",
      stewardId: `agent-${i % 50}`,
      directAgentId: `agent-${i % 50}`,
      archived: false,
      unread: i % 5 === 0 ? 1 : 0,
      preview: "hello",
      participants: [],
      lastSeq: 10,
      readSeq: 10,
      lastMessageAt: 1000 + i,
      createdAt: 1000,
      updatedAt: 1000 + i,
    }),
  );

  const tasks: BoardTaskView[] = Array.from({ length: 500 }, (_, i) => ({
    id: `task-${i}`,
    number: i + 1,
    title: `Task ${i}`,
    status: i % 4 === 0 ? "in_progress" : "todo",
    createdBy: { kind: "user", agentId: null },
    assigneeAgentId: `agent-${i % 50}`,
    conversationId: null,
    projectId: `proj-${i % 40}`,
    runStatus: null,
    comments: 0,
    createdAt: 1000,
    updatedAt: 1000 + i,
  }));

  const inboxPending: InteractionView[] = Array.from(
    { length: 20 },
    (_, i) => ({
      id: `q-${i}`,
      sessionId: `sess-${i}`,
      questionId: `qid-${i}`,
      status: i < 5 ? "pending" : "answered",
      prompt: `Question ${i}`,
      options: [],
      multi: false,
      agentId: `agent-${i % 50}`,
      conversationId: `conv-${i}`,
      taskId: `task-${i}`,
      replyId: null,
      answer: null,
      revision: 1,
      createdAt: 1000 + i,
      updatedAt: 1000 + i,
    }),
  );

  const inboxItems: InboxItemView[] = Array.from({ length: 100 }, (_, i) => ({
    id: `in-${i}`,
    taskId: `task-${i}`,
    kind: "review",
    unread: i < 10,
    archived: false,
    snoozeUntil: null,
    held: 0,
    woke: null,
    title: `Task ${i}`,
    number: i + 1,
    detail: "Ready",
    status: "in_review",
    actorAgentId: `agent-${i % 50}`,
    conversationId: `conv-${i}`,
    messageId: null,
    at: 1000 + i,
    surfacedAt: 1000 + i,
  }));

  const swarms: SwarmSummaryView[] = Array.from({ length: 20 }, (_, i) => ({
    id: `sw-${i}`,
    taskId: `task-${i}`,
    title: `Swarm ${i}`,
    coordinatorConversationId: `conv-${i}`,
    conversationIds: [`conv-${i}`],
    members: [],
    asks: [],
    stalls: 0,
    done: null,
    counts: {
      members: 1,
      starting: 0,
      working: 1,
      waiting: 0,
      blocked: 0,
      stopped: 0,
      done: 0,
      workers: 0,
    },
    createdAt: 1000 + i,
    updatedAt: 1000 + i,
  }));

  const streamTimeline: TimelineSection = {
    messages: [makeMessage("m-stream", "chunk-0", 1)],
    hasMore: false,
    held: [],
  };

  host.state.update((s) => ({
    ...s,
    status: "open",
    ops: [
      "agents.list",
      "conversations.send",
      "conversations.openProjectChat",
      "tasks.update",
      "inbox.answer",
      "inbox.review",
      "swarms.get",
      "artifacts.list",
      "skills.list",
      "mcp.list",
      "workspaces.scan",
      "schedules.list",
      "prompts.list",
      "runtimeProfiles.create",
    ],
    targets: {
      agents: {
        version: 1,
        revisions: { list: "1" },
        sections: { list: agents },
      },
      projects: {
        version: 1,
        revisions: { list: "1" },
        sections: { list: projects },
      },
      conversations: {
        version: 1,
        revisions: { list: "1" },
        sections: { list: conversations },
      },
      tasks: {
        version: 1,
        revisions: { list: "1" },
        sections: { list: tasks },
      },
      inbox: {
        version: 1,
        revisions: { list: "1", items: "1" },
        sections: { list: inboxPending, items: inboxItems },
      },
      swarms: {
        version: 1,
        revisions: { list: "1" },
        sections: { list: swarms },
      },
      artifacts: {
        version: 1,
        revisions: { list: "1" },
        sections: { list: [] },
      },
      "conversations.conv-stream": {
        version: 1,
        revisions: { timeline: "1" },
        sections: { timeline: streamTimeline },
      },
    },
  }));
}

test("streaming deltas trigger zero wakeups in useFeatures, hasLiveTarget, projectHistory, Attention, and O(1) lookups scale cleanly", () => {
  const ref: { host?: ReturnType<typeof createHost> } = {};
  let featuresRuns = 0;
  let liveArtifactsRuns = 0;
  let projectHistoryRuns = 0;
  let streamTimelineRuns = 0;
  let attentionTitleCalls = 0;

  const prefs = {
    system: (): boolean => false,
    sound: (): boolean => false,
    badge: (): boolean => true,
    island: (): boolean => false,
    setSystem: noop,
    setSound: noop,
    setBadge: noop,
    setIsland: noop,
    muted: (): boolean => false,
    setMuted: noop,
  };

  const dispose = mount(() => {
    const created = createHost();
    ref.host = created;
    created.everConnected.set(true);
    seedScaleState(created);

    function Observer() {
      const features = useFeatures();
      effect(() => {
        features.tasks();
        features.pending();
        features.workspaces();
        features.schedules();
        features.prompts();
        features.skills();
        features.mcp();
        features.runtimeProfiles();
        features.swarms();
        featuresRuns++;
      });
      effect(() => {
        hasLiveTarget(created, "artifacts");
        liveArtifactsRuns++;
      });
      effect(() => {
        projectHistory(created, {
          type: "project",
          directAgentId: "agent-0",
          isMain: false,
          projectId: "proj-0",
        });
        projectHistoryRuns++;
      });
      effect(() => {
        created.section<TimelineSection>(
          "conversations.conv-stream",
          "timeline",
        );
        streamTimelineRuns++;
      });
      return (
        <Attention
          onTitle={() => {
            attentionTitleCalls++;
          }}
          onOpenConversation={noop}
          onOpenTask={noop}
        />
      );
    }

    return (
      <Host.Provider value={created}>
        <NotificationPreferences.Provider value={prefs}>
          <Observer />
          <View />
        </NotificationPreferences.Provider>
      </Host.Provider>
    );
  });

  try {
    const host = ref.host;
    if (host === undefined) {
      throw new Error("host did not initialize");
    }
    featuresRuns = 0;
    liveArtifactsRuns = 0;
    projectHistoryRuns = 0;
    streamTimelineRuns = 0;
    attentionTitleCalls = 0;

    const DELTAS = 500;
    const t0 = performance.now();
    for (let i = 1; i <= DELTAS; i++) {
      const prev = host.state();
      const next: WireState = {
        ...prev,
        targets: {
          ...prev.targets,
          "conversations.conv-stream": {
            version: i + 1,
            revisions: { timeline: String(i + 1) },
            sections: {
              timeline: {
                messages: [makeMessage("m-stream", `chunk-${i}`, i + 1)],
                hasMore: false,
                held: [],
              },
            },
          },
        },
      };
      host.state.set(next);
    }
    const streamMs = performance.now() - t0;

    const LOOKUPS = 10_000;
    const t1 = performance.now();
    let hits = 0;
    for (let i = 0; i < LOOKUPS; i++) {
      if (host.agent(`agent-${i % 50}`) !== undefined) {
        hits++;
      }
      if (host.conversation(`conv-${i % 200}`) !== undefined) {
        hits++;
      }
      if (host.projectDisplay(`proj-${i % 40}`) !== undefined) {
        hits++;
      }
      if (host.task(`task-${i % 500}`) !== undefined) {
        hits++;
      }
      if (host.tasks().length === 500) {
        hits++;
      }
      if (host.pending().length === 5) {
        hits++;
      }
    }
    const lookupMs = performance.now() - t1;

    console.log(
      `[bench] 500 streaming deltas: ${streamMs.toFixed(2)}ms (${((streamMs * 1000) / DELTAS).toFixed(1)}us/delta), ` +
        `wakeups={features:${featuresRuns}, liveTarget:${liveArtifactsRuns}, projectHistory:${projectHistoryRuns}, attentionTitle:${attentionTitleCalls}, timeline:${streamTimelineRuns}}, ` +
        `60k lookups: ${lookupMs.toFixed(2)}ms (hits=${hits})`,
    );

    expect(hits).toBe(LOOKUPS * 6);
    expect(streamTimelineRuns).toBe(DELTAS);
    expect(featuresRuns).toBe(0);
    expect(liveArtifactsRuns).toBe(0);
    expect(projectHistoryRuns).toBe(0);
    expect(attentionTitleCalls).toBe(0);
  } finally {
    dispose();
  }
});
