import {
  executorProgressData,
  leaderCommentData,
  reviewerCommentData,
  taskQuestionData,
  taskReportData,
  taskRunReplyData,
  workerMessageData,
} from "@yuki/client-contracts";
import { describe, expect, it } from "vitest";
import {
  type CompletionCandidate,
  selectCompletionDelivery,
} from "../src/tasks/report";

function row(
  overrides: Partial<CompletionCandidate> &
    Pick<CompletionCandidate, "id" | "seq">,
): CompletionCandidate {
  return {
    revision: 1,
    kind: "message",
    author: "agent",
    agentId: "exec-1",
    status: "done",
    text: "",
    thinking: "",
    data: {},
    ...overrides,
  };
}

describe("selectCompletionDelivery", () => {
  it("picks a newer ordinary executor reply over an earlier finish_task report and marks hasEarlierReport", () => {
    const selected = selectCompletionDelivery([
      row({
        id: "m-report",
        seq: 2,
        text: "Initial report (speculative).",
        data: { ...taskRunReplyData("run-1"), ...taskReportData() },
      }),
      row({
        id: "m-progress",
        seq: 3,
        text: "Mid-run progress note.",
        data: executorProgressData("run-1"),
      }),
      row({
        id: "m-reply",
        seq: 6,
        text: "Opened PR #121.",
        data: taskRunReplyData("run-2"),
      }),
    ]);
    expect(selected).toEqual({
      agentId: "exec-1",
      summary: "Opened PR #121.",
      source: { messageId: "m-reply", revision: 1 },
      isReport: false,
      hasEarlierReport: true,
    });
  });

  it("ignores reviewer runs, non-executor comments, task drafts, questions, and incomplete turns", () => {
    const selected = selectCompletionDelivery([
      row({
        id: "m-exec",
        seq: 2,
        text: "Executor final answer.",
        data: taskRunReplyData("run-1"),
        runAgentId: null,
      }),
      row({
        id: "m-progress",
        seq: 3,
        text: "Still checking...",
        data: executorProgressData("run-1"),
      }),
      row({
        id: "m-draft",
        seq: 4,
        kind: "task_draft",
        text: "Subtask title",
      }),
      row({
        id: "m-question",
        seq: 5,
        text: "Should I proceed?",
        data: taskQuestionData(),
      }),
      row({
        id: "m-reviewer-comment",
        seq: 6,
        agentId: "rev-1",
        text: "Looks good.",
        data: reviewerCommentData(),
      }),
      row({
        id: "m-reviewer-run",
        seq: 7,
        agentId: "rev-1",
        text: "Review run reply.",
        data: taskRunReplyData("run-rev"),
        runAgentId: "rev-1",
      }),
      row({
        id: "m-leader",
        seq: 8,
        agentId: "leader-1",
        text: "Closing now.",
        data: { ...leaderCommentData(), delivery: "record" },
      }),
      row({
        id: "m-worker",
        seq: 9,
        agentId: "worker-2",
        text: "[Worker #9 → #1] FYI",
        data: workerMessageData({ sourceTaskId: "t-9", sourceTaskNumber: 9 }),
      }),
      row({
        id: "m-stopped",
        seq: 10,
        status: "stopped",
        text: "Stopped by the user.",
        data: taskRunReplyData("run-2"),
      }),
      row({
        id: "m-failed",
        seq: 11,
        status: "failed",
        text: "The run failed.",
        data: taskRunReplyData("run-3"),
      }),
      row({
        id: "m-working",
        seq: 12,
        status: "working",
        text: "Streaming half answer...",
        data: taskRunReplyData("run-4"),
      }),
    ]);
    expect(selected).toEqual({
      agentId: "exec-1",
      summary: "Executor final answer.",
      source: { messageId: "m-exec", revision: 1 },
      isReport: false,
      hasEarlierReport: false,
    });
  });

  it("keeps the submitted finish_task summary over trailing sign-offs and falls back to trailing answer only if summary is blank", () => {
    const withSignOff = selectCompletionDelivery([
      row({
        id: "m-1",
        seq: 2,
        text: "Formal report with PR #121.",
        data: {
          ...taskRunReplyData("run-1"),
          ...taskReportData(),
          activity: [
            { id: "c1", name: "finish_task", input: {}, status: "completed" },
          ],
          process: [
            { type: "text", text: "Pre-tool narration should never leak." },
            { type: "tool", id: "c1" },
            {
              type: "text",
              text: "Task #1 is now [in_review] and your summary is posted.",
            },
          ],
        },
      }),
    ]);
    expect(withSignOff?.summary).toBe("Formal report with PR #121.");

    const blankSummary = selectCompletionDelivery([
      row({
        id: "m-2",
        seq: 2,
        text: "   ",
        data: {
          ...taskRunReplyData("run-1"),
          ...taskReportData(),
          activity: [
            { id: "c1", name: "finish_task", input: {}, status: "completed" },
          ],
          process: [
            { type: "text", text: "Pre-tool narration should never leak." },
            { type: "tool", id: "c1" },
            { type: "text", text: "Fallback trailing answer." },
          ],
        },
      }),
    ]);
    expect(blankSummary?.summary).toBe("Fallback trailing answer.");
  });

  it("falls back to an earlier valid executor run when the latest run produced no reply, or undefined when none exists", () => {
    const fallback = selectCompletionDelivery([
      row({
        id: "m-1",
        seq: 2,
        text: "Earlier valid answer.",
        data: taskRunReplyData("run-1"),
      }),
      row({
        id: "m-2",
        seq: 4,
        text: "   ",
        data: taskRunReplyData("run-2"),
      }),
    ]);
    expect(fallback?.summary).toBe("Earlier valid answer.");

    const empty = selectCompletionDelivery([
      row({
        id: "m-only-question",
        seq: 2,
        text: "Need user input.",
        data: taskQuestionData(),
      }),
      row({
        id: "m-only-progress",
        seq: 3,
        text: "Working...",
        data: executorProgressData("run-1"),
      }),
    ]);
    expect(empty).toBeUndefined();
  });

  it("supports legacy migrated agent replies only when no structured executor delivery exists", () => {
    const legacy = selectCompletionDelivery([
      row({
        id: "m-legacy",
        seq: 2,
        text: "Legacy migrated answer.",
        data: {},
      }),
    ]);
    expect(legacy).toEqual({
      agentId: "exec-1",
      summary: "Legacy migrated answer.",
      source: { messageId: "m-legacy", revision: 1 },
      isReport: false,
      hasEarlierReport: false,
    });
  });
});
