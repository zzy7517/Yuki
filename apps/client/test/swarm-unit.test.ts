import type {
  AgentView,
  BoardTaskView,
  ConversationSummary,
  InteractionView,
  ProjectView,
  SwarmMemberView,
  SwarmPostView,
  SwarmSummaryMemberView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import { expect, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";
import {
  swarmWorkerTabId,
  upsertSwarmWorkerTab,
} from "../src/pages/chat/center-tabs-state";
import {
  createBoardScrollMachine,
  type BoardScrollTarget,
} from "../src/pages/chat/swarm/swarm-board-tab";
import {
  detectSwarmAttentionAlerts,
  swarmAttentionItems,
} from "../src/services/attention";
import { createHost } from "../src/services/host";
import { needsYou } from "../src/services/needs-you";
import {
  activeSwarmTaskIds,
  buildMemberTree,
  buildOverviewSections,
  findSwarmForConversation,
  findSwarmForTask,
  findTaskSwarmMemberByConversation,
  formatRuntimeModel,
  hasActiveSwarmWork,
  isGroupedSwarmPost,
  orderedSwarmWorkers,
  swarmAlertCopy,
  swarmDisplayTitle,
  swarmLiveWorkers,
  swarmNeedsYouCounts,
  swarmWorkerConversationIds,
  tokenizePostText,
} from "../src/services/swarm-selectors";

const BASE_TIME = 1_770_000_000_000;

function makeWireOp(
  target: string,
  action: string,
): { name: string; target: string; action: string } {
  return { name: `${target}.${action}`, target, action };
}

function makeSummaryMember(
  name: string,
  conversationId: string,
  extra: Partial<SwarmSummaryMemberView> = {},
): SwarmSummaryMemberView {
  return {
    name,
    role: name === "coordinator" ? "coordinator" : "worker",
    conversationId,
    agentId: `agent-${name}`,
    runtime: "claude",
    model: "claude-sonnet",
    parent: name === "coordinator" ? null : "coordinator",
    group: null,
    state: "waiting",
    done: false,
    killed: false,
    ...extra,
  };
}

function makeSummary(
  id: string,
  title: string,
  coordinatorConversationId: string,
  members: SwarmSummaryMemberView[],
  extra: Partial<SwarmSummaryView> = {},
): SwarmSummaryView {
  return {
    id,
    title,
    coordinatorConversationId,
    conversationIds: members
      .filter((member) => !member.killed && member.conversationId !== "")
      .map((member) => member.conversationId),
    members,
    done: null,
    counts: {
      members: members.filter((member) => !member.killed).length,
      working: members.filter(
        (member) => !member.killed && member.state === "working",
      ).length,
      waiting: members.filter(
        (member) => !member.killed && member.state === "waiting",
      ).length,
      blocked: members.filter(
        (member) => !member.killed && member.state === "blocked",
      ).length,
      starting: members.filter(
        (member) => !member.killed && member.state === "starting",
      ).length,
      stopped: 0,
      done: members.filter(
        (member) => !member.killed && member.role === "worker" && member.done,
      ).length,
      workers: members.filter(
        (member) => !member.killed && member.role === "worker",
      ).length,
    },
    asks: [],
    stalls: 0,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...extra,
  };
}

function makeMember(
  name: string,
  extra: Partial<SwarmMemberView> = {},
): SwarmMemberView {
  return {
    name,
    role: name === "coordinator" ? "coordinator" : "worker",
    conversationId: `conv-${name}`,
    agentId: `agent-${name}`,
    runtime: "codex",
    model: "gpt-5",
    parent: name === "coordinator" ? null : "coordinator",
    group: null,
    state: "working",
    done: false,
    posts: 1,
    lastPostAt: BASE_TIME,
    activity: null,
    unread: 0,
    brief: null,
    channels: [],
    workdir: null,
    joinedAt: BASE_TIME,
    ...extra,
  };
}

function makePost(
  seq: number,
  agent: string,
  text: string,
  extra: Partial<SwarmPostView> = {},
): SwarmPostView {
  return {
    seq,
    agent,
    text,
    time: BASE_TIME + seq * 1000,
    to: [],
    refs: [],
    ...extra,
  };
}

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
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId: null,
    projectId: "p-site",
    executionMode: "swarm",
    runStatus: null,
    comments: 0,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...extra,
  };
}

test("findSwarmForTask matches taskId first, falls back to executionConversationId, and picks newest", () => {
  const older = makeSummary("sw-old", "Older", "c-exec", [], {
    taskId: "t-1",
    createdAt: BASE_TIME + 100,
    updatedAt: BASE_TIME + 100,
  });
  const newer = makeSummary("sw-new", "Newer", "c-exec-2", [], {
    taskId: "t-1",
    createdAt: BASE_TIME + 500,
    updatedAt: BASE_TIME + 500,
  });
  const legacyByCoord = makeSummary("sw-legacy", "Legacy", "c-legacy-exec", []);

  expect(findSwarmForTask([older, newer, legacyByCoord], "t-1")?.id).toBe(
    "sw-new",
  );
  expect(
    findSwarmForTask([older, newer, legacyByCoord], "t-legacy", "c-legacy-exec")
      ?.id,
  ).toBe("sw-legacy");
  expect(findSwarmForTask([older, newer], "t-missing")).toBeUndefined();
});

test("swarmWorkerConversationIds collects worker IDs and excludes coordinators", () => {
  const swarm = makeSummary("sw-1", "Task swarm", "c-coord", [
    makeSummaryMember("coordinator", "c-coord"),
    makeSummaryMember("api", "c-api"),
    makeSummaryMember("web", "c-web"),
    makeSummaryMember("killed-worker", "c-killed", {
      state: "killed",
      killed: true,
    }),
    makeSummaryMember("no-conv", ""),
  ]);
  const ids = swarmWorkerConversationIds([swarm]);
  expect([...ids]).toEqual(["c-api", "c-web", "c-killed"]);
  expect(ids.has("c-coord")).toBe(false);
});

test("findTaskSwarmMemberByConversation resolves live coordinator/workers first and falls back to killed records", () => {
  const nonTask = makeSummary("sw-legacy", "No task", "c-legacy", [
    makeSummaryMember("coordinator", "c-legacy"),
    makeSummaryMember("worker", "c-worker-non-task"),
  ]);
  const taskSwarm = makeSummary(
    "sw-task",
    "Task swarm",
    "c-coord",
    [
      makeSummaryMember("coordinator", "c-coord"),
      makeSummaryMember("api", "c-api", { state: "working" }),
      makeSummaryMember("old", "c-old", { state: "killed", killed: true }),
    ],
    { taskId: "t-42" },
  );

  expect(
    findTaskSwarmMemberByConversation(
      [nonTask, taskSwarm],
      "c-worker-non-task",
    ),
  ).toBeUndefined();

  const coordMatch = expectPresent(
    findTaskSwarmMemberByConversation([nonTask, taskSwarm], "c-coord"),
  );
  expect(coordMatch.taskId).toBe("t-42");
  expect(coordMatch.member.role).toBe("coordinator");

  const workerMatch = expectPresent(
    findTaskSwarmMemberByConversation([nonTask, taskSwarm], "c-api"),
  );
  expect(workerMatch.taskId).toBe("t-42");
  expect(workerMatch.member.name).toBe("api");

  const killedMatch = expectPresent(
    findTaskSwarmMemberByConversation([nonTask, taskSwarm], "c-old"),
  );
  expect(killedMatch.taskId).toBe("t-42");
  expect(killedMatch.member.killed).toBe(true);
});

test("orderedSwarmWorkers orders direct workers and nested helpers recursively while breaking cycles and omitting killed", () => {
  const swarm = makeSummary(
    "sw-order",
    "Order test",
    "c-coord",
    [
      makeSummaryMember("coordinator", "c-coord"),
      makeSummaryMember("api", "c-api", { state: "working" }),
      makeSummaryMember("web", "c-web", { state: "waiting" }),
      makeSummaryMember("web-css", "c-css", { parent: "web" }),
      makeSummaryMember("web-a11y", "c-a11y", { parent: "web-css" }),
      makeSummaryMember("loop-a", "c-la", { parent: "loop-b" }),
      makeSummaryMember("loop-b", "c-lb", { parent: "loop-a" }),
      makeSummaryMember("gone", "c-gone", { state: "killed", killed: true }),
    ],
    { taskId: "t-1" },
  );

  expect(
    orderedSwarmWorkers(swarm).map((entry) => [entry.member.name, entry.depth]),
  ).toEqual([
    ["api", 1],
    ["web", 1],
    ["web-css", 2],
    ["web-a11y", 3],
    ["loop-a", 1],
    ["loop-b", 2],
  ]);
});

test("hasActiveSwarmWork reflects non-done working or starting counts", () => {
  const working = makeSummary("sw-1", "Working", "c-1", [
    makeSummaryMember("coordinator", "c-1"),
    makeSummaryMember("api", "c-2", { state: "working" }),
  ]);
  const starting = makeSummary("sw-2", "Starting", "c-1", [
    makeSummaryMember("coordinator", "c-1"),
    makeSummaryMember("api", "c-2", { state: "starting" }),
  ]);
  const waiting = makeSummary("sw-3", "Waiting", "c-1", [
    makeSummaryMember("coordinator", "c-1"),
    makeSummaryMember("api", "c-2", { state: "waiting" }),
  ]);
  const finished = makeSummary(
    "sw-4",
    "Finished",
    "c-1",
    [
      makeSummaryMember("coordinator", "c-1"),
      makeSummaryMember("api", "c-2", { state: "working" }),
    ],
    { done: { seq: 10, at: BASE_TIME, summary: "Done" } },
  );

  expect(hasActiveSwarmWork(working)).toBe(true);
  expect(hasActiveSwarmWork(starting)).toBe(true);
  expect(hasActiveSwarmWork(waiting)).toBe(false);
  expect(hasActiveSwarmWork(finished)).toBe(false);
  expect(hasActiveSwarmWork(undefined)).toBe(false);

  expect([
    ...activeSwarmTaskIds([
      { ...working, taskId: "t-work" },
      { ...starting, taskId: "t-start" },
      { ...waiting, taskId: "t-wait" },
      { ...finished, taskId: "t-done" },
      working,
    ]),
  ]).toEqual(["t-work", "t-start"]);

  const bothCopy = swarmAlertCopy(2, 3);
  expect(bothCopy.body).toContain("2");
  expect(bothCopy.body).toContain("3");
  expect(swarmAlertCopy(1, 0).body).toContain("1");
  expect(swarmAlertCopy(0, 2).body).toContain("2");
});

test("upsertSwarmWorkerTab deduplicates by conversationId and refreshes memberName", () => {
  const first = upsertSwarmWorkerTab([], {
    taskId: "t-1",
    conversationId: "conv-api",
    memberName: "api",
  });
  expect(first.existed).toBe(false);
  expect(first.activeId).toBe(swarmWorkerTabId("conv-api"));
  expect(first.tabs).toHaveLength(1);

  const second = upsertSwarmWorkerTab(first.tabs, {
    taskId: "t-1",
    conversationId: "conv-api",
    memberName: "api-v2",
  });
  expect(second.existed).toBe(true);
  expect(second.tabs).toHaveLength(1);
  const tab = expectPresent(second.tabs[0]);
  expect(tab.kind === "swarmWorker" ? tab.memberName : "").toBe("api-v2");
});

test("needsYou carries draft executionMode, worker decision conversationId, and active Task Swarm ask/stall alerts", () => {
  const project: ProjectView = {
    id: "p-site",
    machineId: "m1",
    path: "/workspace/site",
    display: "~/workspace/site",
    name: "site",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
  };
  const leaderChat: ConversationSummary = {
    id: "conv-leader",
    projectId: "p-site",
    kind: "group",
    name: "Leader",
    archived: false,
    stewardId: "ada",
    participants: [],
    lastSeq: 1,
    readSeq: 1,
    unread: 0,
    preview: "",
    lastMessageAt: BASE_TIME,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
  };
  const activeTask = makeTask("t-swarm", 12, "Auth overhaul");
  const doneTask = makeTask("t-done", 13, "Finished work", { status: "done" });
  const workerAsk: InteractionView = {
    id: "q-worker",
    sessionId: "s-worker",
    questionId: "ask-1",
    taskId: "t-swarm",
    agentId: "bo",
    conversationId: "conv-api",
    replyId: "msg-reply-9",
    prompt: "Keep legacy cookie fallback?",
    options: ["Yes", "No"],
    multi: false,
    status: "pending",
    answer: null,
    revision: 1,
    createdAt: BASE_TIME + 1000,
    updatedAt: BASE_TIME + 1000,
  };
  const activeSwarm = makeSummary(
    "sw-active",
    "Auth overhaul",
    "conv-coord",
    [makeSummaryMember("coordinator", "conv-coord")],
    { taskId: "t-swarm", asks: [4, 7], stalls: 1, updatedAt: BASE_TIME + 3000 },
  );
  const doneSwarm = makeSummary(
    "sw-finished",
    "Done swarm",
    "conv-coord-2",
    [makeSummaryMember("coordinator", "conv-coord-2")],
    {
      taskId: "t-swarm",
      asks: [9],
      done: { seq: 10, at: BASE_TIME + 4000, summary: "Done" },
    },
  );
  const doneTaskSwarm = makeSummary(
    "sw-done-task",
    "Done task swarm",
    "conv-coord-3",
    [],
    { taskId: "t-done", stalls: 2 },
  );
  const nonTaskSwarm = makeSummary("sw-legacy", "Legacy", "conv-legacy", [], {
    asks: [2],
  });

  const adaAgent: AgentView = {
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
    homeProjectId: "p-site",
    status: "idle",
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
  };

  function makeTestHost(swarmsEnabled: boolean): ReturnType<typeof createHost> {
    const host = createHost({
      openSocket: (_address, events) => {
        events.open();
        events.message(
          JSON.stringify({
            type: "hello",
            protocolVersion: PROTOCOL_VERSION,
            mounted: [],
            ops: [
              makeWireOp("inbox", "answer"),
              makeWireOp("tasks", "confirmDraft"),
              makeWireOp("tasks", "discardDraft"),
              ...(swarmsEnabled ? [makeWireOp("swarms", "get")] : []),
            ],
            state: {
              agents: { sections: { list: [adaAgent] }, revisions: {} },
              projects: { sections: { list: [project] }, revisions: {} },
              tasks: {
                sections: { list: [activeTask, doneTask] },
                revisions: {},
              },
              conversations: {
                sections: { list: [leaderChat] },
                revisions: {},
              },
              inbox: {
                sections: {
                  list: [workerAsk],
                  items: [
                    {
                      id: "draft:m-1",
                      taskId: null,
                      kind: "draft",
                      unread: true,
                      archived: false,
                      snoozeUntil: null,
                      held: 0,
                      woke: null,
                      title: "Refactor billing",
                      number: null,
                      detail: "",
                      status: null,
                      actorAgentId: "ada",
                      conversationId: "conv-leader",
                      messageId: "m-1",
                      at: BASE_TIME + 2000,
                      draft: {
                        title: "Refactor billing",
                        description: "Split billing pipeline across workers",
                        executionMode: "swarm",
                      },
                    },
                  ],
                },
                revisions: {},
              },
              ...(swarmsEnabled
                ? {
                    swarms: {
                      sections: {
                        list: [
                          activeSwarm,
                          doneSwarm,
                          doneTaskSwarm,
                          nonTaskSwarm,
                        ],
                      },
                      revisions: {},
                    },
                  }
                : {}),
            },
          }),
        );
        return { close: () => {}, send: () => {} };
      },
    });
    host.start({ origin: "http://needs-you-test.invalid" });
    return host;
  }

  const hostWithSwarms = makeTestHost(true);
  const withSwarms = needsYou(hostWithSwarms, BASE_TIME + 5000);
  const swarmItem = withSwarms.actions.find((item) => item.kind === "swarm");
  expect(swarmItem).toBeDefined();
  if (swarmItem?.kind === "swarm") {
    expect(swarmItem.swarmId).toBe("sw-active");
    expect(swarmItem.taskId).toBe("t-swarm");
    expect(swarmItem.asks).toBe(2);
    expect(swarmItem.stalls).toBe(1);
    expect(swarmItem.origin).toBe("site · #12 Auth overhaul");
  }
  const draftItem = withSwarms.actions.find((item) => item.kind === "draft");
  expect(
    draftItem?.kind === "draft" ? draftItem.executionMode : undefined,
  ).toBe("swarm");
  const decisionItem = withSwarms.actions.find(
    (item) => item.kind === "decision",
  );
  expect(decisionItem?.conversationId).toBe("conv-api");
  expect(decisionItem?.messageId).toBe("msg-reply-9");
  hostWithSwarms.start(null);

  const hostWithoutSwarms = makeTestHost(false);
  const withoutSwarms = needsYou(hostWithoutSwarms, BASE_TIME + 5000);
  expect(withoutSwarms.actions.some((item) => item.kind === "swarm")).toBe(
    false,
  );
  hostWithoutSwarms.start(null);
});

test("swarmAttentionItems and detectSwarmAttentionAlerts dedupe by maxAskSeq/stalls, suppress active task, filter archived projects, and combine simultaneous ask+stall copy", () => {
  const activeProject: ProjectView = {
    id: "p-site",
    machineId: "m1",
    path: "/workspace/site",
    display: "~/workspace/site",
    name: "site",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
  };
  const archivedProject: ProjectView = {
    ...activeProject,
    id: "p-archived",
    name: "archived-site",
    archived: true,
  };
  const projects = [activeProject, archivedProject];

  const t1 = makeTask("t-1", 1, "Auth");
  const t2 = makeTask("t-2", 2, "Billing");
  const tDone = makeTask("t-done", 3, "Done", { status: "done" });
  const tArchivedProj = makeTask("t-arch", 4, "Old repo", {
    projectId: "p-archived",
  });

  const s1 = makeSummary("sw-1", "Auth", "c-1", [], {
    taskId: "t-1",
    asks: [5],
    stalls: 0,
    updatedAt: BASE_TIME + 1000,
  });
  const s2 = makeSummary("sw-2", "Billing", "c-2", [], {
    taskId: "t-2",
    asks: [],
    stalls: 1,
    updatedAt: BASE_TIME + 2000,
  });
  const sDone = makeSummary("sw-3", "Done", "c-3", [], {
    taskId: "t-done",
    asks: [8],
  });
  const sArchivedProj = makeSummary("sw-arch", "Old repo", "c-4", [], {
    taskId: "t-arch",
    asks: [3],
    stalls: 1,
    updatedAt: BASE_TIME + 2500,
  });

  // Island projection excludes activeTaskId ("t-1"), finished tasks ("t-done"), and archived-project tasks ("t-arch").
  const islandRows = swarmAttentionItems(
    [s1, s2, sDone, sArchivedProj],
    [t1, t2, tDone, tArchivedProj],
    "t-1",
    projects,
  );
  expect(islandRows.map((row) => [row.taskId, row.kind])).toEqual([
    ["t-2", "blocked"],
  ]);

  const seenAskSeq = new Map<string, number>();
  const seenStalls = new Map<string, number>();

  // First alert fires for non-active tasks in active projects; archived-project task is excluded.
  const first = detectSwarmAttentionAlerts({
    swarms: [s1, s2, sDone, sArchivedProj],
    tasks: [t1, t2, tDone, tArchivedProj],
    projects,
    tasksLoaded: true,
    appActive: true,
    activeTaskId: "t-other",
    seenAskSeq,
    seenStalls,
  });
  expect(first.map((alert) => alert.swarmId)).toEqual(["sw-1", "sw-2"]);

  // Identical snapshot produces zero duplicate alerts.
  const repeat = detectSwarmAttentionAlerts({
    swarms: [s1, s2, sDone, sArchivedProj],
    tasks: [t1, t2, tDone, tArchivedProj],
    projects,
    tasksLoaded: true,
    appActive: true,
    activeTaskId: "t-other",
    seenAskSeq,
    seenStalls,
  });
  expect(repeat).toEqual([]);

  // New ask while user IS viewing t-1 is suppressed, yet watermark advances so leaving t-1 does not replay it.
  const s1Next = { ...s1, asks: [5, 9] };
  const whileViewing = detectSwarmAttentionAlerts({
    swarms: [s1Next, s2],
    tasks: [t1, t2],
    projects,
    tasksLoaded: true,
    appActive: true,
    activeTaskId: "t-1",
    seenAskSeq,
    seenStalls,
  });
  expect(whileViewing).toEqual([]);

  const afterLeaving = detectSwarmAttentionAlerts({
    swarms: [s1Next, s2],
    tasks: [t1, t2],
    projects,
    tasksLoaded: true,
    appActive: true,
    activeTaskId: "t-other",
    seenAskSeq,
    seenStalls,
  });
  expect(afterLeaving).toEqual([]);

  // App backgrounded alerts even if activeTaskId matches t-1; simultaneous new ask + new stall combines both in body.
  const s1Background = { ...s1Next, asks: [5, 9, 12], stalls: 2 };
  const backgroundAlert = detectSwarmAttentionAlerts({
    swarms: [s1Background, s2],
    tasks: [t1, t2],
    projects,
    tasksLoaded: true,
    appActive: false,
    activeTaskId: "t-1",
    seenAskSeq,
    seenStalls,
  });
  expect(backgroundAlert.map((alert) => alert.swarmId)).toEqual(["sw-1"]);
  expect(backgroundAlert[0]?.body).toBe(swarmAlertCopy(3, 2).body);
});

test("buildMemberTree orders coordinator first, nested helpers recursively, handles cycles, and puts killed last", () => {
  const rows = buildMemberTree({
    members: [
      makeMember("killed-early", { state: "killed" }),
      makeMember("api", { parent: "coordinator" }),
      makeMember("coordinator", { role: "coordinator", parent: null }),
      makeMember("api-sub", { parent: "api" }),
      makeMember("api-leaf", { parent: "api-sub" }),
      makeMember("orphan-live", { parent: "killed-early" }),
      makeMember("loop-a", { parent: "loop-b" }),
      makeMember("loop-b", { parent: "loop-a" }),
    ],
  });

  expect(rows.map((row) => [row.member.name, row.depth])).toEqual([
    ["coordinator", 0],
    ["api", 1],
    ["api-sub", 2],
    ["api-leaf", 3],
    ["orphan-live", 0],
    ["loop-a", 1],
    ["loop-b", 2],
    ["killed-early", 0],
  ]);
});

test("buildOverviewSections matches direct names and numbered groups and falls back to Other or Tasks", () => {
  const members: SwarmMemberView[] = [
    makeMember("coordinator", { role: "coordinator", parent: null }),
    makeMember("api"),
    makeMember("shard-1", { group: "shard" }),
    makeMember("shard-2", { group: "shard" }),
    makeMember("verifier"),
    makeMember("dropped", { state: "killed" }),
  ];

  const withThreads = buildOverviewSections(
    {
      members,
      plan: {
        threads: [
          {
            id: "backend",
            title: "Backend",
            goal: "Ship endpoints",
            tasks: ["@API", "shard", "api"],
          },
          {
            id: "empty",
            title: "Empty thread",
            tasks: ["dropped", "missing"],
          },
        ],
      },
    },
    { tasks: "Tasks", other: "Other" },
  );

  expect(
    withThreads.map((section) => ({
      id: section.id,
      title: section.title,
      goal: section.goal,
      names: section.members.map((member) => member.name),
    })),
  ).toEqual([
    {
      id: "backend",
      title: "Backend",
      goal: "Ship endpoints",
      names: ["api", "shard-1", "shard-2"],
    },
    {
      id: "rest",
      title: "Other",
      goal: "",
      names: ["verifier"],
    },
  ]);

  const withoutPlan = buildOverviewSections(
    { members, plan: null },
    { tasks: "Tasks", other: "Other" },
  );
  expect(withoutPlan).toHaveLength(1);
  expect(withoutPlan[0]?.title).toBe("Tasks");
  expect(withoutPlan[0]?.members.map((member) => member.name)).toEqual([
    "api",
    "shard-1",
    "shard-2",
    "verifier",
  ]);
});

test("tokenizePostText parses mentions and refs while ignoring emails, paths, entities, and identifiers", () => {
  expect(
    tokenizePostText(
      "[done] @you please check @api_ and @#reviews with @all on #12.",
    ),
  ).toEqual([
    { kind: "mention", text: "@you", isYou: true },
    { kind: "text", text: " please check " },
    { kind: "mention", text: "@api", isYou: false },
    { kind: "text", text: "_ and " },
    { kind: "mention", text: "@#reviews", isYou: false },
    { kind: "text", text: " with " },
    { kind: "mention", text: "@all", isYou: false },
    { kind: "text", text: " on " },
    { kind: "ref", text: "#12", seq: 12 },
    { kind: "text", text: "." },
  ]);

  expect(
    tokenizePostText(
      "Ignore a@b.com /@path .@dot &#38; foo#1 ##2 #3bar and #0.",
    ),
  ).toEqual([
    {
      kind: "text",
      text: "Ignore a@b.com /@path .@dot &#38; foo#1 ##2 #3bar and #0.",
    },
  ]);

  expect(
    tokenizePostText("[stall] @coordinator stuck on #4", {
      stripKindTags: false,
    }),
  ).toEqual([
    { kind: "text", text: "[stall] " },
    { kind: "mention", text: "@coordinator", isYou: false },
    { kind: "text", text: " stuck on " },
    { kind: "ref", text: "#4", seq: 4 },
  ]);
});

test("tokenizePostText strips [done] and [stall] only once at the leading tag position", () => {
  expect(tokenizePostText("@coordinator [done] fixed [done] parsing")).toEqual([
    { kind: "mention", text: "@coordinator", isYou: false },
    { kind: "text", text: " fixed [done] parsing" },
  ]);

  expect(tokenizePostText("@coordinator [stall] check [stall] state")).toEqual([
    { kind: "mention", text: "@coordinator", isYou: false },
    { kind: "text", text: " check [stall] state" },
  ]);

  // Mid-sentence or code literals without a leading kind tag are never stripped.
  expect(tokenizePostText("Keep `[done]` and [stall] literals intact")).toEqual(
    [{ kind: "text", text: "Keep `[done]` and [stall] literals intact" }],
  );

  // Leading mentions with punctuation before the tag strip only the first marker.
  expect(
    tokenizePostText("@coordinator, @api: [DONE] closed [done] check"),
  ).toEqual([
    { kind: "mention", text: "@coordinator", isYou: false },
    { kind: "text", text: ", " },
    { kind: "mention", text: "@api", isYou: false },
    { kind: "text", text: ": closed [done] check" },
  ]);

  // Without whitespace between the mention and tag, preserve word separation after stripping.
  expect(tokenizePostText("@coordinator[done] landed [done]")).toEqual([
    { kind: "mention", text: "@coordinator", isYou: false },
    { kind: "text", text: " landed [done]" },
  ]);
});

test("formatRuntimeModel, isGroupedSwarmPost, and snapshot summary helpers work across edge cases", () => {
  expect(formatRuntimeModel("claude", "claude:claude-sonnet-4")).toBe(
    "claude · claude-sonnet-4",
  );
  expect(formatRuntimeModel("codex", null)).toBe("codex");
  expect(formatRuntimeModel("", "openai:gpt-5")).toBe("gpt-5");

  const p1 = makePost(1, "api", "Starting", { time: BASE_TIME });
  const p2 = makePost(2, "api", "Still going", { time: BASE_TIME + 30_000 });
  const p3 = makePost(3, "api", "Late post", { time: BASE_TIME + 180_000 });
  const p4 = makePost(4, "api", "Done", {
    time: BASE_TIME + 35_000,
    kind: "done",
  });
  const p5 = makePost(5, "api", "Other channel", {
    time: BASE_TIME + 35_000,
    channel: "design",
  });
  const p6 = makePost(6, "web", "Another author", { time: BASE_TIME + 35_000 });

  expect(isGroupedSwarmPost(undefined, p1)).toBe(false);
  expect(isGroupedSwarmPost(p1, p2)).toBe(true);
  expect(isGroupedSwarmPost(p1, p3)).toBe(false);
  expect(isGroupedSwarmPost(p1, p4)).toBe(false);
  expect(isGroupedSwarmPost(p1, p5)).toBe(false);
  expect(isGroupedSwarmPost(p1, p6)).toBe(false);

  const info = makeSummary("sw-1", "", "c-lead", []);
  expect(
    swarmDisplayTitle({
      swarm: {
        ...info,
        title: "  Explicit  ",
      },
      plan: { goal: { title: "Goal fallback" } },
    }),
  ).toBe("Explicit");
  expect(
    swarmDisplayTitle({
      swarm: info,
      plan: { goal: { title: "Goal fallback" } },
    }),
  ).toBe("Goal fallback");

  const members = [
    makeMember("coordinator", { role: "coordinator", state: "waiting" }),
    makeMember("a", { state: "blocked" }),
    makeMember("b", { state: "working" }),
    makeMember("c", { state: "killed" }),
  ];
  expect(swarmLiveWorkers(members).map((m) => m.name)).toEqual(["a", "b"]);
  expect(
    swarmNeedsYouCounts({
      swarm: { ...info, asks: [3, 9] },
      members,
    }),
  ).toEqual({ asks: 2, blocked: 1, total: 3 });
});

test("findSwarmForConversation prefers live participation over killed records and picks newest", () => {
  const olderLive = makeSummary(
    "sw-old",
    "Old",
    "c-coord-old",
    [makeSummaryMember("api", "c-api")],
    { createdAt: BASE_TIME + 100, updatedAt: BASE_TIME + 100 },
  );
  const newerLive = makeSummary(
    "sw-new",
    "New",
    "c-coord-new",
    [makeSummaryMember("api", "c-api")],
    { createdAt: BASE_TIME + 200, updatedAt: BASE_TIME + 200 },
  );
  const killedOnly = makeSummary(
    "sw-killed",
    "Killed",
    "c-coord-k",
    [
      makeSummaryMember("old", "c-old", {
        state: "killed",
        killed: true,
      }),
    ],
    { createdAt: BASE_TIME + 300, updatedAt: BASE_TIME + 300 },
  );

  expect(findSwarmForConversation([olderLive, newerLive], "")).toBeUndefined();
  expect(
    findSwarmForConversation([olderLive, newerLive, killedOnly], "c-api")?.id,
  ).toBe("sw-new");
  expect(findSwarmForConversation([olderLive, killedOnly], "c-old")?.id).toBe(
    "sw-killed",
  );
});

test("detectSwarmAttentionAlerts suppresses all alerts until tasksLoaded is true, then filters done/archived/archived-project tasks", () => {
  const activeProject: ProjectView = {
    id: "p-site",
    machineId: "m1",
    path: "/workspace/site",
    display: "~/workspace/site",
    name: "site",
    kind: "project",
    ownerAgentId: null,
    archived: false,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
  };
  const archivedProject: ProjectView = {
    ...activeProject,
    id: "p-archived",
    name: "archived-site",
    archived: true,
  };
  const projects = [activeProject, archivedProject];

  const tActive = makeTask("t-active", 11, "Active task");
  const tDone = makeTask("t-done", 12, "Done task", { status: "done" });
  const tArchived = makeTask("t-archived", 13, "Archived task", {
    archivedAt: BASE_TIME,
  });
  const tArchivedProj = makeTask("t-arch-proj", 14, "Archived project task", {
    projectId: "p-archived",
  });

  const sActive = makeSummary("sw-active", "Active", "c-1", [], {
    taskId: "t-active",
    asks: [4],
    stalls: 1,
  });
  const sDone = makeSummary("sw-done", "Done", "c-2", [], {
    taskId: "t-done",
    asks: [5],
    stalls: 2,
  });
  const sArchived = makeSummary("sw-archived", "Archived", "c-3", [], {
    taskId: "t-archived",
    asks: [6],
  });
  const sArchivedProj = makeSummary(
    "sw-arch-proj",
    "Archived proj",
    "c-4",
    [],
    {
      taskId: "t-arch-proj",
      stalls: 1,
    },
  );

  const seenAskSeq = new Map<string, number>();
  const seenStalls = new Map<string, number>();

  // Startup race: `swarms` arrived before `tasks` (`tasksLoaded: false`).
  // Must emit zero alerts AND leave watermarks untouched so active tasks still alert once `tasks` loads.
  const beforeTasks = detectSwarmAttentionAlerts({
    swarms: [sActive, sDone, sArchived, sArchivedProj],
    tasks: [],
    projects,
    tasksLoaded: false,
    appActive: false,
    seenAskSeq,
    seenStalls,
  });
  expect(beforeTasks).toEqual([]);
  expect(seenAskSeq.size).toBe(0);
  expect(seenStalls.size).toBe(0);

  // Once `tasks` arrives (`tasksLoaded: true`), ONLY the alertable active task emits an alert.
  const afterTasks = detectSwarmAttentionAlerts({
    swarms: [sActive, sDone, sArchived, sArchivedProj],
    tasks: [tActive, tDone, tArchived, tArchivedProj],
    projects,
    tasksLoaded: true,
    appActive: false,
    seenAskSeq,
    seenStalls,
  });
  expect(afterTasks).toEqual([
    {
      swarmId: "sw-active",
      taskId: "t-active",
      title: "#11 Active task",
      body: swarmAlertCopy(1, 1).body,
    },
  ]);

  // Repeated snapshot with updated watermarks emits nothing.
  expect(
    detectSwarmAttentionAlerts({
      swarms: [sActive, sDone, sArchived, sArchivedProj],
      tasks: [tActive, tDone, tArchived, tArchivedProj],
      projects,
      tasksLoaded: true,
      appActive: false,
      seenAskSeq,
      seenStalls,
    }),
  ).toEqual([]);
});

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test("createBoardScrollMachine follows tall content growth without newestSeq change, unpins immediately on upward scroll, and handles #ref jumps", async () => {
  const scrollEndCalls: boolean[] = [];
  const scrollToCalls: number[] = [];
  const target: BoardScrollTarget = {
    scrollToEnd: (opts) => {
      scrollEndCalls.push(opts?.animated === true);
    },
    scrollTo: (opts) => {
      scrollToCalls.push(opts.y ?? 0);
    },
  };

  const machine = createBoardScrollMachine({
    slack: 48,
    jumpInset: 16,
    jumpSettleMs: 50,
  });
  machine.attach(target);
  machine.onViewportLayout(500);
  machine.notifyPostsChanged(75);
  machine.onContentLayout(20, 800);
  await flushMicrotasks();

  expect(machine.mode()).toBe("pinned");
  expect(scrollEndCalls).toEqual([false]);

  // Tall-post reflow / "Show more" growth with SAME newestSeq (75) must keep following bottom.
  machine.onContentLayout(20, 1080);
  await flushMicrotasks();
  expect(scrollEndCalls).toEqual([false, false]);

  // Simulate previous scrollToEnd landing short (distance = 180 > 48, never reached bottom slack)
  // AND then user scrolling UP: must unpin immediately (no stuck chasing flag).
  machine.onScroll({ offsetY: 400, contentHeight: 1080, viewportHeight: 500 });
  expect(machine.mode()).toBe("pinned");
  machine.onScroll({ offsetY: 340, contentHeight: 1080, viewportHeight: 500 });
  expect(machine.mode()).toBe("free");

  // While free, further content growth / new post arrival must NOT auto-scroll to end.
  machine.notifyPostsChanged(76);
  machine.onContentLayout(20, 1240);
  await flushMicrotasks();
  expect(scrollEndCalls).toEqual([false, false]);

  // Scrolling back down within bottom slack re-pins.
  machine.onScroll({ offsetY: 710, contentHeight: 1240, viewportHeight: 500 });
  expect(machine.mode()).toBe("pinned");

  // Content shrink and viewport expansion at bottom must NOT falsely unpin.
  machine.onScroll({ offsetY: 740, contentHeight: 1240, viewportHeight: 500 });
  machine.onScroll({ offsetY: 640, contentHeight: 1140, viewportHeight: 500 });
  expect(machine.mode()).toBe("pinned");
  machine.onScroll({ offsetY: 580, contentHeight: 1140, viewportHeight: 560 });
  expect(machine.mode()).toBe("pinned");
  // Real upward scroll after viewport expansion DOES unpin immediately.
  machine.onScroll({ offsetY: 520, contentHeight: 1140, viewportHeight: 560 });
  expect(machine.mode()).toBe("free");

  // Cross-channel `#ref` jump: stays in `jumping` across channel reset, scrolls to post offset, settles into `free`.
  machine.jumpToSeq(50, false);
  expect(machine.mode()).toBe("jumping");
  machine.onChannelChange();
  expect(machine.mode()).toBe("jumping");
  machine.onContentLayout(20, 1200);
  machine.onPostLayout(50, 100);
  expect(scrollToCalls).toEqual([104]);
  // Intermediate scroll event near bottom during jump animation does NOT re-pin.
  machine.onScroll({ offsetY: 690, contentHeight: 1200, viewportHeight: 500 });
  expect(machine.mode()).toBe("jumping");
  machine.onScrollEnd();
  expect(machine.mode()).toBe("free");

  // Normal channel switch resets back to `pinned`.
  machine.onChannelChange();
  expect(machine.mode()).toBe("pinned");
  machine.dispose();
});
