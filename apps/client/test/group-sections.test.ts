import type {
  BoardTaskView,
  CaptainOperationView,
  ConversationSummary,
  InteractionView,
  MemberStatus,
  ProjectView,
} from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import {
  groupAttention,
  memberWorking,
  openReplies,
  sectionGroups,
  shownWhenFolded,
} from "../src/navigation/group-sections";
import { chatFolders } from "../src/navigation/project-tree";

// The sidebar's groups: those with a member at work (or a task still running) under working,
// and everyone else in one list in the chosen order. A question or a task to check does not
// lift a group. What the host already says is the inbox, the tasks, Captain's operations, and
// each member's status.

const now = 1_700_000_000_000;

function group(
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
    lastSeq: 0,
    readSeq: 0,
    unread: 0,
    preview: "",
    lastMessageAt: now,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

const member = (agentId: string, status: MemberStatus) => ({
  agentId,
  sessionId: null,
  lastSeq: 0,
  status,
});

function question(
  id: string,
  conversationId: string | null,
  createdAt: number,
  status: InteractionView["status"] = "pending",
): InteractionView {
  return {
    id,
    sessionId: `s-${id}`,
    questionId: id,
    agentId: "ada",
    conversationId,
    replyId: null,
    prompt: id,
    options: ["Yes", "No"],
    multi: false,
    status,
    answer: null,
    revision: 1,
    createdAt,
    updatedAt: createdAt,
  };
}

function task(
  id: string,
  conversationId: string | null,
  extra: Partial<BoardTaskView> = {},
): BoardTaskView {
  return {
    id,
    number: Number(id.slice(1)),
    title: id,
    status: "todo",
    createdBy: { kind: "agent", agentId: "ada" },
    assigneeAgentId: "ada",
    conversationId,
    runStatus: null,
    comments: 0,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

function proposal(
  id: string,
  originConversationId: unknown,
  extra: Partial<CaptainOperationView> = {},
): CaptainOperationView {
  return {
    id,
    kind: "create_task",
    actorAgentId: "captain",
    requiresApproval: true,
    status: "pending",
    payload: { originConversationId },
    result: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

const names = (groups: ConversationSummary[]) => groups.map((one) => one.name);
const none = new Map();
const mode = ["recent", "az", "manual"] as const;

test("a member at work stands under working; a question does not lift the rest", () => {
  const asking = group("asking", "Asking", {
    lastMessageAt: now - 90_000,
    updatedAt: now - 90_000,
  });
  const running = group("running", "Running", {
    participants: [member("ada", "working")],
    lastMessageAt: now - 30_000,
    updatedAt: now - 30_000,
  });
  const quiet = group("quiet", "Quiet");
  const attention = groupAttention(
    [question("q1", "asking", now + 60_000)],
    [],
  );
  const sections = sectionGroups(
    [quiet, running, asking],
    "recent",
    [],
    attention,
  );
  expect(names(sections.working)).toEqual(["Running"]);
  // Quiet spoke last. Asking's question is newer than that word, and still does not lead.
  expect(names(sections.rest)).toEqual(["Quiet", "Asking"]);
});

test("what waits for the user is read from the inbox, the tasks and Captain's operations", () => {
  const attention = groupAttention(
    [
      question("q1", "a", now - 1000),
      question("q2", "a", now - 5000),
      // Answered ones wait for nobody, and one of a bare session is no group's.
      question("q3", "a", now, "answered"),
      question("q4", null, now),
    ],
    [
      task("t1", "b", { status: "in_review", updatedAt: now - 2000 }),
      // A blocked task waits for a decision only on a dependency that was cancelled.
      task("t2", "b", {
        status: "blocked",
        updatedAt: now - 3000,
        waitingOn: [
          {
            taskId: "t9",
            number: 9,
            title: "gone",
            status: "cancelled",
            state: "cancelled",
            via: null,
          },
        ],
      }),
      task("t2b", "b2", { status: "blocked", updatedAt: now - 3000 }),
      task("t3", "c", {
        status: "in_progress",
        runStatus: "running",
        runStartedAt: now - 4000,
      }),
      task("t4", "d", { status: "done", runStatus: "completed" }),
      task("t5", null, { status: "in_review" }),
    ],
    [
      proposal("op1", "a"),
      proposal("op2", "a", { status: "approved" }),
      proposal("op3", "e", { requiresApproval: false }),
      proposal("op4", undefined),
    ],
  );
  expect(attention.get("a")).toEqual({
    asks: { count: 3, newest: now },
  });
  expect(attention.get("b")).toEqual({
    reviews: { count: 2, newest: now - 2000 },
  });
  expect(attention.has("b2")).toBe(false);
  expect(attention.get("c")).toEqual({
    lastRunAt: now - 4000,
    runs: { count: 1, newest: now - 4000 },
  });
  expect(attention.has("d")).toBe(false);
  expect(attention.has("e")).toBe(false);
  expect(attention.has("f")).toBe(false);
});

test("a question and a task to check stay in the list, in the chosen order", () => {
  const said = (ago: number) => ({
    lastMessageAt: now - ago,
    updatedAt: now - ago,
  });
  const asked = group("asked", "Asked", said(50_000));
  const askedLater = group("asked-later", "Asked later", said(10_000));
  const review = group("review", "Review", said(40_000));
  const reviewLater = group("review-later", "Review later", said(20_000));
  const attention = groupAttention(
    [
      // Newest question sits on the group that spoke longest ago.
      question("q1", "asked", now),
      question("q2", "asked-later", now - 10_000),
    ],
    [
      task("t1", "review", { status: "in_review", updatedAt: now - 40_000 }),
      task("t2", "review-later", {
        status: "in_review",
        updatedAt: now - 20_000,
      }),
    ],
  );
  const sections = sectionGroups(
    [review, askedLater, reviewLater, asked],
    "recent",
    [],
    attention,
  );
  expect(names(sections.working)).toEqual([]);
  expect(names(sections.rest)).toEqual([
    "Asked later",
    "Review later",
    "Review",
    "Asked",
  ]);
});

test("a member at work puts the group under working even while another waits", () => {
  const both = group("both", "Both", {
    participants: [member("ada", "working"), member("bo", "waiting_for_input")],
  });
  const sections = sectionGroups([both], "recent", [], none);
  expect(names(sections.working)).toEqual(["Both"]);
  expect(names(sections.rest)).toEqual([]);
});

test("a member waiting for the user stays in the list, and does not lead it", () => {
  const waiting = group("alpha", "Alpha", {
    participants: [member("ada", "waiting_for_input")],
    lastMessageAt: now - 60_000,
    updatedAt: now - 60_000,
  });
  const asked = group("zebra", "Zebra");
  // The question is older than Alpha's last word. Recent order still follows the last word,
  // which puts Zebra first, not the name and not the wait.
  const sections = sectionGroups(
    [waiting, asked],
    "recent",
    [],
    groupAttention([question("q1", "zebra", now - 120_000)], []),
  );
  expect(names(sections.working)).toEqual([]);
  expect(names(sections.rest)).toEqual(["Zebra", "Alpha"]);
});

test("in the working section the one that last said something is first", () => {
  const older = group("older", "Older", {
    participants: [member("ada", "working")],
    lastMessageAt: now - 60_000,
    updatedAt: now - 60_000,
  });
  const newer = group("newer", "Newer", {
    participants: [member("ada", "queued")],
  });
  const byRun = group("by-run", "By run", {
    lastMessageAt: now - 120_000,
    updatedAt: now - 120_000,
  });
  const attention = groupAttention(
    [],
    [
      task("t1", "by-run", {
        status: "in_progress",
        runStatus: "starting",
        runStartedAt: now - 30_000,
      }),
    ],
  );
  const sections = sectionGroups(
    [older, byRun, newer],
    "recent",
    [],
    attention,
  );
  expect(names(sections.working)).toEqual(["Newer", "By run", "Older"]);
  // The sort mode does not rearrange who is at work.
  expect(
    names(sectionGroups([older, byRun, newer], "az", [], attention).working),
  ).toEqual(["Newer", "By run", "Older"]);
  // A stopping reply is still at work; an idle member is not.
  const stopping = group("stopping", "Stopping", {
    participants: [member("ada", "stopping"), member("bo", "idle")],
  });
  const idle = group("idle", "Idle", { participants: [member("ada", "idle")] });
  const next = sectionGroups([stopping, idle], "recent", [], none);
  expect(names(next.working)).toEqual(["Stopping"]);
  expect(names(next.rest)).toEqual(["Idle"]);
});

test("a task still running keeps the group under working, ahead of one that only waits", () => {
  const running = group("running", "Running", { lastMessageAt: now - 80_000 });
  const asking = group("asking", "Asking");
  const attention = groupAttention(
    [question("q1", "running", now), question("q2", "asking", now)],
    [
      task("t1", "running", {
        status: "in_progress",
        runStatus: "running",
        runStartedAt: now - 5000,
      }),
    ],
  );
  const sections = sectionGroups([asking, running], "recent", [], attention);
  expect(names(sections.working)).toEqual(["Running"]);
  expect(names(sections.rest)).toEqual(["Asking"]);
});

test("the untitled list reads in the chosen order", () => {
  const said = (minutesAgo: number) => ({
    lastMessageAt: now - minutesAgo * 60_000,
    updatedAt: now - minutesAgo * 60_000,
  });
  const launch = group("launch", "Launch", said(0));
  const pricing = group("pricing", "Pricing page", said(1));
  const docs = group("docs", "docs", said(2));
  const groups = [launch, pricing, docs];
  expect(names(sectionGroups(groups, "recent", [], none).rest)).toEqual([
    "Launch",
    "Pricing page",
    "docs",
  ]);
  expect(names(sectionGroups(groups, "az", [], none).rest)).toEqual([
    "docs",
    "Launch",
    "Pricing page",
  ]);
  expect(
    names(sectionGroups(groups, "manual", ["docs", "launch"], none).rest),
  ).toEqual(["docs", "Launch", "Pricing page"]);
  // A working group keeps the place its id has in the arrangement, and is not in the list.
  const busy = group("busy", "Busy", {
    participants: [member("ada", "working")],
  });
  const held = sectionGroups(
    [busy, launch, docs],
    "manual",
    ["docs", "busy", "launch"],
    none,
  );
  expect(names(held.working)).toEqual(["Busy"]);
  expect(names(held.rest)).toEqual(["docs", "Launch"]);
});

test("a member's status is read apart: a reply waiting for the user is open, not at work", () => {
  for (const status of [
    "queued",
    "working",
    "waiting_for_input",
    "stopping",
  ] as const) {
    expect(
      openReplies(group("g", "G", { participants: [member("ada", status)] })),
    ).toBe(1);
  }
  expect(
    openReplies(group("g", "G", { participants: [member("ada", "idle")] })),
  ).toBe(0);
  for (const status of ["queued", "working", "stopping"] as const) {
    expect(memberWorking(status)).toBe(true);
  }
  expect(memberWorking("waiting_for_input")).toBe(false);
  expect(memberWorking("idle")).toBe(false);
});

test("a folded section shows what is unread and the group that is open", () => {
  const read = group("read", "Read");
  const unread = group("unread", "Unread", { unread: 2 });
  expect(shownWhenFolded(read, "read")).toBe(true);
  expect(shownWhenFolded(read, "other")).toBe(false);
  expect(shownWhenFolded(unread, "other")).toBe(true);
});

test("every mode leaves a quiet group in the list, and not under working", () => {
  const alone = group("alone", "Alone");
  for (const sort of mode) {
    const sections = sectionGroups([alone], sort, ["alone"], none);
    expect(names(sections.working)).toEqual([]);
    expect(names(sections.rest)).toEqual(["Alone"]);
  }
});

const project = (
  id: string,
  name: string,
  extra: Partial<ProjectView> = {},
): ProjectView => ({
  id,
  name,
  machineId: "m-local",
  path: `/workspace/${name}`,
  display: `~/workspace/${name}`,
  kind: "project",
  ownerAgentId: null,
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

test("on a host whose project row is the main chat, a project with no chat is a folder of its own", () => {
  // "site" has a chat; "api" and "lab" have none yet, and are listed for it; "gone" is archived.
  const site = project("p-site", "site", { updatedAt: 1 });
  const api = project("p-api", "api", { updatedAt: 5 });
  const lab = project("p-lab", "lab", { updatedAt: 9 });
  const gone = project("p-gone", "gone", { archived: true, updatedAt: 99 });
  const projects = new Map(
    [site, api, lab, gone].map((one) => [one.id, one] as const),
  );
  const quiet = [site, api, lab, gone];
  const chats = [group("main", "site main", { projectId: "p-site" })];
  const ids = (sort: "recent" | "manual" | "az", order: string[] = []) =>
    chatFolders(chats, projects, sort, order, "Free", "?", quiet).projects.map(
      (folder) => folder.id,
    );
  // Without them (an older host, or a caller that passes none): only what has a chat.
  expect(
    chatFolders(chats, projects, "recent", [], "Free", "?").projects.map(
      (one) => one.id,
    ),
  ).toEqual(["p-site"]);
  // Recent: the folders with chats in the order of their newest chat, then the quiet ones, the
  // last touched first. An archived project is not listed.
  expect(ids("recent")).toEqual(["p-site", "p-lab", "p-api"]);
  // Manual: as arranged, the rest after them by name; A to Z: every folder by name.
  expect(ids("manual", ["p-lab"])).toEqual(["p-lab", "p-api", "p-site"]);
  expect(ids("az")).toEqual(["p-api", "p-lab", "p-site"]);
  // A project that already has a chat is not listed twice.
  const folders = chatFolders(
    chats,
    projects,
    "az",
    [],
    "Free",
    "?",
    quiet,
  ).projects;
  expect(
    folders.find((one) => one.id === "p-site")?.chats.map((one) => one.id),
  ).toEqual(["main"]);
  expect(folders.find((one) => one.id === "p-api")?.chats).toEqual([]);
  expect(folders.find((one) => one.id === "p-api")?.project).toBe(api);
});

test("recent projects use the newest message or task event, breaking ties by project name and id", () => {
  const rows = [
    project("z", "Zulu"),
    project("b", "Alpha"),
    project("a", "Alpha"),
    project("empty", "Empty", { lastActivityAt: now + 20 }),
    project("quiet", "Quiet", { updatedAt: now + 30 }),
  ];
  const projects = new Map(rows.map((p) => [p.id, p] as const));
  const chats = [
    group("draft", "Draft", {
      projectId: "quiet",
      lastMessageAt: null,
      updatedAt: now + 50,
    }),
    group("old", "Old", {
      projectId: "z",
      lastMessageAt: now - 1,
      updatedAt: now + 10,
    }),
    group("new", "New", { projectId: "z" }),
    group("free", "Free", { projectId: "", lastMessageAt: now + 60 }),
  ];
  const tasks = [
    task("t1", "leader", {
      projectId: "a",
      status: "done",
      updatedAt: now + 40,
      lastActivityAt: now,
    }),
    task("t2", "leader", {
      projectId: "b",
      runStatus: "running",
      runStartedAt: now,
    }),
    task("t3", "leader", {
      projectId: "empty",
      archivedAt: now + 10,
      updatedAt: now + 10,
    }),
  ];
  const ids = (work: BoardTaskView[]) =>
    chatFolders(
      chats,
      projects,
      "recent",
      [],
      "Free",
      "?",
      rows,
      work,
    ).projects.map((folder) => folder.id);
  expect(ids(tasks)).toEqual(["a", "b", "z", "empty", "quiet"]);
  expect(
    ids([
      ...tasks,
      task("t4", null, { projectId: "quiet", runStartedAt: now + 1 }),
    ]),
  ).toEqual(["quiet", "a", "b", "z", "empty"]);
  expect(
    ids([
      ...tasks,
      task("t5", "leader", {
        projectId: "z",
        status: "done",
        lastActivityAt: now + 2,
      }),
    ]),
  ).toEqual(["z", "a", "b", "empty", "quiet"]);
});

test("chats marked type free stay in the Free chats folder even before their agent_home project arrives", () => {
  const freeChat = group("free-1", "Ada", {
    projectId: "home-ada",
    type: "free",
  });
  const folders = chatFolders(
    [freeChat],
    new Map(),
    "recent",
    [],
    "Free chats",
    "Unavailable project",
  );
  expect(folders.projects).toEqual([]);
  expect(folders.free).toEqual({
    id: "",
    name: "Free chats",
    chats: [freeChat],
  });
});

test("groupAttention keeps questions on later tasks quiet while still surfacing active runs", () => {
  const parked = task("t9", "g1", { status: "later", runStatus: "running" });
  const parkedAsk: InteractionView = {
    ...question("q9", "g1", now + 10),
    taskId: "t9",
  };
  const info = groupAttention([parkedAsk], [parked]);
  expect(info.get("g1")?.asks).toBeUndefined();
  expect(info.get("g1")?.reviews).toBeUndefined();
  expect(info.get("g1")?.runs?.count).toBe(1);
});
