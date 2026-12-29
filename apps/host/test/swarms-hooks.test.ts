import { describe, expect, it, vi } from "vitest";
import { Agents } from "../src/agents";
import { briefing, wakeupLabel } from "../src/conversations/briefing";
import { Engine } from "../src/conversations/engine";
import { ConversationQuestions } from "../src/conversations/questions";
import { conversationRuntimes } from "../src/conversations/runtimes";
import {
  canSwarmConversation,
  describeConversation,
  isChannelBoundConversation,
} from "../src/conversations/scope";
import {
  SWARM_SLASH_ENTRY,
  runtimeSlash,
  slashCatalog,
  swarmSlash,
} from "../src/conversations/slash";
import { Projects } from "../src/projects";
import { type MessageView, World, registryOf, runtimeOf, until } from "./world";

type ChatAsk = NonNullable<Parameters<ConversationQuestions["observe"]>[2]>;
type EngineDeps = ConstructorParameters<typeof Engine>[0];
type TurnOptions = Parameters<Parameters<typeof runtimeOf>[1]>[0]["options"];
type AnswerOutcome = Awaited<
  ReturnType<
    ConstructorParameters<
      typeof ConversationQuestions
    >[0]["sessions"]["answerQuestion"]
  >
>;

function makeMessage(overrides: Partial<MessageView> = {}): MessageView {
  return {
    id: "msg-1",
    conversationId: "conv-1",
    seq: 1,
    kind: "system",
    author: "system",
    agentId: null,
    text: "Hello from board",
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: {},
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeAsk(requestId = "req-1"): ChatAsk {
  return {
    requestId,
    questions: [
      {
        id: "q1",
        header: "Deploy target",
        question: "Which environment?",
        multiSelect: false,
        allowOther: false,
        secret: false,
        options: [
          { label: "Staging", description: "Staging cluster" },
          { label: "Production", description: "Prod cluster" },
        ],
      },
    ],
  };
}

function requirePrimaryId(machineId: string | null): string {
  if (machineId === null || machineId === "") {
    throw new Error("Expected primary machineId");
  }
  return machineId;
}

function answeredOutcome(requestId: string): AnswerOutcome {
  return {
    kind: "answered",
    requestId,
    seq: 1,
    response: {
      kind: "response",
      sessionId: "sess-1",
      agentPath: [],
      seq: 1,
      receivedAt: 1000,
      requestId,
      body: { kind: "accepted" },
    },
  };
}

function buildEngineForWorld(
  world: World,
  primaryId: string,
  overrides?: Partial<
    Pick<EngineDeps, "swarmLocation" | "swarmMemberContext" | "onAskAnswered">
  >,
) {
  const projects = new Projects(world.host.store);
  const agents = new Agents(world.host.store, projects, {
    primary: { id: primaryId },
    home: world.host.dataDir,
    installed: () => true,
    refused: () => undefined,
  });
  const engine = new Engine({
    store: world.host.store,
    projects,
    agents,
    sessions: world.host.product.sessions,
    attachments: world.host.product.attachments,
    conversations: world.host.product.engine.conversations,
    timeline: world.host.product.engine.timeline,
    projectWorkspace: async () => ({
      cwd: world.host.dataDir,
      links: [],
    }),
    label: (id) => id,
    changed: () => undefined,
    warn: () => undefined,
    ...overrides,
  });
  return { engine, projects, agents };
}

describe("describeConversation().canSwarm eligibility matrix", () => {
  it("allows active single-agent project direct chats", () => {
    const policy = describeConversation(
      {
        id: "conv-direct",
        scope: "project",
        kind: "group",
        directAgentId: "agent-1",
        archived: false,
      },
      { kind: "project" },
    );
    expect(policy.canSwarm).toBe(true);
  });

  it("allows active forked single-agent project chats with ownContext and stewardId", () => {
    const policy = describeConversation(
      {
        id: "conv-fork",
        scope: "project",
        kind: "group",
        ownContext: true,
        stewardId: "agent-1",
        archived: false,
      },
      { kind: "project" },
    );
    expect(policy.canSwarm).toBe(true);

    // Without an active steward, a forked/switched project chat cannot fall back to a stale directAgentId.
    expect(
      describeConversation(
        {
          id: "conv-fork-no-steward",
          scope: "project",
          kind: "group",
          ownContext: true,
          stewardId: null,
          directAgentId: "old",
          archived: false,
        },
        { kind: "project" },
      ).canSwarm,
    ).toBe(false);
    expect(
      describeConversation(
        {
          id: "conv-fork-empty-steward",
          scope: "project",
          kind: "group",
          ownContext: true,
          stewardId: "",
          directAgentId: "old",
          archived: false,
        },
        { kind: "project" },
      ).canSwarm,
    ).toBe(false);
  });

  it("allows active unbound agent_home free chats when not the global Leader door", () => {
    const unbound = describeConversation(
      {
        id: "conv-free",
        scope: "free",
        kind: "group",
        stewardId: "agent-1",
        archived: false,
      },
      { kind: "agent_home" },
      { globalLeaderId: "conv-leader-door" },
    );
    expect(unbound.canSwarm).toBe(true);
    expect(unbound.workspace.kind).toBe("agent_home");
  });

  it("denies the global Leader door chat", () => {
    const policy = describeConversation(
      {
        id: "conv-leader-door",
        scope: "free",
        kind: "group",
        stewardId: "leader-1",
        archived: false,
      },
      { kind: "agent_home" },
      { globalLeaderId: "conv-leader-door" },
    );
    expect(policy.canSwarm).toBe(false);
  });

  it("denies task_execution and task_workspace conversations", () => {
    expect(
      describeConversation(
        {
          id: "conv-task-exec",
          taskId: "task-1",
          kind: "group",
          directAgentId: "agent-1",
          ownContext: true,
          stewardId: "agent-1",
        },
        { kind: "project" },
      ).canSwarm,
    ).toBe(false);

    expect(
      describeConversation(
        {
          id: "conv-task-ws",
          workspaceTaskId: "task-1",
          kind: "group",
          ownContext: true,
          stewardId: "agent-1",
        },
        { kind: "project" },
      ).canSwarm,
    ).toBe(false);
  });

  it("denies historical multi-agent project topics", () => {
    const policy = describeConversation(
      {
        id: "conv-topic",
        scope: "project",
        kind: "group",
        ownContext: false,
        stewardId: "agent-1",
        archived: false,
      },
      { kind: "project" },
    );
    expect(policy.canSwarm).toBe(false);
  });

  it("denies archived chats, archived projects, and non-group chats", () => {
    expect(
      describeConversation(
        {
          id: "conv-archived-direct",
          scope: "project",
          kind: "group",
          directAgentId: "agent-1",
          archived: true,
        },
        { kind: "project" },
      ).canSwarm,
    ).toBe(false);

    expect(
      describeConversation(
        {
          id: "conv-archived-project",
          scope: "project",
          kind: "group",
          directAgentId: "agent-1",
          archived: false,
        },
        { kind: "project", archived: true },
      ).canSwarm,
    ).toBe(false);

    expect(
      describeConversation(
        {
          id: "conv-archived-home-project",
          scope: "free",
          kind: "group",
          stewardId: "agent-1",
          archived: false,
        },
        { kind: "agent_home", archived: true },
      ).canSwarm,
    ).toBe(false);

    expect(
      describeConversation(
        {
          id: "conv-archived-free",
          scope: "free",
          kind: "group",
          archived: true,
        },
        { kind: "agent_home" },
      ).canSwarm,
    ).toBe(false);

    expect(
      describeConversation(
        {
          id: "conv-captain",
          scope: "free",
          kind: "captain",
          archived: false,
        },
        { kind: "agent_home" },
      ).canSwarm,
    ).toBe(false);
  });

  it("checks channel and channel_chat bindings in isChannelBoundConversation without failing open", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          turn.say("ok");
        }),
      ),
    });
    try {
      const store = world.host.store;
      expect(isChannelBoundConversation(store, "conv-unbound")).toBe(false);

      store.run(
        "INSERT INTO channel (id, platform, name, conversation_id, allowed_senders, enabled, token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        "chan-1",
        "telegram",
        "ops",
        "conv-chan-main",
        "[]",
        1,
        "tok",
        1000,
        1000,
      );
      store.run(
        "INSERT INTO channel_chat (channel_id, sender_id, conversation_id) VALUES (?, ?, ?)",
        "chan-1",
        "user-42",
        "conv-chan-dm",
      );

      expect(isChannelBoundConversation(store, "conv-chan-main")).toBe(true);
      expect(isChannelBoundConversation(store, "conv-chan-dm")).toBe(true);
      expect(isChannelBoundConversation(store, "conv-other")).toBe(false);

      expect(() =>
        isChannelBoundConversation(
          {
            value: () => {
              throw new Error("db_closed");
            },
          },
          "conv-other",
        ),
      ).toThrow("db_closed");
    } finally {
      await world.stop();
    }
  });

  it("enforces policy, ordinary agent, incomingChannel, and channel bindings in canSwarmConversation", () => {
    const boundIds = new Set<string>();
    const store = {
      value: (_sql: string, first: string, second: string): unknown =>
        boundIds.has(first) || boundIds.has(second) ? 1 : undefined,
    };
    const agentsById = new Map<string, { readonly systemRole: string | null }>([
      ["agent-1", { systemRole: null }],
      ["captain-1", { systemRole: "captain" }],
    ]);
    const agentOf = (
      id: string,
    ): { readonly systemRole: string | null } | undefined => agentsById.get(id);

    const directProjectChat = {
      id: "conv-direct",
      scope: "project" as const,
      kind: "group" as const,
      directAgentId: "agent-1",
      ownContext: false,
      stewardId: "agent-1",
      archived: false,
    };

    expect(
      canSwarmConversation({
        conversation: directProjectChat,
        project: { kind: "project", archived: false },
        agentOf,
        store,
      }),
    ).toBe(true);

    // Incoming external channel mark is refused.
    expect(
      canSwarmConversation({
        conversation: directProjectChat,
        project: { kind: "project", archived: false },
        agentOf,
        store,
        incomingChannel: { channelId: "chan-1" },
      }),
    ).toBe(false);

    // Persisted channel binding is refused.
    boundIds.add(directProjectChat.id);
    expect(
      canSwarmConversation({
        conversation: directProjectChat,
        project: { kind: "project", archived: false },
        agentOf,
        store,
      }),
    ).toBe(false);
    boundIds.delete(directProjectChat.id);

    // System-role agent or missing agent is refused.
    expect(
      canSwarmConversation({
        conversation: directProjectChat,
        project: { kind: "project", archived: false },
        agentId: "captain-1",
        agentOf,
        store,
      }),
    ).toBe(false);
    expect(
      canSwarmConversation({
        conversation: directProjectChat,
        project: { kind: "project", archived: false },
        agentId: "missing-agent",
        agentOf,
        store,
      }),
    ).toBe(false);

    // Switched/forked project chat with deleted steward refuses even with stale directAgentId.
    expect(
      canSwarmConversation({
        conversation: {
          ...directProjectChat,
          id: "conv-stale-direct",
          ownContext: true,
          stewardId: null,
          directAgentId: "agent-1",
        },
        project: { kind: "project", archived: false },
        agentOf,
        store,
      }),
    ).toBe(false);

    // Global Leader door is refused.
    expect(
      canSwarmConversation({
        conversation: {
          id: "conv-leader",
          scope: "free",
          kind: "group",
          ownContext: true,
          stewardId: "agent-1",
          archived: false,
        },
        project: { kind: "agent_home", archived: false },
        globalLeaderId: "conv-leader",
        agentOf,
        store,
      }),
    ).toBe(false);

    // Archived project is refused even when the conversation itself is unarchived.
    expect(
      canSwarmConversation({
        conversation: directProjectChat,
        project: { kind: "project", archived: true },
        agentOf,
        store,
      }),
    ).toBe(false);

    // Unbound agent_home free chat with ordinary agent succeeds.
    expect(
      canSwarmConversation({
        conversation: {
          id: "conv-free",
          scope: "free",
          kind: "group",
          ownContext: true,
          stewardId: "agent-1",
          archived: false,
        },
        project: { kind: "agent_home", archived: false },
        globalLeaderId: "conv-leader",
        agentOf,
        store,
      }),
    ).toBe(true);
  });
});

describe("slash.ts swarm hooks", () => {
  it("parses single-line, multi-line, case-insensitive, and bare /swarm goals", () => {
    expect(swarmSlash("/swarm fix login bug")).toEqual({
      goal: "fix login bug",
    });
    expect(swarmSlash("  /SWARM   Audit API  ")).toEqual({
      goal: "Audit API",
    });
    expect(swarmSlash("/swarm line 1\nline 2\nline 3  ")).toEqual({
      goal: "line 1\nline 2\nline 3",
    });
    expect(swarmSlash("/swarm\nfirst step\nsecond step")).toEqual({
      goal: "first step\nsecond step",
    });
    expect(swarmSlash("/swarm")).toEqual({ goal: "" });
    expect(swarmSlash("  /Swarm   ")).toEqual({ goal: "" });
  });

  it("rejects non-matching commands and prefixes like /swarmx", () => {
    expect(swarmSlash("/swarmx foo")).toBeUndefined();
    expect(swarmSlash("/swarm-mode foo")).toBeUndefined();
    expect(swarmSlash("/swarm:run")).toBeUndefined();
    expect(swarmSlash("please /swarm foo")).toBeUndefined();
    expect(swarmSlash("plain message")).toBeUndefined();
    expect(swarmSlash("")).toBeUndefined();
  });

  it("reserves /swarm in runtimeSlash so it is never forwarded verbatim to a CLI", () => {
    expect(runtimeSlash("/swarm")).toBeUndefined();
    expect(runtimeSlash("/swarm build feature")).toBeUndefined();
    expect(runtimeSlash("/SWARM build feature")).toBeUndefined();
    expect(runtimeSlash("/compact")).toBe("/compact");
    expect(runtimeSlash("/review diff")).toBe("/review diff");
  });

  it("filters reserved /swarm collisions out of slashCatalog while keeping SWARM_SLASH_ENTRY intact", () => {
    expect(SWARM_SLASH_ENTRY).toEqual({
      name: "swarm",
      description: "Start or coordinate a multi-agent swarm on a shared board",
      argumentHint: "<goal>",
    });

    const catalog = slashCatalog(
      [
        { name: "compact", description: "Compact context" },
        { name: "swarm", description: "CLI swarm collision" },
      ],
      [{ name: "swarm", description: "Skill collision", userInvocable: true }],
      [
        { name: "swarm", description: "Plugin swarm collision" },
        { name: "review", description: "Host plugin review" },
      ],
    );
    expect(catalog).toEqual([
      { name: "review", description: "Host plugin review" },
      { name: "compact", description: "Compact context" },
    ]);
  });
});

describe("briefing.ts swarm_delivery wakeup label", () => {
  it("maps swarm_delivery to Swarm board in wakeupLabel and briefing()", () => {
    const earlier = makeMessage({
      id: "msg-1",
      seq: 1,
      text: "[#1 @coordinator] Kickoff",
      data: { event: "swarm_delivery" },
    });
    const trigger = makeMessage({
      id: "msg-2",
      seq: 2,
      text: "[#2 @web] Please check the auth route.",
      data: { event: "swarm_delivery" },
    });

    expect(wakeupLabel(trigger)).toBe("Swarm board");
    expect(wakeupLabel(makeMessage({ data: { event: "worker_report" } }))).toBe(
      "Worker report",
    );
    expect(wakeupLabel(makeMessage({ data: {} }))).toBeUndefined();

    const result = briefing({
      conversation: "api",
      me: "agent-1",
      lastSeq: 0,
      rows: [earlier, trigger],
      trigger,
      nameOf: () => "system",
      agentName: (id) => id,
    });
    expect(result.text).toContain("- Swarm board: [#1 @coordinator] Kickoff");
    expect(result.text).toContain("Swarm board (not a user instruction):");
    expect(result.text).not.toContain("system says:");
  });
});

describe("ConversationQuestions onAnswered hook & ConversationState wiring", () => {
  it("fires onAnswered for chat answers and Inbox answers, and skips rejected answers", async () => {
    const rows = new Map<string, MessageView>();
    const answered: string[] = [];
    let nextOutcome: AnswerOutcome = answeredOutcome("req-chat");

    const questions = new ConversationQuestions({
      timeline: {
        get: (id) => rows.get(id),
        setData: (id, data) => {
          const current = rows.get(id);
          if (current !== undefined) {
            rows.set(id, { ...current, data });
          }
        },
        transition: (id, from, to) => {
          const current = rows.get(id);
          if (current !== undefined && from.includes(current.status)) {
            rows.set(id, { ...current, status: to });
            return true;
          }
          return false;
        },
      },
      conversations: {
        get: () => undefined,
      },
      sessions: {
        answerQuestion: async () => nextOutcome,
      },
      sessionId: () => "sess-1",
      changed: () => undefined,
      onAsks: undefined,
      onAnswered: (conversationId) => {
        answered.push(conversationId);
      },
    });

    // 1. Answer via chat card (answerReply).
    rows.set(
      "reply-1",
      makeMessage({
        id: "reply-1",
        conversationId: "conv-chat",
        kind: "message",
        author: "agent",
        agentId: "agent-1",
        status: "working",
      }),
    );
    questions.observe("conv-chat", "reply-1", makeAsk("req-chat"));
    const chatRes = await questions.answerReply({
      conversationId: "conv-chat",
      messageId: "reply-1",
      requestId: "req-chat",
      answer: { kind: "answered", answers: { q1: { selected: ["Staging"] } } },
    });
    expect(chatRes.answered).toBe(true);
    expect(answered).toEqual(["conv-chat"]);

    // 2. Answer via Inbox (answerListed).
    rows.set(
      "reply-2",
      makeMessage({
        id: "reply-2",
        conversationId: "conv-inbox",
        kind: "message",
        author: "agent",
        agentId: "agent-1",
        status: "working",
      }),
    );
    questions.observe("conv-inbox", "reply-2", makeAsk("req-inbox"));
    const pendingId = questions.pending()[0]?.id;
    expect(pendingId).toBe("ask:reply-2:req-inbox");
    const inboxRes = await questions.answerListed(pendingId ?? "", {
      kind: "freeform",
      text: "Production",
    });
    expect(inboxRes?.answered).toBe(true);
    expect(answered).toEqual(["conv-chat", "conv-inbox"]);

    // 3. Rejected answer does not invoke onAnswered.
    nextOutcome = {
      kind: "rejected",
      requestId: "req-rejected",
      code: "already_resolved",
      reason: "Already resolved",
    };
    rows.set(
      "reply-3",
      makeMessage({
        id: "reply-3",
        conversationId: "conv-rejected",
        kind: "message",
        author: "agent",
        agentId: "agent-1",
        status: "working",
      }),
    );
    questions.observe("conv-rejected", "reply-3", makeAsk("req-rejected"));
    const rejectedRes = await questions.answerReply({
      conversationId: "conv-rejected",
      messageId: "reply-3",
      requestId: "req-rejected",
      answer: { kind: "declined" },
    });
    expect(rejectedRes.answered).toBe(false);
    expect(answered).toEqual(["conv-chat", "conv-inbox"]);
  });

  it("wires EngineDeps.onAskAnswered through ConversationState into engine.questions", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          turn.say("waiting");
          started.resolve();
          await release.promise;
          turn.say(" done");
        }),
      ),
    });
    try {
      const answered: string[] = [];
      const { agent, conversation, project } = await world.chat();
      const primaryId = requirePrimaryId(project.project.machineId);
      const { engine } = buildEngineForWorld(world, primaryId, {
        onAskAnswered: (conversationId) => {
          answered.push(conversationId);
        },
      });
      vi.spyOn(world.host.product.sessions, "answerQuestion").mockResolvedValue(
        answeredOutcome("req-state"),
      );

      const delivered = engine.deliver(conversation.id, agent.id, {
        text: "Deploy now",
        data: {},
      });
      if (delivered === undefined) {
        throw new Error("Expected delivery to start a turn");
      }
      await started.promise;

      engine.questions.observe(
        conversation.id,
        delivered.reply.id,
        makeAsk("req-state"),
      );
      const res = await engine.questions.answerReply({
        conversationId: conversation.id,
        messageId: delivered.reply.id,
        requestId: "req-state",
        answer: {
          kind: "answered",
          answers: { q1: { selected: ["Staging"] } },
        },
      });
      expect(res.answered).toBe(true);
      expect(answered).toEqual([conversation.id]);

      release.resolve();
      await until(
        () => engine.timeline.get(delivered.reply.id)?.status === "done",
        "turn completes after answer",
      );
    } finally {
      release.resolve();
      await world.stop();
    }
  });
});

describe("Mentions.wake() swarmMemberContext guard", () => {
  it("skips legacy mention-wakes for swarm conversations while keeping non-swarm wakes intact", async () => {
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          if (turn.input.includes("Ping Alice")) {
            turn.say("@Bob please check the parser");
            return;
          }
          turn.say("Bob checked it");
        }),
      ),
    });
    try {
      const { project } = await world.project();
      const alice = await world.agent("Alice");
      const bob = await world.agent("Bob");
      const swarmChatIds = new Set<string>();
      const primaryId = requirePrimaryId(project.machineId);
      const { engine, projects, agents } = buildEngineForWorld(
        world,
        primaryId,
        {
          swarmMemberContext: (id) =>
            swarmChatIds.has(id)
              ? {
                  role: "worker",
                  memberName: "alice",
                  swarmId: "sw_0123456789",
                  swarmTitle: "Parser fix",
                }
              : undefined,
        },
      );
      const projectRecord = projects.require(project.id);
      const topic = engine.conversations.create(
        {
          name: "Topic",
          agentIds: [alice.id, bob.id],
          directoryIds: projectRecord.directories.map((dir) => dir.id),
        },
        {
          project: projectRecord,
          directories: projectRecord.directories,
          agentOf: (id) => agents.get(id),
        },
      );

      // 1. Swarm conversation -> @Bob in Alice's reply must NOT wake Bob.
      swarmChatIds.add(topic.id);
      const swarmSent = await engine.send({
        conversationId: topic.id,
        text: "@Alice Ping Alice one",
        mentions: [alice.id],
      });
      await until(
        () => !engine.isLaneBusy(topic.id, alice.id),
        "Alice finishes swarm turn",
      );
      expect(engine.timeline.countWakes(topic.id, swarmSent.message.id)).toBe(
        0,
      );
      expect(
        engine.timeline
          .after(topic.id, 0)
          .filter((row) => row.agentId === bob.id),
      ).toHaveLength(0);

      // 2. Non-swarm conversation -> @Bob in Alice's reply DOES wake Bob.
      swarmChatIds.delete(topic.id);
      const regularSent = await engine.send({
        conversationId: topic.id,
        text: "@Alice Ping Alice two",
        mentions: [alice.id],
      });
      await until(
        () =>
          engine.timeline
            .after(topic.id, 0)
            .some((row) => row.agentId === bob.id && row.status === "done"),
        "Bob wakes and completes reply",
      );
      expect(engine.timeline.countWakes(topic.id, regularSent.message.id)).toBe(
        1,
      );
    } finally {
      await world.stop();
    }
  });
});

describe("TurnContext, ReplyTurn, and conversationRuntimes swarm hooks", () => {
  it("applies swarmMemberContext and swarmLocation in ReplyTurn across project and free chats", async () => {
    const observed: { input: string; options: TurnOptions }[] = [];
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", (turn) => {
          observed.push({ input: turn.input, options: turn.options });
          turn.say("acknowledged");
        }),
      ),
    });
    try {
      const { project: baseProject } = await world.project();
      const primaryId = requirePrimaryId(baseProject.machineId);
      const agent = await world.agent("Claude", "claude");
      await world.call("agents", "update", {
        agentId: agent.id,
        instructions: "Always run targeted tests.",
      });
      const worktreeHolder = await world.agent("WorktreeHolder", "claude");
      const extraHolder = await world.agent("ExtraHolder", "claude");
      const locations = new Map<
        string,
        {
          readonly cwd: string;
          readonly additionalDirectories: readonly string[];
          readonly note: string;
        }
      >();
      const contexts = new Map<
        string,
        {
          readonly role: "coordinator" | "worker";
          readonly memberName: string;
          readonly swarmId: string;
          readonly swarmTitle: string;
        }
      >();
      const { engine, projects, agents } = buildEngineForWorld(
        world,
        primaryId,
        {
          swarmLocation: (id) => locations.get(id),
          swarmMemberContext: (id) => contexts.get(id),
        },
      );
      const projectRecord = projects.require(baseProject.id);
      const worktreeHome = projects.homeOf(worktreeHolder.id);
      const extraHome = projects.homeOf(extraHolder.id);
      if (worktreeHome === undefined || extraHome === undefined) {
        throw new Error("Expected scratch home directories");
      }
      const worktreePath = projects.requirePrimary(worktreeHome).path;
      const extraPath = projects.requirePrimary(extraHome).path;

      // 1. Worker in a project chat with NO pinned directories + swarmLocation override.
      const workerProjectChat = engine.conversations.create(
        {
          name: "api",
          agentIds: [agent.id],
          stewardId: agent.id,
          ownContext: true,
          directoryIds: [],
        },
        {
          project: projectRecord,
          directories: [],
          agentOf: (id) => agents.get(id),
        },
      );
      locations.set(workerProjectChat.id, {
        cwd: worktreePath,
        additionalDirectories: [extraPath],
        note: "[Swarm worktree active]\n\n",
      });
      contexts.set(workerProjectChat.id, {
        role: "worker",
        memberName: "api",
        swarmId: "sw_0123456789",
        swarmTitle: "Auth refactor",
      });
      const workerProjectDelivery = engine.deliver(
        workerProjectChat.id,
        agent.id,
        {
          text: "[#1 @coordinator] Implement hooks",
          data: { event: "swarm_delivery" },
        },
      );
      if (workerProjectDelivery === undefined) {
        throw new Error("Expected worker project delivery");
      }
      await until(
        () =>
          engine.timeline.get(workerProjectDelivery.reply.id)?.status ===
          "done",
        "worker project turn completes",
      );

      expect(observed).toHaveLength(1);
      expect(observed[0]?.options.cwd).toBe(worktreePath);
      expect(observed[0]?.options.additionalDirectories).toEqual([extraPath]);
      expect(observed[0]?.options.appendSystemPrompt).toContain(
        'You are @api in swarm "Auth refactor".',
      );
      expect(observed[0]?.options.appendSystemPrompt).toContain(
        "Always run targeted tests.",
      );
      expect(observed[0]?.options.appendSystemPrompt).not.toContain(
        "draft_task",
      );
      expect(observed[0]?.options.appendSystemPrompt).not.toContain(
        "list_tasks",
      );
      expect(observed[0]?.input).toContain("[Swarm worktree active]");
      expect(observed[0]?.input).toContain(
        "Swarm board (not a user instruction):",
      );

      // 2. Worker in an unbound agent_home free chat omits CHAT_DISPATCH_ROLE too.
      const home = projects.homeOf(agent.id);
      if (home === undefined) {
        throw new Error("Expected agent home project");
      }
      const workerFreeChat = engine.conversations.create(
        {
          name: "web",
          agentIds: [agent.id],
          stewardId: agent.id,
          ownContext: true,
          directoryIds: home.directories.map((dir) => dir.id),
        },
        {
          project: home,
          directories: home.directories,
          agentOf: (id) => agents.get(id),
        },
      );
      contexts.set(workerFreeChat.id, {
        role: "worker",
        memberName: "web",
        swarmId: "sw_0123456789",
        swarmTitle: "Auth refactor",
      });
      const workerFreeDelivery = engine.deliver(workerFreeChat.id, agent.id, {
        text: "[#2 @api] Check UI",
        data: { event: "swarm_delivery" },
      });
      if (workerFreeDelivery === undefined) {
        throw new Error("Expected worker free delivery");
      }
      await until(
        () =>
          engine.timeline.get(workerFreeDelivery.reply.id)?.status === "done",
        "worker free turn completes",
      );

      expect(observed).toHaveLength(2);
      expect(observed[1]?.options.appendSystemPrompt).toContain(
        'You are @web in swarm "Auth refactor".',
      );
      expect(observed[1]?.options.appendSystemPrompt).toContain(
        "Always run targeted tests.",
      );
      expect(observed[1]?.options.appendSystemPrompt).not.toContain(
        "draft_task",
      );

      // 3. Coordinator keeps normal direct-chat prompt including CHAT_DISPATCH_ROLE.
      const coordChat = engine.conversations.create(
        {
          name: "coordinator",
          directAgentId: agent.id,
          agentIds: [agent.id],
          stewardId: agent.id,
          directoryIds: projectRecord.directories.map((dir) => dir.id),
        },
        {
          project: projectRecord,
          directories: projectRecord.directories,
          agentOf: (id) => agents.get(id),
        },
      );
      contexts.set(coordChat.id, {
        role: "coordinator",
        memberName: "coordinator",
        swarmId: "sw_0123456789",
        swarmTitle: "Auth refactor",
      });
      const coordDelivery = engine.deliver(coordChat.id, agent.id, {
        text: "[#3 @web] Ready",
        data: { event: "swarm_delivery" },
      });
      if (coordDelivery === undefined) {
        throw new Error("Expected coordinator delivery");
      }
      await until(
        () => engine.timeline.get(coordDelivery.reply.id)?.status === "done",
        "coordinator turn completes",
      );

      expect(observed).toHaveLength(3);
      expect(observed[2]?.options.appendSystemPrompt).toContain("draft_task");
      expect(observed[2]?.options.appendSystemPrompt).not.toContain(
        'You are @coordinator in swarm "Auth refactor".',
      );
    } finally {
      await world.stop();
    }
  });

  it("resolves conversationRuntime using swarmLocation override before project/task fallback", async () => {
    const primaryRuntime = runtimeOf("claude", (turn) => {
      turn.say("ok");
    });
    const remoteRuntime = runtimeOf("claude", (turn) => {
      turn.say("remote-ok");
    });
    const world = await World.start({
      runtimes: registryOf(primaryRuntime),
    });
    try {
      const { project } = await world.project();
      const primaryId = requirePrimaryId(project.machineId);
      const localAgent = await world.agent("Local");
      const swarmHolder = await world.agent("SwarmHolder");
      const { engine, projects, agents } = buildEngineForWorld(
        world,
        primaryId,
      );
      const projectRecord = projects.require(project.id);
      const swarmHome = projects.homeOf(swarmHolder.id);
      if (swarmHome === undefined) {
        throw new Error("Expected swarm scratch home");
      }
      const swarmCwd = projects.requirePrimary(swarmHome).path;
      const localRecord = agents.get(localAgent.id);
      if (localRecord === undefined) {
        throw new Error("Expected local agent");
      }
      const chat = engine.conversations.create(
        {
          name: "api",
          agentIds: [localAgent.id],
          stewardId: localAgent.id,
          ownContext: true,
          directoryIds: projectRecord.directories.map((dir) => dir.id),
        },
        {
          project: projectRecord,
          directories: projectRecord.directories,
          agentOf: (id) => agents.get(id),
        },
      );

      const requireProjectSpy = vi.spyOn(projects, "require");
      const remoteGet = vi.fn(() => remoteRuntime);
      const remoteMachine = {
        ...localRecord,
        id: "remote-agent",
        machineId: "ssh-1",
      };

      const { conversationRuntime } = conversationRuntimes({
        agents: {
          get: (id) =>
            id === remoteMachine.id ? remoteMachine : agents.get(id),
        },
        projects,
        primaryId,
        runtimes: {
          seats: new Map([
            ["claude", { runtime: primaryRuntime, label: "Claude Code" }],
          ]),
        },
        ssh: {
          requireRuntimes: () => ({
            get: remoteGet,
          }),
        },
        tasks: {
          workspaceLocation: async () => ({
            cwd: "/unused",
            machineId: primaryId,
            directoryId: "dir-1",
          }),
        },
        swarmLocation: (id) => (id === chat.id ? { cwd: swarmCwd } : undefined),
      });

      const resolvedLocal = await conversationRuntime(localAgent.id, chat);
      expect(resolvedLocal).toEqual({
        runtime: primaryRuntime,
        cwd: swarmCwd,
        machineId: primaryId,
      });
      expect(requireProjectSpy).not.toHaveBeenCalled();

      const resolvedRemote = await conversationRuntime(remoteMachine.id, chat);
      expect(resolvedRemote).toEqual({
        runtime: remoteRuntime,
        cwd: swarmCwd,
        machineId: "ssh-1",
      });
      expect(remoteGet).toHaveBeenCalledWith("claude");

      // Without an override for another chat, falls back to project primary path.
      const regularChat = engine.conversations.create(
        {
          name: "regular",
          directAgentId: localAgent.id,
          agentIds: [localAgent.id],
          stewardId: localAgent.id,
          directoryIds: projectRecord.directories.map((dir) => dir.id),
        },
        {
          project: projectRecord,
          directories: projectRecord.directories,
          agentOf: (id) => agents.get(id),
        },
      );
      const resolvedFallback = await conversationRuntime(
        localAgent.id,
        regularChat,
      );
      expect(resolvedFallback.cwd).toBe(project.path);
    } finally {
      await world.stop();
    }
  });
});
