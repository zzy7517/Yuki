import type { MessageView } from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { indexInserts } from "../src/pages/chat/insert-message";

const msg = (id: string, fields: Partial<MessageView> = {}): MessageView => ({
  id,
  conversationId: "c1",
  seq: 1,
  kind: "message",
  author: "user",
  agentId: null,
  text: "",
  thinking: "",
  status: "done",
  revision: 1,
  mentions: [],
  rootMessageId: null,
  replyToId: null,
  data: {},
  createdAt: 0,
  updatedAt: 0,
  ...fields,
});

const system = (id: string, data: Record<string, unknown>): MessageView =>
  msg(id, { author: "system", text: "notice", data });

test("a task draft decision row is not shown, other system rows are", () => {
  const { rows } = indexInserts([
    system("decided", { event: "task_draft_decided" }),
    system("steward", { event: "steward_changed" }),
    system("plain", {}),
  ]);
  expect(rows.map((row) => row.id)).toEqual(["steward", "plain"]);
});

test("user prompt folds data.into inserts and maps active reply recipients", () => {
  const u1 = msg("u1", { seq: 1, text: "hello" });
  const r1 = msg("r1", {
    seq: 2,
    author: "agent",
    agentId: "Ada",
    status: "working",
    replyToId: "u1",
    rootMessageId: "u1",
  });
  const u2 = msg("u2", { seq: 3, text: "also this", data: { into: "u1" } });

  const { rows, additions, processInserts, recipients } = indexInserts([
    u1,
    r1,
    u2,
  ]);
  expect(rows.map((r) => r.id)).toEqual(["u1", "r1"]);
  expect(additions.has("u1")).toBe(false);
  expect(processInserts.get("r1")?.map((r) => r.id)).toEqual(["u2"]);
  expect(recipients.get("u1")).toEqual(["Ada"]);
});

test("@mention chain maps active reply recipients onto the root prompt", () => {
  const u1 = msg("u1", { seq: 1, text: "plan it" });
  const r1 = msg("r1", {
    seq: 2,
    author: "agent",
    agentId: "Ada",
    status: "done",
    replyToId: "u1",
    rootMessageId: "u1",
  });
  const m1 = msg("m1", {
    seq: 3,
    kind: "mention",
    author: "agent",
    agentId: "Ada",
    text: "Bob check this",
    replyToId: "r1",
    rootMessageId: "u1",
  });
  const r2 = msg("r2", {
    seq: 4,
    author: "agent",
    agentId: "Bob",
    status: "working",
    replyToId: "m1",
    rootMessageId: "u1",
  });

  const { recipients } = indexInserts([u1, r1, m1, r2]);
  expect(recipients.get("u1")).toEqual(["Bob"]);
  expect(recipients.has("m1")).toBe(false);
});

test("Captain review row anchors active reply recipients and folds data.into inserts", () => {
  const review = msg("rev1", {
    seq: 1,
    author: "system",
    text: "<captain-review>\n1. [task_stalled] stalled\n</captain-review>",
    data: { captainReview: { reviewIds: ["r-1"] } },
  });
  const reply = msg("cap1", {
    seq: 2,
    author: "agent",
    agentId: "Captain",
    status: "working",
    replyToId: "rev1",
    rootMessageId: "rev1",
  });
  const steer = msg("u1", {
    seq: 3,
    text: "focus on #7",
    data: { into: "rev1" },
  });

  const { rows, additions, processInserts, recipients } = indexInserts([
    review,
    reply,
    steer,
  ]);
  expect(rows.map((r) => r.id)).toEqual(["rev1", "cap1"]);
  expect(additions.has("rev1")).toBe(false);
  expect(processInserts.get("cap1")?.map((r) => r.id)).toEqual(["u1"]);
  expect(recipients.get("rev1")).toEqual(["Captain"]);
});

test("captain_proposal anchors captainOutcome reply recipients and folds data.into inserts", () => {
  const proposal = msg("prop1", {
    seq: 1,
    kind: "system",
    author: "system",
    data: {
      event: "captain_proposal",
      kind: "create_group",
      operationId: "op-1",
      proposal: { name: "Launch" },
    },
  });
  const outcome = msg("out1", {
    seq: 2,
    author: "system",
    text: "confirmed",
    data: {
      captainOutcome: {
        operationId: "op-1",
        kind: "create_group",
        status: "applied",
      },
    },
  });
  const reply = msg("cap1", {
    seq: 3,
    author: "agent",
    agentId: "Captain",
    status: "working",
    replyToId: "out1",
    rootMessageId: "out1",
  });
  const steer = msg("u1", {
    seq: 4,
    text: "adjust goal",
    data: { into: "prop1" },
  });

  const { rows, additions, processInserts, recipients } = indexInserts([
    proposal,
    outcome,
    reply,
    steer,
  ]);
  expect(rows.map((r) => r.id)).toEqual(["prop1", "out1", "cap1"]);
  expect(additions.has("prop1")).toBe(false);
  expect(processInserts.get("cap1")?.map((r) => r.id)).toEqual(["u1"]);
  expect(recipients.get("prop1")).toEqual(["Captain"]);
  expect(recipients.has("out1")).toBe(false);
});

test("captainOutcome without matching proposal or already stripped falls back to reply.id", () => {
  const outcome = msg("out1", {
    seq: 1,
    author: "system",
    text: "rejected",
    data: {
      captainOutcome: {
        operationId: "op-missing",
        kind: "create_group",
        status: "rejected",
      },
    },
  });
  const reply = msg("cap1", {
    seq: 2,
    author: "agent",
    agentId: "Captain",
    status: "working",
    replyToId: "out1",
    rootMessageId: "out1",
  });

  expect(indexInserts([outcome, reply]).recipients.get("cap1")).toEqual([
    "Captain",
  ]);
  expect(indexInserts([reply]).recipients.get("cap1")).toEqual(["Captain"]);
});

test("unsolicited reply anchors recipients and retains data.into additions after done", () => {
  const workingReply = msg("r1", {
    seq: 1,
    author: "agent",
    agentId: "Ada",
    status: "working",
  });
  const steer = msg("u1", {
    seq: 2,
    text: "good catch",
    data: { into: "r1" },
  });

  const live = indexInserts([workingReply, steer]);
  expect(live.recipients.get("r1")).toEqual(["Ada"]);
  expect(live.additions.has("r1")).toBe(false);
  expect(live.processInserts.get("r1")?.map((r) => r.id)).toEqual(["u1"]);

  const finished = indexInserts([{ ...workingReply, status: "done" }, steer]);
  expect(finished.recipients.has("r1")).toBe(false);
  expect(finished.processInserts.get("r1")?.map((r) => r.id)).toEqual(["u1"]);
});

test("partial-join chained insert resolves recipients and additions to the root anchor", () => {
  const u1 = msg("u1", { seq: 1, text: "start" });
  const u2 = msg("u2", { seq: 2, text: "also", data: { into: "u1" } });
  const r2 = msg("r2", {
    seq: 3,
    author: "agent",
    agentId: "Ada",
    status: "working",
    replyToId: "u2",
    rootMessageId: "u2",
  });

  const { rows, additions, processInserts, recipients } = indexInserts([
    u1,
    u2,
    r2,
  ]);
  expect(rows.map((r) => r.id)).toEqual(["u1", "r2"]);
  expect(additions.has("u1")).toBe(false);
  expect(processInserts.get("r2")?.map((r) => r.id)).toEqual(["u2"]);
  expect(recipients.get("u1")).toEqual(["Ada"]);
});

test("main-composer steer (joined without woke) folds into the joined reply's anchor", () => {
  const u1 = msg("u1", { seq: 1, text: "fix pr38" });
  const r1 = msg("r1", {
    seq: 2,
    author: "agent",
    agentId: "Ada",
    status: "working",
    replyToId: "u1",
    rootMessageId: "u1",
  });
  const u2 = msg("u2", {
    seq: 3,
    text: "are you editing this worktree directly?",
    data: { woke: [], joined: ["Ada"] },
  });
  const u3 = msg("u3", {
    seq: 4,
    text: "also run tests",
    data: { woke: [], joined: ["Ada"] },
  });

  const live = indexInserts([u1, r1, u2, u3]);
  expect(live.rows.map((r) => r.id)).toEqual(["u1", "r1"]);
  expect(live.additions.has("u1")).toBe(false);
  expect(live.processInserts.get("r1")?.map((r) => r.id)).toEqual(["u2", "u3"]);
  expect(live.recipients.get("u1")).toEqual(["Ada"]);

  const finished = indexInserts([{ ...u1 }, { ...r1, status: "done" }, u2, u3]);
  expect(finished.rows.map((r) => r.id)).toEqual(["u1", "r1"]);
  expect(finished.processInserts.get("r1")?.map((r) => r.id)).toEqual([
    "u2",
    "u3",
  ]);
});

test("main-composer message that both joins one agent and wakes another stays visible", () => {
  const u1 = msg("u1", { seq: 1, text: "start" });
  const r1 = msg("r1", {
    seq: 2,
    author: "agent",
    agentId: "Ada",
    status: "working",
    replyToId: "u1",
    rootMessageId: "u1",
  });
  const u2 = msg("u2", {
    seq: 3,
    text: "@Bob take a look too",
    data: { woke: ["Bob"], joined: ["Ada"] },
  });
  const r2 = msg("r2", {
    seq: 4,
    author: "agent",
    agentId: "Bob",
    status: "working",
    replyToId: "u2",
    rootMessageId: "u2",
  });

  const { rows, additions } = indexInserts([u1, r1, u2, r2]);
  expect(rows.map((r) => r.id)).toEqual(["u1", "r1", "u2", "r2"]);
  expect(additions.size).toBe(0);
});

test("main-composer steer into an unsolicited reply folds onto the reply, and stays visible if the reply is not loaded", () => {
  const r1 = msg("r1", {
    seq: 1,
    author: "agent",
    agentId: "Ada",
    status: "working",
  });
  const u1 = msg("u1", {
    seq: 2,
    text: "hold on",
    data: { woke: [], joined: ["Ada"] },
  });

  const withReply = indexInserts([r1, u1]);
  expect(withReply.rows.map((r) => r.id)).toEqual(["r1"]);
  expect(withReply.additions.has("r1")).toBe(false);
  expect(withReply.processInserts.get("r1")?.map((r) => r.id)).toEqual(["u1"]);

  const withoutReply = indexInserts([u1]);
  expect(withoutReply.rows.map((r) => r.id)).toEqual(["u1"]);
  expect(withoutReply.additions.size).toBe(0);
  expect(withoutReply.processInserts.size).toBe(0);
});

test("an insert stays on the anchor when the reply it cut is not loaded", () => {
  const u1 = msg("u1", { seq: 1, text: "hello" });
  const u2 = msg("u2", { seq: 2, text: "also this", data: { into: "u1" } });
  const { rows, additions, processInserts } = indexInserts([u1, u2]);
  expect(rows.map((r) => r.id)).toEqual(["u1"]);
  expect(additions.get("u1")?.map((r) => r.id)).toEqual(["u2"]);
  expect(processInserts.size).toBe(0);
});

test("each replying member gets the inserts that joined their turn, in order", () => {
  const u1 = msg("u1", { seq: 1, text: "start" });
  const ada = msg("r1", {
    seq: 2,
    author: "agent",
    agentId: "Ada",
    status: "working",
    replyToId: "u1",
    rootMessageId: "u1",
  });
  const bob = msg("r2", {
    seq: 3,
    author: "agent",
    agentId: "Bob",
    status: "working",
    replyToId: "u1",
    rootMessageId: "u1",
  });
  const both = msg("u2", {
    seq: 4,
    text: "check both",
    data: { into: "u1", joined: ["Ada", "Bob"], woke: [] },
  });
  const adaOnly = msg("u3", {
    seq: 5,
    text: "ada only",
    data: { into: "u1", joined: ["Ada"], woke: [] },
  });
  const { rows, additions, processInserts } = indexInserts([
    u1,
    ada,
    bob,
    both,
    adaOnly,
  ]);
  expect(rows.map((r) => r.id)).toEqual(["u1", "r1", "r2"]);
  expect(additions.size).toBe(0);
  expect(processInserts.get("r1")?.map((r) => r.id)).toEqual(["u2", "u3"]);
  expect(processInserts.get("r2")?.map((r) => r.id)).toEqual(["u2"]);
});

test("Leader comment with data.joined folds into the running task reply before later user steers", () => {
  const u1 = msg("u1", { seq: 1, text: "Start #96", createdAt: 1000 });
  const r1 = msg("r1", {
    seq: 2,
    author: "agent",
    agentId: "cursor-devbox",
    status: "working",
    replyToId: "u1",
    rootMessageId: "u1",
    data: { taskRunId: "run-96" },
    createdAt: 1000,
    updatedAt: 2000,
  });
  const leader = msg("l1", {
    seq: 3,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "l1",
    replyToId: null,
    text: "Additional Leader scope",
    data: { joined: ["cursor-devbox"], woke: [] },
    createdAt: 1360,
    updatedAt: 1360,
  });
  const u2 = msg("u2", {
    seq: 4,
    text: "Text steer 1",
    data: { joined: ["cursor-devbox"], woke: [] },
    createdAt: 2000,
  });
  const u3 = msg("u3", {
    seq: 5,
    text: "",
    data: {
      attachments: [
        { id: "img1", name: "a.png", contentType: "image/png", size: 1200 },
      ],
      joined: ["cursor-devbox"],
      woke: [],
    },
    createdAt: 2010,
  });
  const u4 = msg("u4", {
    seq: 6,
    text: "Text steer 2",
    data: { joined: ["cursor-devbox"], woke: [] },
    createdAt: 2020,
  });

  const live = indexInserts([u1, r1, leader, u2, u3, u4]);
  expect(live.rows.map((r) => r.id)).toEqual(["u1", "r1"]);
  expect(live.additions.size).toBe(0);
  expect(live.processInserts.get("r1")?.map((r) => r.id)).toEqual([
    "l1",
    "u2",
    "u3",
    "u4",
  ]);

  const done = indexInserts([
    u1,
    { ...r1, status: "done", updatedAt: 2500 },
    leader,
    u2,
    u3,
    u4,
  ]);
  expect(done.rows.map((r) => r.id)).toEqual(["u1", "r1"]);
  expect(done.processInserts.get("r1")?.map((r) => r.id)).toEqual([
    "l1",
    "u2",
    "u3",
    "u4",
  ]);
});

test("legacy Leader task comment without data.joined folds when steering a task run, and stays top-level after completion or when queued/not joined", () => {
  const u1 = msg("u1", { seq: 1, text: "Start #96", createdAt: 1000 });
  const r1 = msg("r1", {
    seq: 2,
    author: "agent",
    agentId: "cursor-devbox",
    status: "working",
    replyToId: "u1",
    rootMessageId: "u1",
    data: { taskRunId: "run-96" },
    createdAt: 1000,
    updatedAt: 2000,
  });
  const legacyLeader = msg("l1", {
    seq: 3,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "l1",
    replyToId: null,
    text: "Legacy steered instruction",
    data: {},
    createdAt: 1360,
    updatedAt: 1360,
  });
  const u2 = msg("u2", {
    seq: 4,
    text: "Later user steer",
    data: { joined: ["cursor-devbox"], woke: [] },
    createdAt: 2000,
  });

  // While executing, legacy Leader comment folds ahead of user steer.
  const live = indexInserts([u1, r1, legacyLeader, u2]);
  expect(live.rows.map((r) => r.id)).toEqual(["u1", "r1"]);
  expect(live.processInserts.get("r1")?.map((r) => r.id)).toEqual(["l1", "u2"]);

  // After completion, later user steer (and saved steer count) still keep legacy Leader comment folded.
  const finishedReply: MessageView = {
    ...r1,
    status: "done",
    updatedAt: 2500,
    data: {
      taskRunId: "run-96",
      process: [
        { type: "thinking", text: "p1" },
        { type: "steer" },
        { type: "thinking", text: "p2" },
        { type: "steer" },
      ],
    },
  };
  const postRunLeader = msg("l2", {
    seq: 5,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "l2",
    replyToId: null,
    text: "Post-run review note",
    data: {},
    createdAt: 3000,
    updatedAt: 3000,
  });
  const finished = indexInserts([
    u1,
    finishedReply,
    legacyLeader,
    u2,
    postRunLeader,
  ]);
  expect(finished.rows.map((r) => r.id)).toEqual(["u1", "r1", "l2"]);
  expect(finished.processInserts.get("r1")?.map((r) => r.id)).toEqual([
    "l1",
    "u2",
  ]);

  // Explicit delivery: "queue", explicit joined: [], or executor's own note stay top-level.
  const queuedLeader = msg("l-queued", {
    seq: 3,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "l-queued",
    replyToId: null,
    text: "Queued for next run",
    data: { delivery: "queue" },
    createdAt: 1360,
  });
  const missedLeader = msg("l-missed", {
    seq: 4,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "l-missed",
    replyToId: null,
    text: "Missed steer",
    data: { joined: [] },
    createdAt: 1400,
  });
  const selfNote = msg("self", {
    seq: 5,
    author: "agent",
    agentId: "cursor-devbox",
    status: "done",
    rootMessageId: "self",
    replyToId: null,
    text: "Progress note",
    data: {},
    createdAt: 1450,
  });
  const nonSteered = indexInserts([
    u1,
    r1,
    queuedLeader,
    missedLeader,
    selfNote,
  ]);
  // Queued/missed Leader notes stay top-level for the next run; the executor's mid-run progress
  // note folds into r1's progress list (never into processInserts).
  expect(nonSteered.rows.map((r) => r.id)).toEqual([
    "u1",
    "r1",
    "l-queued",
    "l-missed",
  ]);
  expect(nonSteered.processInserts.size).toBe(0);
  expect(nonSteered.processProgress.get("r1")?.map((r) => r.id)).toEqual([
    "self",
  ]);
});

test("Task #105 sequence: same-ID executor progress notes never hijack user/Leader steers from the running reply", () => {
  const u1 = msg("u1", {
    seq: 1,
    text: "Check cocome slow queries",
    createdAt: 1000,
  });
  const r1 = msg("r1", {
    seq: 2,
    author: "agent",
    agentId: "xiaowan",
    status: "working",
    replyToId: "u1",
    rootMessageId: "u1",
    data: { taskRunId: "run-105", taskRole: "executor" },
    createdAt: 1000,
    updatedAt: 2000,
  });
  const c1 = msg("c1", {
    seq: 3,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "c1",
    replyToId: null,
    text: "Initial report",
    data: {
      taskRole: "executor",
      progressForRunId: "run-105",
      progressForReplyId: "r1",
    },
    createdAt: 1060,
    updatedAt: 1060,
  });
  const u2 = msg("u2", {
    seq: 4,
    author: "user",
    text: "Why did this happen? Can you optimize it?",
    data: { joined: ["xiaowan"], joinedReplies: { xiaowan: "r1" }, woke: [] },
    createdAt: 1120,
    updatedAt: 1120,
  });
  const l1 = msg("l1", {
    seq: 5,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "l1",
    replyToId: null,
    text: "Leader follow-up instruction",
    data: {
      taskRole: "leader",
      joined: ["xiaowan"],
      joinedReplies: { xiaowan: "r1" },
      woke: [],
    },
    createdAt: 1125,
    updatedAt: 1125,
  });
  const c2 = msg("c2", {
    seq: 6,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "c2",
    replyToId: null,
    text: "Second progress report",
    data: {
      taskRole: "executor",
      progressForRunId: "run-105",
      progressForReplyId: "r1",
    },
    createdAt: 1180,
    updatedAt: 1180,
  });

  // 1. Live with explicit host metadata.
  const live = indexInserts([u1, r1, c1, u2, l1, c2]);
  expect(live.rows.map((r) => r.id)).toEqual(["u1", "r1"]);
  expect(live.additions.size).toBe(0);
  expect(live.processInserts.get("r1")?.map((r) => r.id)).toEqual(["u2", "l1"]);
  expect(live.processProgress.get("r1")?.map((r) => r.id)).toEqual([
    "c1",
    "c2",
  ]);
  expect(live.processInserts.has("c1")).toBe(false);
  expect(live.foldedTo.get("c1")).toBe("r1");
  expect(live.foldedTo.get("c2")).toBe("r1");
  expect(live.recipients.get("u1")).toEqual(["xiaowan"]);

  // 2. Legacy historical DB shape (no taskRole, no progressFor*, no joinedReplies).
  const legacyLive = indexInserts([
    u1,
    { ...r1, data: { taskRunId: "run-105" } },
    { ...c1, data: {} },
    { ...u2, data: { joined: ["xiaowan"], woke: [] } },
    { ...l1, data: { joined: ["xiaowan"], woke: [] } },
    { ...c2, data: {} },
  ]);
  expect(legacyLive.rows.map((r) => r.id)).toEqual(["u1", "r1"]);
  expect(legacyLive.processInserts.get("r1")?.map((r) => r.id)).toEqual([
    "u2",
    "l1",
  ]);
  expect(legacyLive.processProgress.get("r1")?.map((r) => r.id)).toEqual([
    "c1",
    "c2",
  ]);
  expect(legacyLive.processInserts.has("c1")).toBe(false);

  // 3. After run-105 finishes, a post-run Leader comment and a second run stay separate.
  const r1Done: MessageView = {
    ...r1,
    status: "done",
    text: "Final summary",
    updatedAt: 1240,
    data: { taskRunId: "run-105", taskRole: "executor", taskReport: true },
  };
  const postLeader = msg("l2", {
    seq: 7,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "l2",
    replyToId: null,
    text: "Post-run Leader review",
    data: { taskRole: "leader", joined: [] },
    createdAt: 1300,
    updatedAt: 1300,
  });
  const u3 = msg("u3", {
    seq: 8,
    author: "user",
    text: "Please apply the index fix",
    data: { woke: ["xiaowan"], joined: [] },
    createdAt: 1350,
  });
  const r2 = msg("r2", {
    seq: 9,
    author: "agent",
    agentId: "xiaowan",
    status: "working",
    replyToId: "u3",
    rootMessageId: "u3",
    data: { taskRunId: "run-106", taskRole: "executor" },
    createdAt: 1351,
    updatedAt: 1360,
  });
  const c3 = msg("c3", {
    seq: 10,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "c3",
    replyToId: null,
    text: "Run 2 progress",
    data: {
      taskRole: "executor",
      progressForRunId: "run-106",
      progressForReplyId: "r2",
    },
    createdAt: 1360,
  });
  const l3 = msg("l3", {
    seq: 11,
    author: "agent",
    agentId: "xiaowan",
    status: "done",
    rootMessageId: "l3",
    replyToId: null,
    text: "Run 2 Leader steer",
    data: {
      taskRole: "leader",
      joined: ["xiaowan"],
      joinedReplies: { xiaowan: "r2" },
      woke: [],
    },
    createdAt: 1365,
  });
  const twoRuns = indexInserts([
    u1,
    r1Done,
    c1,
    u2,
    l1,
    c2,
    postLeader,
    u3,
    r2,
    c3,
    l3,
  ]);
  expect(twoRuns.rows.map((r) => r.id)).toEqual(["u1", "r1", "l2", "u3", "r2"]);
  expect(twoRuns.processInserts.get("r1")?.map((r) => r.id)).toEqual([
    "u2",
    "l1",
  ]);
  expect(twoRuns.processProgress.get("r1")?.map((r) => r.id)).toEqual([
    "c1",
    "c2",
  ]);
  expect(twoRuns.processInserts.get("r2")?.map((r) => r.id)).toEqual(["l3"]);
  expect(twoRuns.processProgress.get("r2")?.map((r) => r.id)).toEqual(["c3"]);
  expect(twoRuns.recipients.has("u1")).toBe(false);
  expect(twoRuns.recipients.get("u3")).toEqual(["xiaowan"]);
});

test("legacy progress and steers use the same running statuses outside the saved time window", () => {
  for (const status of [
    "working",
    "waiting_for_input",
    "stopping",
    "done",
  ] as const) {
    for (const taskReport of [true, false]) {
      const comment = (id: string, seq: number, agentId: string) =>
        msg(id, {
          seq,
          author: "agent",
          agentId,
          rootMessageId: id,
          createdAt: 100,
        });
      const run = comment("run", 1, "Ada");
      const result = indexInserts([
        { ...run, status, data: { taskRunId: "r", taskReport } },
        comment("note", 2, "Ada"),
        comment("steer", 3, "Bob"),
      ]);
      const executing = !taskReport && status !== "done";
      expect(result.processProgress.has("run")).toBe(executing);
      expect(result.processInserts.has("run")).toBe(executing);
    }
  }
});

test("legacy steering visits only its run and matching replies as history grows", () => {
  const history: MessageView[] = [];
  let reads = 0;
  for (let i = 0; i < 100; i++) {
    const id = "r" + i;
    const seq = i * 2;
    history.push(
      msg(id, {
        author: "agent",
        agentId: "Ada",
        rootMessageId: id,
        seq,
        data: { taskRunId: id },
      }),
      msg("s" + i, { seq: seq + 1, data: { into: id } }),
    );
  }
  const measured = history.map((message) => ({
    ...message,
    get seq() {
      reads++;
      return message.seq;
    },
    get author() {
      reads++;
      return message.author;
    },
  }));
  const result = indexInserts(measured);
  expect(result.processInserts.size).toBe(100);
  expect(result.processInserts.get("r99")?.[0]?.id).toBe("s99");
  expect(reads).toBeLessThan(40 * history.length);
});

test("only pre-start records pass a reserved reply, with insert jumps on the reply and recipients on the prompt", () => {
  const request = msg("request");
  const reply = msg("reply", {
    seq: 2,
    author: "agent",
    agentId: "same",
    replyToId: request.id,
    rootMessageId: request.id,
    createdAt: 10,
    updatedAt: 90,
    status: "working",
    data: { taskRunId: "run", taskRole: "executor" },
  });
  const record = (seq: number, createdAt: number) =>
    msg("note" + seq, {
      seq,
      createdAt,
      rootMessageId: "note" + seq,
      author: "agent",
      agentId: "same",
      data: { delivery: "record", taskRole: "leader" },
    });
  const insert = msg("steer", {
    seq: 5,
    createdAt: 50,
    data: { joined: ["same"], joinedReplies: { same: reply.id }, woke: [] },
  });
  const queued = msg("queued", {
    seq: 6,
    createdAt: 60,
    data: { woke: ["same"], joined: [] },
  });
  const history = [
    request,
    reply,
    record(3, 20),
    record(4, 40),
    insert,
    queued,
    record(7, 70),
  ];
  const result = indexInserts(
    history,
    new Map([
      ["run", 30],
      ["other", 80],
    ]),
  );
  expect(result.rows.map((row) => row.id)).toEqual([
    "request",
    "note3",
    "reply",
    "note4",
    "queued",
    "note7",
  ]);
  expect(result.foldedTo.get("steer")).toBe(reply.id);
  expect(result.recipients.get(request.id)).toEqual(["same"]);
  expect(result.processInserts.get(reply.id)).toEqual([insert]);
  expect(history.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(reply.createdAt).toBe(10);
  // No start event or same-millisecond timestamps give no evidence for moving a record.
  for (const starts of [undefined, new Map([["run", 20]])]) {
    expect(indexInserts(history, starts).rows.map((row) => row.id)).toEqual([
      "request",
      "reply",
      "note3",
      "note4",
      "queued",
      "note7",
    ]);
  }
});

test("legacy pre-reserved reply places all pre-start message types (steer, queue, record, user) above the reply (#239)", () => {
  const request = msg("request", { seq: 1, createdAt: 10 });
  const reply = msg("reply", {
    seq: 2,
    author: "agent",
    agentId: "pi",
    replyToId: request.id,
    rootMessageId: request.id,
    createdAt: 10,
    updatedAt: 90,
    status: "working",
    data: { taskRunId: "run-239", taskRole: "executor" },
  });
  const leaderSteer = msg("leader-steer", {
    seq: 3,
    author: "agent",
    agentId: "codex",
    rootMessageId: "leader-steer",
    createdAt: 15,
    data: { taskRole: "leader", joined: [] },
  });
  const legacyLeaderSteer = msg("legacy-leader-steer", {
    seq: 4,
    author: "agent",
    agentId: "codex",
    rootMessageId: "legacy-leader-steer",
    createdAt: 18,
    data: {},
  });
  const leaderRecord = msg("leader-record", {
    seq: 5,
    author: "agent",
    agentId: "codex",
    rootMessageId: "leader-record",
    createdAt: 20,
    data: { taskRole: "leader", delivery: "record" },
  });
  const leaderQueue = msg("leader-queue", {
    seq: 6,
    author: "agent",
    agentId: "codex",
    rootMessageId: "leader-queue",
    createdAt: 22,
    data: { taskRole: "leader", delivery: "queue" },
  });
  const preUser = msg("pre-user", {
    seq: 7,
    author: "user",
    rootMessageId: "pre-user",
    createdAt: 25,
    data: { woke: ["pi"], joined: [] },
  });
  const midSteer = msg("mid-steer", {
    seq: 8,
    author: "user",
    createdAt: 40,
    data: { joined: ["pi"], joinedReplies: { pi: reply.id }, woke: [] },
  });
  const postStartRecord = msg("post-record", {
    seq: 9,
    author: "agent",
    agentId: "codex",
    rootMessageId: "post-record",
    createdAt: 50,
    data: { taskRole: "leader", delivery: "record" },
  });

  const history = [
    request,
    reply,
    leaderSteer,
    legacyLeaderSteer,
    leaderRecord,
    leaderQueue,
    preUser,
    midSteer,
    postStartRecord,
  ];
  const starts = new Map([["run-239", 30]]);
  const live = indexInserts(history, starts);
  expect(live.rows.map((row) => row.id)).toEqual([
    "request",
    "leader-steer",
    "legacy-leader-steer",
    "leader-record",
    "leader-queue",
    "pre-user",
    "reply",
    "post-record",
  ]);
  expect(live.processInserts.get(reply.id)?.map((row) => row.id)).toEqual([
    "mid-steer",
  ]);
  expect(live.foldedTo.get("mid-steer")).toBe(reply.id);
  expect(live.recipients.get(request.id)).toEqual(["pi"]);

  // Finished reopen preserves the exact same order and never folds legacy pre-start steer.
  const finished = indexInserts(
    [
      request,
      {
        ...reply,
        status: "done",
        data: {
          taskRunId: "run-239",
          taskRole: "executor",
          process: [{ type: "thinking", text: "a" }, { type: "steer" }],
        },
      },
      leaderSteer,
      legacyLeaderSteer,
      leaderRecord,
      leaderQueue,
      preUser,
      midSteer,
      postStartRecord,
    ],
    starts,
  );
  expect(finished.rows.map((row) => row.id)).toEqual(
    live.rows.map((row) => row.id),
  );
  expect(finished.processInserts.get(reply.id)?.map((row) => row.id)).toEqual([
    "mid-steer",
  ]);
});

test("new causal host model needs no display reordering across pre-start comments, mid-run steers, and multi-run history", () => {
  const request = msg("request", { seq: 1, createdAt: 10 });
  const preSteer = msg("pre-steer", {
    seq: 2,
    author: "agent",
    agentId: "codex",
    rootMessageId: "pre-steer",
    createdAt: 15,
    data: { taskRole: "leader", joined: [] },
  });
  const preUser = msg("pre-user", {
    seq: 3,
    author: "user",
    rootMessageId: "pre-user",
    createdAt: 20,
    data: { woke: ["pi"], joined: [] },
  });
  const reply1 = msg("reply1", {
    seq: 4,
    author: "agent",
    agentId: "pi",
    replyToId: preUser.id,
    rootMessageId: preUser.id,
    createdAt: 30,
    updatedAt: 50,
    status: "done",
    data: { taskRunId: "run-1", taskRole: "executor", taskReport: true },
  });
  const midSteer = msg("mid-steer", {
    seq: 5,
    author: "user",
    createdAt: 40,
    data: { joined: ["pi"], joinedReplies: { pi: reply1.id }, woke: [] },
  });
  const round2User = msg("round2-user", {
    seq: 6,
    author: "user",
    rootMessageId: "round2-user",
    createdAt: 60,
    data: { woke: ["pi"], joined: [] },
  });
  const round2PreLeader = msg("round2-pre-leader", {
    seq: 7,
    author: "agent",
    agentId: "codex",
    rootMessageId: "round2-pre-leader",
    createdAt: 65,
    data: { taskRole: "leader", delivery: "queue" },
  });
  const reply2 = msg("reply2", {
    seq: 8,
    author: "agent",
    agentId: "pi",
    replyToId: round2User.id,
    rootMessageId: round2User.id,
    createdAt: 70,
    updatedAt: 80,
    status: "working",
    data: { taskRunId: "run-2", taskRole: "executor" },
  });

  const result = indexInserts(
    [
      request,
      preSteer,
      preUser,
      reply1,
      midSteer,
      round2User,
      round2PreLeader,
      reply2,
    ],
    new Map([
      ["run-1", 30],
      ["run-2", 70],
    ]),
  );
  expect(result.rows.map((row) => row.id)).toEqual([
    "request",
    "pre-steer",
    "pre-user",
    "reply1",
    "round2-user",
    "round2-pre-leader",
    "reply2",
  ]);
  expect(result.processInserts.get("reply1")?.map((row) => row.id)).toEqual([
    "mid-steer",
  ]);
  expect(result.foldedTo.get("mid-steer")).toBe("reply1");
  expect(result.recipients.get("round2-user")).toEqual(["pi"]);
});
