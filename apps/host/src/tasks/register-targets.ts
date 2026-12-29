import type { TaskRuntime } from "./task-runtime";
import type { WorkspaceChats } from "./workspace-chats";
import type { TaskServices } from "./dependencies";
import { startMaintenance } from "./maintenance";
import { publish } from "@yuki/host-core/wire";
import {
  type TimelineSection,
  type TaskActivityView,
  TASK_OUTPUT_EVENT,
  isExecutingRunStatus,
  type BoardTaskDetail,
  type TaskUsageView,
} from "@yuki/client-contracts";
import { computeTaskUsage } from "./usage";
import { TaskOutputTracker } from "./output";
import { registerTaskActions } from "./register-actions";

export function registerTasks(
  runtime: TaskRuntime,
  chats: WorkspaceChats,
  services: TaskServices,
): void {
  const offs = runtime.offs;
  const { wire } = runtime.deps;
  const board = runtime.records.board;
  // A read advances the chat cursor without rebuilding the board and its usage summaries.
  offs.push(
    publish(
      wire,
      "taskChats",
      { unread: () => runtime.records.chats.unread() },
      { eager: true },
    ),
  );
  startMaintenance(runtime);
  /** A task's page, from its creation (or the startup) until it is deleted. */
  const shown = new Map<string, () => void>();
  const reviews = new Map<string, () => void>();
  offs.push(() => {
    for (const off of shown.values()) {
      off();
    }
    shown.clear();
    for (const off of reviews.values()) {
      off();
    }
    reviews.clear();
  });
  const showReview = (id: string): void => {
    if (reviews.has(id)) {
      return;
    }
    const review = runtime.records.reviews.row(id);
    // A real subtask registers its own chat. Register separately only for legacy reviews.
    if (review?.review_task_id === null && review.conversation_id !== null) {
      reviews.set(id, services.showChat(review.conversation_id));
    }
  };
  const show = (id: string, mode: "new" | "restore"): void => {
    if (shown.has(id)) {
      return;
    }
    const chatId = runtime.records.chats.ensure(id, mode);
    const parentId = runtime.records.reviews.parentOf(id);
    if (parentId !== undefined && chatId !== undefined) {
      runtime.records.reviews.setConversation(parentId, chatId);
    }
    showReview(id);
    const closeChat =
      chatId !== undefined && chatId !== ""
        ? services.showChat(chatId)
        : undefined;
    if (mode === "new") {
      const created = runtime.records.tasks.get(id);
      if (created?.executionMode === "swarm") {
        runtime.ensureTaskSwarmFor(created);
      }
    }
    // A failure publishing the task must not keep its chat subscribed.
    const registration: { closeTask?: () => void } = {};
    shown.set(id, () => {
      registration.closeTask?.();
      closeChat?.();
      reviews.get(id)?.();
      reviews.delete(id);
    });
    registration.closeTask = publish(wire, `tasks.${id}`, (compact) => ({
      task: (): BoardTaskDetail => {
        const detail = board.detail(id);
        if (detail === undefined) {
          throw new Error("The task is gone");
        }
        return detail;
      },
      ...(chatId !== undefined && chatId !== ""
        ? {}
        : {
            timeline: (): TimelineSection => runtime.records.chats.snapshot(id),
          }),
      ...(compact
        ? { runStarts: (): Record<string, number> => board.runStarts(id) }
        : { activity: (): TaskActivityView[] => board.activity(id) }),
      usage: (): TaskUsageView =>
        computeTaskUsage(runtime.deps.store, id, true, runtime.deps.pricing),
    }));
  };
  // Every task has its page, archived or not.
  for (const task of board.list({ archived: "include" })) {
    show(task.id, "restore");
  }
  for (const task of board.list({ archived: "include" })) {
    runtime.execution.inbox.syncTask(
      task.id,
      runtime.records.board,
      runtime.execution.questions,
    );
  }
  runtime.execution.inbox.scanDrafts();

  const outputTracker = new TaskOutputTracker({
    emit: (event): void => {
      wire.event("tasks", TASK_OUTPUT_EVENT, event, false);
    },
    isExecutorRun: (taskId, runId): boolean => {
      const run = runtime.records.runs.get(runId);
      if (
        run === undefined ||
        run.taskId !== taskId ||
        run.agentId !== null ||
        !isExecutingRunStatus(run.status) ||
        run.reported ||
        run.asked
      ) {
        return false;
      }
      const task = runtime.records.tasks.get(taskId);
      return (
        task !== undefined &&
        (task.status === "in_progress" || task.status === "later")
      );
    },
    ...(runtime.deps.now === undefined ? {} : { now: runtime.deps.now }),
  });

  const lastTaskStatus = new Map<string, string>();
  offs.push(() => {
    outputTracker.dispose();
  });
  const offOutput = runtime.deps.sessions.onTaskOutput((signal) => {
    outputTracker.note(signal);
  });
  offs.push(offOutput);
  const offBoard = board.onChange(({ taskId, kind }) => {
    if (kind === "created") {
      show(taskId, "new");
    }
    if (kind === "removed") {
      lastTaskStatus.delete(taskId);
      outputTracker.clearTask(taskId);
      runtime.deps.conversationDrafts.discardForTask(taskId);
      shown.get(taskId)?.();
      shown.delete(taskId);
      runtime.execution.inbox.forget(taskId);
    } else {
      showReview(taskId);
      const current = runtime.records.tasks.get(taskId);
      const currentRun =
        current?.runId === null || current?.runId === undefined
          ? undefined
          : runtime.records.runs.get(current.runId);
      if (
        current === undefined ||
        (current.status !== "in_progress" && current.status !== "later") ||
        !isExecutingRunStatus(current.runStatus) ||
        currentRun?.reported === true ||
        currentRun?.asked === true
      ) {
        outputTracker.clearTask(taskId);
      }
      if (
        current !== undefined &&
        lastTaskStatus.get(taskId) !== current.status
      ) {
        lastTaskStatus.set(taskId, current.status);
        if (current.status === "in_review") {
          runtime.deps.sessions.settleTaskNativeChildren(
            taskId,
            "completed",
            "no_terminal_event",
            "no_terminal_event",
          );
        } else if (current.status === "done") {
          runtime.deps.sessions.settleTaskNativeChildren(
            taskId,
            "completed",
            "no_terminal_event",
            "all",
          );
        } else if (current.status === "cancelled") {
          runtime.deps.sessions.settleTaskNativeChildren(
            taskId,
            "stopped",
            "no_terminal_event",
            "all",
          );
        }
      }
      runtime.execution.inbox.syncTask(
        taskId,
        runtime.records.board,
        runtime.execution.questions,
      );
    }
    wire.pushNow("tasks");
    wire.pushNow("taskChats");
    wire.pushNow("inbox");
    if (kind !== "removed") {
      wire.pushNow(`tasks.${taskId}`);
      const id = runtime.records.chats.id(taskId);
      if (id !== undefined && id !== "") {
        wire.pushNow(`conversations.${id}`);
      }
    }
  });
  offs.push(offBoard);
  registerTaskActions(runtime, chats); // Runs are taken once everything a run tells is there to be told.
  if (runtime.deps.runs !== false) {
    runtime.execution.runner.attach();
    if (runtime.deps.timer !== false) {
      void runtime.workspaces.delivery.poll();
    }
  }
}
