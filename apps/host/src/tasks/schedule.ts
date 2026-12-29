import {
  taskMessageMeta,
  type MemberStatus,
  type TaskActor,
} from "@yuki/client-contracts";
import type { Engine } from "../conversations/engine";
import type { ConversationSchedule } from "../conversations/execution";
import type { ConversationRecord } from "../conversations/store";
import { Refusal } from "@yuki/host-core/wire";
import type { TaskBoard } from "./board";
import type { BugReviews } from "./bug-review";
import type { TaskRunStore } from "./runs";
import type { TaskRunner } from "./runner";
import { isDeliveryRun } from "./delivery-policy";
import { workable } from "./status";

const USER: TaskActor = { kind: "user", agentId: null };

/** Task lane policy. Engine keeps the same message, steer and retry machinery as ordinary chats. */
export class TaskSchedule {
  #onFullStop: ((taskId: string) => Promise<void>) | undefined;

  constructor(
    private readonly engine: Pick<
      Engine,
      "queue" | "conversations" | "timeline"
    >,
    private readonly board: Pick<TaskBoard, "detail" | "recordMessage">,
    private readonly reviews: Pick<BugReviews, "owner" | "parentOf">,
    private readonly runs: Pick<TaskRunStore, "openOf" | "isOpen" | "ofTask">,
    private readonly runner: Pick<
      TaskRunner,
      "preemptReview" | "pump" | "interrupt" | "settled" | "rerun"
    >,
  ) {}

  /** Register Full Stop ("全停") handler invoked when stopping a task execution chat. */
  attachFullStop(handler: (taskId: string) => Promise<void>): void {
    this.#onFullStop = handler;
  }

  /** The task scheduler owns the worktree and the MCP report. A message must
   * wake that session exactly once, never a second session in the project root. */
  #requireExecutor(taskId: string): void {
    const task = this.board.detail(taskId);
    if (
      !task ||
      (!workable(task.status) && task.status !== "later") ||
      (task.archivedAt !== undefined &&
        task.archivedAt !== null &&
        Boolean(task.archivedAt)) ||
      (task.children?.length !== undefined &&
        task.children.length > 0 &&
        task.runsWithChildren !== true) ||
      task.executionConversationId === undefined ||
      task.executionConversationId === "" ||
      (this.engine.conversations.require(task.executionConversationId)
        .stewardId ?? "") === ""
    ) {
      throw new Refusal(
        "task_unavailable",
        "This task has no available executor.",
      );
    }
  }

  /** Report `queued` on the execution chat member while an executor run waits
   * to start, without persisting a premature reply row in `message`. */
  pendingMemberStatus(
    conversation: ConversationRecord,
    agentId: string,
  ): MemberStatus | undefined {
    if (
      conversation.taskId === undefined ||
      conversation.taskId === "" ||
      conversation.stewardId !== agentId
    ) {
      return undefined;
    }
    const open = this.runs
      .openOf(conversation.taskId)
      .find(
        (run) =>
          run.agentId === null &&
          (run.status === "queued" || run.status === "starting"),
      );
    return open ? "queued" : undefined;
  }

  /** Bind board rules to the execution conversation only. The source
   * chat remains independent even when it dispatches several tasks. */
  scheduleFor(
    conversation: ConversationRecord,
  ): ConversationSchedule | undefined {
    const { stewardId, id: conversationId } = conversation;
    const legacyReviewParent =
      conversation.scope === "task" &&
      (conversation.taskId === undefined || conversation.taskId === "")
        ? this.reviews.owner(conversation.id)
        : undefined;
    const isReviewChat =
      legacyReviewParent !== undefined ||
      (conversation.taskId !== undefined &&
        this.reviews.parentOf(conversation.taskId) !== undefined);
    const taskId = conversation.taskId ?? legacyReviewParent;
    if (taskId === undefined || taskId === "") {
      return;
    }
    return {
      owner: { kind: "task", id: taskId },
      mentions: (requested) => {
        if (requested.some((id) => id !== stewardId)) {
          throw new Refusal(
            "task_executor_only",
            "Only the task executor can answer here.",
          );
        }
        return [];
      },
      record: (write) => {
        if (isReviewChat) {
          throw new Refusal(
            "task_executor_only",
            "Send messages to the main task.",
          );
        }
        this.#requireExecutor(taskId);
        const message = this.board.recordMessage(taskId, USER, write);
        if (message.data.delivery !== "queue") {
          this.runner.preemptReview(taskId);
        }
        return message;
      },
      pump: () => {
        this.runner.pump();
      },
      stop: (reply) => {
        const runId = taskMessageMeta(reply.data).taskRunId;
        if (runId !== null) {
          this.runner.interrupt(
            taskId,
            runId,
            !isReviewChat && this.#onFullStop !== undefined
              ? { skipSwarm: true }
              : undefined,
          );
        }
      },
      reported: (reply) => taskMessageMeta(reply.data).taskReport,
      acceptsInput: (reply) => {
        const { taskRunId, taskReport } = taskMessageMeta(reply.data);
        return !taskReport && !isDeliveryRun(taskRunId);
      },
      recovers: (reply) => {
        const runId = taskMessageMeta(reply.data).taskRunId;
        return runId !== null && this.runs.isOpen(taskId, runId);
      },
      stopPending: async () => {
        const beforeSeq =
          this.engine.conversations.get(conversationId)?.lastSeq ?? 0;
        const stoppingWorkers = isReviewChat
          ? undefined
          : this.#onFullStop?.(taskId);
        const interruptedIds: string[] = [];
        const open = this.runs.openOf(taskId);
        // A dependency pause preserves pending inputs without an open executor run.
        if (!isReviewChat && !open.some((run) => run.agentId === null)) {
          this.engine.queue.clear({ taskId, agentId: null });
        }
        for (const run of open) {
          if (
            run.agentId === null &&
            run.role !== "bug_review" &&
            (run.status === "queued" || run.status === "starting")
          ) {
            this.runner.interrupt(taskId, run.id, { skipSwarm: true });
            interruptedIds.push(run.id);
          }
        }
        if (interruptedIds.length > 0) {
          await Promise.all(
            interruptedIds.map((runId) => this.runner.settled(runId)),
          );
        }
        await stoppingWorkers;
        return this.engine.timeline
          .after(conversationId, beforeSeq)
          .filter((row) => row.author === "agent" && row.status === "stopped");
      },
      busy: () => this.runs.openOf(taskId).some((run) => run.agentId === null),
      retried: (failed) => {
        const failedRunId = taskMessageMeta(failed.data).taskRunId;
        if (failedRunId === null) {
          return false;
        }
        const runs = this.runs
          .ofTask(taskId)
          .filter((run) => run.agentId === null);
        const at = runs.findIndex((run) => run.id === failedRunId);
        return at >= 0 && at < runs.length - 1;
      },
      retry: (failed, source) => {
        if (isReviewChat) {
          throw new Refusal("task_executor_only", "Retry the main task.");
        }
        this.#requireExecutor(taskId);
        const meta = taskMessageMeta(failed.data);
        if (meta.taskRunId === null) {
          throw new Refusal("task_unavailable", "The task is unavailable.");
        }
        const inputs =
          meta.inputIds.length > 0
            ? meta.inputIds.map((id) => {
                const row = this.engine.timeline.get(id);
                if (
                  !row ||
                  row.conversationId !== conversationId ||
                  row.kind !== "message"
                ) {
                  throw new Refusal(
                    "unknown_message",
                    "An input of this turn is missing.",
                  );
                }
                return row;
              })
            : [source];

        this.runner.rerun(taskId, inputs);
      },
    };
  }
}
