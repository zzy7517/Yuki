/**
 * A task's timeline entries, read through the one module that knows their shapes
 * (`src/tasks.ts`): what a writer writes, a reader has to read, and who a comment is for.
 */
import {
  type AttachmentView,
  type CommentDelivery,
  askedDelivery,
  artifactEntry,
  unarchivedEntry,
  commentEntry,
  commentForExecutor,
  conversationData,
  conversationEntry,
  deriveTaskNextAction,
  executorProgressData,
  leaderCommentData,
  reviewerCommentData,
  statusData,
  statusEntry,
  stripTaskActivityMessageData,
  taskCommentKind,
  taskMessageMeta,
  taskQuestionData,
  taskReportData,
  taskRunReplyData,
  titleData,
  titleEntry,
  workerMessageData,
} from "../src/index";
import { describe, expect, it } from "vitest";

describe("a status entry", () => {
  it("reads back what the host wrote, reason and all", () => {
    const data = statusData({
      from: "in_progress",
      to: "in_review",
      reason: "dependency_cancelled",
    });
    expect(statusEntry(data)).toEqual({
      from: "in_progress",
      to: "in_review",
      reason: "dependency_cancelled",
    });
    expect(statusEntry(statusData({ from: "todo", to: "done" }))).toEqual({
      from: "todo",
      to: "done",
      reason: null,
    });
  });

  it("reads an entry with no status as no move at all", () => {
    expect(statusEntry({ status: "in_review" })).toBeUndefined();
    expect(statusEntry({})).toBeUndefined();
    expect(statusEntry({ from: "todo", to: "nowhere" })).toBeUndefined();
  });
});

describe("a title entry", () => {
  it("reads back what the host wrote", () => {
    expect(
      titleEntry(titleData({ from: "Greet", to: "Greet, twice" })),
    ).toEqual({ from: "Greet", to: "Greet, twice" });
  });

  it("reads an entry with no title as no rename", () => {
    expect(titleEntry({})).toBeUndefined();
    expect(titleEntry({ from: "Greet" })).toBeUndefined();
  });
});

describe("a conversation entry", () => {
  it("reads a link to a chat, and the link taken away", () => {
    expect(
      conversationEntry(conversationData({ from: null, to: "chat-1" })),
    ).toEqual({ from: null, to: "chat-1" });
    expect(
      conversationEntry(conversationData({ from: "chat-1", to: null })),
    ).toEqual({ from: "chat-1", to: null });
    expect(conversationEntry({ from: null, to: null })).toBeUndefined();
  });
});

describe("a comment entry", () => {
  const file: AttachmentView = {
    id: "file-1",
    name: "hello.txt",
    contentType: "text/plain",
    size: 6,
  } as AttachmentView;

  it("reads historic attachments and mentions, with steer as the default", () => {
    expect(commentEntry({})).toEqual({
      delivery: "steer",
      mentions: [],
      files: [],
      clientId: null,
    });
    const written = {
      delivery: "record",
      mentions: ["ada"],
      attachments: [file],
      clientId: "retry-1",
    };
    expect(commentEntry(written)).toEqual({
      delivery: "record",
      mentions: ["ada"],
      files: [file],
      clientId: "retry-1",
    });
  });

  it("keeps valid historical files beside malformed entries", () => {
    const row = commentEntry({
      attachments: [null, file, { ...file, size: "1" }],
    });
    expect(row.files).toEqual([file]);
  });

  it("shows unknown historical kinds with the existing fallback", () => {
    expect(unarchivedEntry({ cause: "future" }).cause).toBe("manual");
    const data = { artifactId: "a", title: "doc", version: 2 };
    expect(artifactEntry({ ...data, kind: "future" })).toEqual(data);
    expect(artifactEntry({ ...data, kind: "markdown" })?.kind).toBe("markdown");
  });

  it("takes an entry it does not know as a plain steer", () => {
    expect(commentEntry({ delivery: "later", mentions: "ada" })).toEqual({
      delivery: "steer",
      mentions: [],
      files: [],
      clientId: null,
    });
  });

  it("is the executor's own when it names nobody or names the executor", () => {
    const answerable = (delivery: CommentDelivery, mentions: string[]) =>
      commentForExecutor(commentEntry({ delivery, mentions }), "ada");
    expect(answerable("steer", [])).toBe(true);
    expect(answerable("steer", ["grace"])).toBe(false);
    expect(answerable("steer", ["grace", "ada"])).toBe(true);
    // A note is handed to nobody, the executor included.
    for (const delivery of ["steer", "queue", "restart", "record"] as const) {
      expect(answerable(delivery, [])).toBe(delivery !== "record");
    }
    expect(answerable("record", ["ada"])).toBe(false);
  });
});

describe("askedDelivery", () => {
  it("is a steer when a call does not say, and refuses a word it does not know", () => {
    expect(askedDelivery(undefined)).toBe("steer");
    expect(askedDelivery("queue")).toBe("queue");
    expect(() => askedDelivery("later")).toThrow(/delivery is/u);
  });
});

describe("task message metadata and comment classification", () => {
  it("round-trips every builder through taskMessageMeta and taskCommentKind", () => {
    const progress = executorProgressData("run-1");
    expect(taskMessageMeta(progress)).toMatchObject({
      taskRole: "executor",
      progressForRunId: "run-1",
      taskReport: false,
    });
    expect(
      taskCommentKind(taskMessageMeta(progress), commentEntry(progress)),
    ).toBe("executor_progress");

    const report = taskReportData("run-1");
    expect(taskMessageMeta(report)).toMatchObject({
      taskRole: "executor",
      progressForRunId: "run-1",
      taskReport: true,
    });
    expect(taskCommentKind(taskMessageMeta(report), commentEntry(report))).toBe(
      "report",
    );

    const worker = workerMessageData({
      sourceTaskId: "t-src",
      sourceTaskNumber: 7,
      sourceProjectId: "p-1",
    });
    expect(taskMessageMeta(worker)).toMatchObject({
      taskRole: "worker",
      sourceTaskId: "t-src",
      sourceTaskNumber: 7,
    });
    expect(taskCommentKind(taskMessageMeta(worker), commentEntry(worker))).toBe(
      "worker_message",
    );

    const leaderSteer = leaderCommentData();
    expect(
      taskCommentKind(taskMessageMeta(leaderSteer), commentEntry(leaderSteer)),
    ).toBe("leader_directive");
    const leaderRecord = { ...leaderCommentData(), delivery: "record" };
    expect(
      taskCommentKind(
        taskMessageMeta(leaderRecord),
        commentEntry(leaderRecord),
      ),
    ).toBe("leader_note");

    const reviewer = reviewerCommentData();
    expect(
      taskCommentKind(taskMessageMeta(reviewer), commentEntry(reviewer)),
    ).toBe("reviewer");

    expect(taskCommentKind(taskMessageMeta({}), commentEntry({}))).toBe(
      "general",
    );

    const question = taskQuestionData();
    expect(taskMessageMeta(question)).toMatchObject({
      taskRole: "executor",
      taskQuestion: true,
      taskReport: false,
    });
    expect(
      taskCommentKind(taskMessageMeta(question), commentEntry(question)),
    ).toBe("general");

    const reply = taskRunReplyData("run-2", ["m1", "m2"]);
    expect(taskMessageMeta(reply)).toMatchObject({
      taskRunId: "run-2",
      taskRole: "executor",
      inputIds: ["m1", "m2"],
    });
  });

  it("ignores unknown roles and invalid field shapes when parsing message data", () => {
    expect(
      taskMessageMeta({
        taskRole: "unknown",
        taskRunId: "",
        taskReport: "yes",
        progressForRunId: 42,
        progressForReplyId: "",
        inputIds: ["ok", "", 123],
        sourceTaskId: "",
        sourceTaskNumber: Number.NaN,
      }),
    ).toEqual({
      taskRole: null,
      taskRunId: null,
      taskReport: false,
      taskQuestion: false,
      progressForRunId: null,
      progressForReplyId: null,
      inputIds: ["ok"],
      sourceTaskId: null,
      sourceTaskNumber: null,
    });
  });

  it("strips internal chat keys from public TaskActivityView.data and collapses reports", () => {
    expect(
      stripTaskActivityMessageData({
        ...executorProgressData("run-1"),
        ...taskQuestionData(),
        progressForReplyId: "rep-1",
        joined: ["ada"],
        joinedReplies: { ada: "rep-1" },
        blocks: [[0, 3]],
        woke: ["ada"],
        sourceTaskNumber: 7,
        delivery: "queue",
        clientId: "c1",
      }),
    ).toEqual({ delivery: "queue", clientId: "c1" });
    expect(
      stripTaskActivityMessageData({
        ...taskReportData("run-1"),
        delivery: "queue",
      }),
    ).toEqual({});
  });
});

describe("later status contracts", () => {
  it("parses later status entries and keeps nextAction quiet even with questions or failed runs", () => {
    expect(statusEntry(statusData({ from: "in_review", to: "later" }))).toEqual(
      {
        from: "in_review",
        to: "later",
        reason: null,
      },
    );
    expect(
      deriveTaskNextAction({
        status: "later",
        runStatus: "failed",
        hasQuestion: true,
        waitingOnCount: 2,
      }),
    ).toBe("later");
  });
});
