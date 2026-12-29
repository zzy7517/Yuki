import type {
  ConversationSummary,
  SwarmMemberView,
  SwarmPostView,
  SwarmSummaryMemberView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { expectPresent } from "../../../test/expect-present";
import {
  buildMemberTree,
  buildOverviewSections,
  buildSwarmNesting,
  formatRuntimeModel,
  isGroupedSwarmPost,
  matchesSwarmQuery,
  swarmDisplayTitle,
  swarmLiveWorkers,
  swarmNeedsYouCounts,
  tokenizePostText,
} from "../src/services/swarms";

const BASE_TIME = 1_770_000_000_000;

function makeChat(
  id: string,
  name: string,
  extra: Partial<ConversationSummary> = {},
): ConversationSummary {
  return {
    id,
    projectId: "p-site",
    kind: "group",
    name,
    archived: false,
    stewardId: null,
    participants: [],
    lastSeq: 1,
    readSeq: 1,
    unread: 0,
    preview: "",
    lastMessageAt: BASE_TIME,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...extra,
  };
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
      starting: 0,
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

test("buildSwarmNesting nests workers and multi-level helpers under coordinator", () => {
  const chats = [
    makeChat("c-lead", "Lead"),
    makeChat("c-api", "API"),
    makeChat("c-web", "Web"),
    makeChat("c-css", "CSS helper"),
    makeChat("c-solo", "Docs"),
  ];
  const swarm = makeSummary("sw-1", "Auth hardening", "c-lead", [
    makeSummaryMember("coordinator", "c-lead"),
    makeSummaryMember("api", "c-api", { state: "working" }),
    makeSummaryMember("web", "c-web", { state: "waiting" }),
    makeSummaryMember("web-css", "c-css", { parent: "web", state: "blocked" }),
  ]);

  const index = buildSwarmNesting([swarm], chats);
  expect([...index.nestedIds]).toEqual(["c-api", "c-web", "c-css"]);
  expect(index.nestedIds.has("c-lead")).toBe(false);
  expect(index.nestedIds.has("c-solo")).toBe(false);

  const children = expectPresent(index.childrenOf.get("c-lead"));
  expect(children.map((entry) => [entry.member.name, entry.depth])).toEqual([
    ["api", 1],
    ["web", 1],
    ["web-css", 2],
  ]);
  expect(index.swarmOfConversation.get("c-lead")?.id).toBe("sw-1");
  expect(index.swarmOfConversation.get("c-css")?.id).toBe("sw-1");
  expect(index.swarmOfConversation.get("c-solo")).toBeUndefined();
});

test("buildSwarmNesting leaves workers at top level when coordinator is archived or missing", () => {
  const visibleChats = [makeChat("c-api", "API"), makeChat("c-web", "Web")];
  const swarm = makeSummary("sw-orphan", "Orphaned swarm", "c-lead-archived", [
    makeSummaryMember("coordinator", "c-lead-archived"),
    makeSummaryMember("api", "c-api"),
    makeSummaryMember("web", "c-web"),
  ]);

  const index = buildSwarmNesting([swarm], visibleChats);
  expect(index.nestedIds.size).toBe(0);
  expect(index.childrenOf.size).toBe(0);
  expect(index.swarmOfConversation.get("c-api")?.id).toBe("sw-orphan");
});

test("buildSwarmNesting resolves multi-swarm conflicts by newest updatedAt and createdAt", () => {
  const chats = [
    makeChat("c-lead-old", "Old Lead"),
    makeChat("c-lead-new", "New Lead"),
    makeChat("c-shared", "Shared worker"),
  ];
  const olderCreatedNewerUpdated = makeSummary(
    "sw-a",
    "Active update",
    "c-lead-old",
    [
      makeSummaryMember("coordinator", "c-lead-old"),
      makeSummaryMember("worker", "c-shared"),
    ],
    { createdAt: BASE_TIME + 1000, updatedAt: BASE_TIME + 9000 },
  );
  const newerCreatedOlderUpdated = makeSummary(
    "sw-b",
    "Newer creation",
    "c-lead-new",
    [
      makeSummaryMember("coordinator", "c-lead-new"),
      makeSummaryMember("worker", "c-shared"),
    ],
    { createdAt: BASE_TIME + 5000, updatedAt: BASE_TIME + 6000 },
  );

  const index = buildSwarmNesting(
    [newerCreatedOlderUpdated, olderCreatedNewerUpdated],
    chats,
  );
  // Nesting ownership picks newest updatedAt (`sw-a`) with zero duplicate placement.
  expect(
    index.childrenOf.get("c-lead-old")?.map((c) => c.conversation.id),
  ).toEqual(["c-shared"]);
  expect(index.childrenOf.get("c-lead-new")).toBeUndefined();
  expect(index.nestedIds.has("c-shared")).toBe(true);
  // Active swarm membership (`swarmOfConversation`) matches Alma's newest createdAt rule (`sw-b`).
  expect(index.swarmOfConversation.get("c-shared")?.id).toBe("sw-b");
});

test("buildSwarmNesting breaks parent cycles and keeps unarchived killed workers nested", () => {
  const chats = [
    makeChat("c-lead", "Lead"),
    makeChat("c-a", "A"),
    makeChat("c-b", "B"),
    makeChat("c-killed", "Killed"),
  ];
  const swarm = makeSummary("sw-cycle", "Cycle guard", "c-lead", [
    makeSummaryMember("coordinator", "c-lead"),
    makeSummaryMember("a", "c-a", { parent: "b" }),
    makeSummaryMember("b", "c-b", { parent: "a" }),
    makeSummaryMember("old", "c-killed", { state: "killed", killed: true }),
    makeSummaryMember("gone", "c-gone-archived", {
      state: "killed",
      killed: true,
    }),
  ]);

  const index = buildSwarmNesting([swarm], chats);
  const children = expectPresent(index.childrenOf.get("c-lead"));
  expect(children.map((entry) => entry.member.name)).toEqual(["a", "b", "old"]);
  expect(index.nestedIds.has("c-a")).toBe(true);
  expect(index.nestedIds.has("c-b")).toBe(true);
  expect(index.nestedIds.has("c-killed")).toBe(true);
  expect(index.nestedIds.has("c-gone-archived")).toBe(false);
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

  const searchSwarm = makeSummary("sw-search", "Auth Hardening", "c-lead", [
    makeSummaryMember("coordinator", "c-lead"),
    makeSummaryMember("api-worker", "c-api"),
    makeSummaryMember("web-worker", "c-web"),
  ]);
  expect(matchesSwarmQuery(searchSwarm, "c-api", "hardening")).toBe(true);
  expect(matchesSwarmQuery(searchSwarm, "c-api", "api-w")).toBe(true);
  expect(matchesSwarmQuery(searchSwarm, "c-api", "web-w")).toBe(false);
  expect(matchesSwarmQuery(searchSwarm, "c-api", "")).toBe(false);
  expect(matchesSwarmQuery(undefined, "c-api", "auth")).toBe(false);
});
