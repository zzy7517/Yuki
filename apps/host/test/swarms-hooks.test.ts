import { describe, expect, it, vi } from "vitest";
import { Agents } from "../src/agents";
import { briefing, wakeupLabel } from "../src/conversations/briefing";
import { Engine } from "../src/conversations/engine";
import { ConversationQuestions } from "../src/conversations/questions";
import { conversationRuntimes } from "../src/conversations/runtimes";
import { describeConversation } from "../src/conversations/scope";
import { runtimeSlash, slashCatalog } from "../src/conversations/slash";
import { Projects } from "../src/projects";
import {
  type MessageView,
  World,
  registryOf,
  runtimeOf,
  section,
  until,
} from "./world";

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
    Pick<
      EngineDeps,
      | "swarmLocation"
      | "swarmMemberContext"
      | "onAskAnswered"
      | "taskIdOfConversation"
    >
  >,
): { engine: Engine; projects: Projects; agents: Agents } {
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

describe("describeConversation() & conversation.swarm_id isolation", () => {
  it("isolates swarm worker conversations from chat lists, channels, Leader, forking, and memory", () => {
    const workerPolicy = describeConversation(
      {
        id: "conv-worker",
        scope: "project",
        kind: "group",
        swarmId: "sw_0123456789",
        ownContext: true,
        stewardId: "agent-1",
        archived: false,
      },
      { kind: "project" },
    );
    expect(workerPolicy.listed).toBe(false);
    expect(workerPolicy.canUpdateMeta).toBe(false);
    expect(workerPolicy.canBindChannel).toBe(false);
    expect(workerPolicy.canBeGlobalLeader).toBe(false);
    expect(workerPolicy.canFork).toBe(false);
    expect(workerPolicy.memoryMode).toBe("none");
    expect(workerPolicy.receivesSharedReports).toBe(false);

    const ordinaryPolicy = describeConversation(
      {
        id: "conv-direct",
        scope: "project",
        kind: "group",
        directAgentId: "agent-1",
        archived: false,
      },
      { kind: "project" },
    );
    expect(ordinaryPolicy.listed).toBe(true);
    expect(ordinaryPolicy.canUpdateMeta).toBe(true);
    expect(ordinaryPolicy.canBindChannel).toBe(true);
    expect(ordinaryPolicy.receivesSharedReports).toBe(true);
  });

  it("does not reserve /swarm in runtimeSlash or slashCatalog now that chats cannot start swarms", () => {
    expect(runtimeSlash("/swarm")).toBe("/swarm");
    expect(runtimeSlash("/swarm build feature")).toBe("/swarm build feature");
    expect(runtimeSlash("/compact")).toBe("/compact");
    expect(runtimeSlash("/clear")).toBeUndefined();
    expect(runtimeSlash("/new")).toBeUndefined();

    const catalog = slashCatalog(
      [
        { name: "compact", description: "Compact context" },
        { name: "swarm", description: "CLI swarm skill" },
      ],
      [],
      [{ name: "review", description: "Host plugin review" }],
    );
    expect(catalog).toEqual([
      { name: "review", description: "Host plugin review" },
      { name: "compact", description: "Compact context" },
      { name: "swarm", description: "CLI swarm skill" },
    ]);
  });

  it("excludes conversation.swarm_id from LISTED_CHAT lists, archive counts, and deleteArchived while publishing on startup", async () => {
    const runtimes = registryOf(
      runtimeOf("claude", (turn) => {
        turn.say("ok");
      }),
    );
    const first = await World.start({ runtimes, timer: false });
    let workerId = "";
    let ordinaryId = "";
    let dataDir = "";
    try {
      dataDir = first.dataDir;
      const { agent, project, conversation: ordinary } = await first.chat();
      ordinaryId = ordinary.id;
      const primaryId = requirePrimaryId(project.project.machineId);
      const { projects, agents } = buildEngineForWorld(first, primaryId);
      const projectRecord = projects.require(project.project.id);
      const conversations = first.host.product.engine.conversations;
      const worker = conversations.create(
        {
          name: "api",
          agentIds: [agent.id],
          stewardId: agent.id,
          ownContext: true,
          swarmId: "sw_aabbccddee",
          directoryIds: projectRecord.directories.map((dir) => dir.id),
        },
        {
          project: projectRecord,
          directories: projectRecord.directories,
          agentOf: (id) => agents.get(id),
        },
      );
      workerId = worker.id;
      first.host.product.engine.publishConversation(worker.id);

      expect(conversations.get(workerId)?.swarmId).toBe("sw_aabbccddee");
      expect(conversations.listSwarmWorkerIds()).toEqual([workerId]);
      expect(first.host.product.engine.abilities(worker)).toEqual({
        edit: false,
        reset: "none",
        retry: true,
        slash: true,
        switchAgent: false,
        address: false,
      });
      expect(conversations.list().map((c) => c.id)).toContain(ordinaryId);
      expect(conversations.list().map((c) => c.id)).not.toContain(workerId);

      // Archive both: worker stays excluded from archived lists, archiveCounts, and deleteArchived.
      conversations.update(workerId, { archived: true });
      conversations.update(ordinaryId, { archived: true });
      expect(conversations.list(true).map((c) => c.id)).toEqual([ordinaryId]);
      expect(conversations.archiveCounts()).toEqual({ chat: 1, group: 0 });

      const removed = conversations.deleteArchived({
        through: Date.now() + 60_000,
      });
      expect(removed).toEqual([ordinaryId]);
      expect(conversations.get(ordinaryId)).toBeUndefined();
      expect(conversations.get(workerId)?.swarmId).toBe("sw_aabbccddee");
      expect(conversations.listSwarmWorkerIds()).toEqual([workerId]);
      expect(first.host.product.engine.abilities(worker)).toEqual({
        edit: false,
        reset: "none",
        retry: true,
        slash: true,
        switchAgent: false,
        address: false,
      });
    } finally {
      await first.halt();
    }

    // Reopen on the same temp dataDir: worker target is republished automatically on startup.
    const second = await World.start({
      runtimes,
      timer: false,
      dataDir,
    });
    try {
      await second.follow(`conversations.${workerId}`);
      const info = section<{ id: string; name: string } | null>(
        second.client,
        `conversations.${workerId}`,
        "info",
      );
      expect(info?.id).toBe(workerId);
      expect(info?.name).toBe("api");
    } finally {
      await second.stop();
    }
  });
});

describe("ConversationQuestions taskIdOfConversation propagation", () => {
  it("attaches owning taskId onto Swarm worker native Ask InteractionView while keeping conversationId", async () => {
    const rows = new Map<string, MessageView>();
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
      taskIdOfConversation: (conversationId) =>
        conversationId === "conv-worker-1" ? "task-swarm-42" : undefined,
      sessions: {
        answerQuestion: async () => answeredOutcome("req-worker"),
      },
      sessionId: () => "sess-worker",
      changed: () => undefined,
      onAsks: undefined,
    });

    rows.set(
      "reply-worker-1",
      makeMessage({
        id: "reply-worker-1",
        conversationId: "conv-worker-1",
        kind: "message",
        author: "agent",
        agentId: "agent-1",
        status: "working",
      }),
    );
    questions.observe("conv-worker-1", "reply-worker-1", makeAsk("req-worker"));
    const pending = questions.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.conversationId).toBe("conv-worker-1");
    expect(pending[0]?.taskId).toBe("task-swarm-42");

    // Also verify wiring through EngineDeps.taskIdOfConversation -> ConversationState.
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          turn.say("checking");
          started.resolve();
          await release.promise;
          turn.say(" done");
        }),
      ),
    });
    try {
      const { agent, conversation, project } = await world.chat();
      const primaryId = requirePrimaryId(project.project.machineId);
      const { engine } = buildEngineForWorld(world, primaryId, {
        taskIdOfConversation: (id) =>
          id === conversation.id ? "task-owner-99" : undefined,
      });
      const delivered = engine.deliver(conversation.id, agent.id, {
        text: "Need confirmation",
        data: {},
      });
      if (delivered === undefined) {
        throw new Error("Expected delivery to start a turn");
      }
      await started.promise;

      engine.questions.observe(
        conversation.id,
        delivered.reply.id,
        makeAsk("req-engine"),
      );
      const item = engine.questions.pending()[0];
      expect(item?.conversationId).toBe(conversation.id);
      expect(item?.taskId).toBe("task-owner-99");

      release.resolve();
      await until(
        () => engine.timeline.get(delivered.reply.id)?.status === "done",
        "turn completes after releasing ask",
      );
    } finally {
      release.resolve();
      await world.stop();
    }
  });
});

describe("Sessions.releaseConversationOnIdle()", () => {
  it("releases idle processes immediately and defers release of running processes until runOver while preserving nativeId", async () => {
    const secondTurnStarted = Promise.withResolvers<void>();
    const releaseSecondTurn = Promise.withResolvers<void>();
    const resumeIds: (string | undefined)[] = [];
    let turnCount = 0;

    const world = await World.start({
      runtimes: registryOf(
        runtimeOf("claude", async (turn) => {
          turnCount += 1;
          resumeIds.push(turn.options.resume);
          if (turnCount === 2) {
            turn.say("working mid-turn");
            secondTurnStarted.resolve();
            await releaseSecondTurn.promise;
            turn.say(" finished");
            return;
          }
          turn.say(`reply-${String(turnCount)}`);
        }),
      ),
    });
    try {
      const { agent, conversation } = await world.chat("Ada");
      const sessions = world.host.product.sessions;

      // 1. Run an initial turn so a live session with a nativeId exists.
      const firstSent = await world.send({
        conversationId: conversation.id,
        text: "turn one",
      });
      await world.settled(
        conversation.id,
        firstSent.replies[0]?.id ?? "",
        "done",
      );
      const participant = world.host.product.engine.conversations.participant(
        conversation.id,
        agent.id,
      );
      const sessionId = participant?.sessionId ?? "";
      expect(sessionId).not.toBe("");
      const nativeIdBefore = sessions.get(sessionId)?.nativeId ?? null;
      expect(nativeIdBefore).not.toBeNull();
      expect(sessions.live(sessionId)).toBeDefined();

      // 2. Idle release closes the live process immediately while keeping the SQLite nativeId.
      await sessions.releaseConversationOnIdle(conversation.id);
      expect(sessions.live(sessionId)).toBeUndefined();
      expect(sessions.get(sessionId)?.nativeId).toBe(nativeIdBefore);

      // 3. Running release defers until `runOver(sessionId)` without interrupting the active turn.
      const secondSent = await world.send({
        conversationId: conversation.id,
        text: "turn two",
      });
      await secondTurnStarted.promise;
      expect(sessions.live(sessionId)?.running).toBe(true);

      await sessions.releaseConversationOnIdle(conversation.id);
      // Still running and alive mid-turn.
      expect(sessions.live(sessionId)?.running).toBe(true);

      releaseSecondTurn.resolve();
      await world.settled(
        conversation.id,
        secondSent.replies[0]?.id ?? "",
        "done",
      );
      // Simulate task runner's `finally { sessions.runOver(sessionId) }`.
      sessions.runOver(sessionId);
      await until(
        () => sessions.live(sessionId) === undefined,
        "deferred release after runOver",
      );
      expect(sessions.get(sessionId)?.nativeId).toBe(nativeIdBefore);

      // 4. Subsequent turn resumes the exact same nativeId.
      const thirdSent = await world.send({
        conversationId: conversation.id,
        text: "turn three",
      });
      await world.settled(
        conversation.id,
        thirdSent.replies[0]?.id ?? "",
        "done",
      );
      expect(sessions.get(sessionId)?.nativeId).toBe(nativeIdBefore);
      expect(resumeIds).toEqual([undefined, nativeIdBefore, nativeIdBefore]);
    } finally {
      releaseSecondTurn.resolve();
      await world.stop();
    }
  });

  it("defers release during in-flight sessions.open() and active beginRun() pre-prompt windows without aborting", async () => {
    const openStarted = Promise.withResolvers<void>();
    const allowOpen = Promise.withResolvers<void>();
    let gateNextOpen = false;
    const baseRuntime = runtimeOf("claude", (turn) => {
      turn.say("ok");
    });
    const gatedRuntime: typeof baseRuntime = {
      ...baseRuntime,
      session: async (installation, options, context) => {
        if (gateNextOpen) {
          gateNextOpen = false;
          openStarted.resolve();
          await allowOpen.promise;
        }
        return baseRuntime.session(installation, options, context);
      },
    };
    const world = await World.start({
      runtimes: registryOf(gatedRuntime),
      timer: false,
    });
    try {
      const { agent, project, conversation } = await world.chat("Ada");
      const sessions = world.host.product.sessions;
      const primaryId = requirePrimaryId(project.project.machineId);
      const { agents } = buildEngineForWorld(world, primaryId);
      const agentSnapshot = agents.require(agent.id);

      // 1. In-flight `sessions.open()`: `releaseConversationOnIdle` must NOT abort `#opening`.
      const record = sessions.ensure(
        agentSnapshot,
        conversation.id,
        project.project.path,
      );
      gateNextOpen = true;
      const openPromise = sessions.open(record, agentSnapshot, "Open test");
      await openStarted.promise;

      await sessions.releaseConversationOnIdle(conversation.id);
      allowOpen.resolve();

      const live = await openPromise;
      expect(sessions.live(record.id)).toBe(live);
      const nativeId = sessions.get(record.id)?.nativeId ?? null;
      expect(nativeId).not.toBeNull();

      // Still alive for prompt; deferred release triggers once `runOver` fires.
      const outcome = await live.prompt("after open");
      expect(outcome.end.status).toBe("completed");
      sessions.runOver(record.id);
      await until(
        () => sessions.live(record.id) === undefined,
        "deferred release after in-flight open and runOver",
      );
      expect(sessions.get(record.id)?.nativeId).toBe(nativeId);

      // 2. Pre-`prompt()` window (`live.running === false`, `beginRun()` active): must NOT release underneath run.
      const reopened = await sessions.open(
        record,
        agentSnapshot,
        "Pre-prompt test",
      );
      expect(reopened.running).toBe(false);
      sessions.beginRun(conversation.id);
      await sessions.releaseConversationOnIdle(conversation.id);
      expect(sessions.live(record.id)).toBe(reopened);

      const secondOutcome = await reopened.prompt("pre-prompt turn");
      expect(secondOutcome.end.status).toBe("completed");
      sessions.endRun(conversation.id);
      await until(
        () => sessions.live(record.id) === undefined,
        "deferred release after endRun",
      );
      expect(sessions.get(record.id)?.nativeId).toBe(nativeId);
    } finally {
      allowOpen.resolve();
      await world.stop();
    }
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
