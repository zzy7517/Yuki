import type {
  BoardTaskView,
  InboxItemView,
  InteractionView,
} from "@yuki/client-contracts";
import { executorOf, isExecutingRunStatus } from "@yuki/client-contracts";
import { uiText } from "../../i18n";
import { isWaiting } from "../tasks/facts";
import { statusName, taskNeedsAttention } from "../tasks/status";

export type LeaderTaskGroup = "attention" | "open" | "history";

export type LeaderTaskStateKind =
  | "question"
  | "review"
  | "blocked_decision"
  | "failed"
  | "running"
  | "starting"
  | "queued"
  | "blocked"
  | "stopped"
  | "paused"
  | "waiting"
  | "todo"
  | "backlog"
  | "review_parent"
  | "done"
  | "cancelled";

export type LeaderTaskTone =
  | "faint"
  | "ink"
  | "mutedInk"
  | "muted"
  | "blue"
  | "warning"
  | "warningInk"
  | "red"
  | "green";

export interface ClassifiedLeaderTask {
  task: BoardTaskView;
  group: LeaderTaskGroup;
  kind: LeaderTaskStateKind;
  rank: number;
}

export interface LeaderTaskPartitions {
  /** Total non-archived tasks belonging to this Leader conversation. */
  total: number;
  attention: ClassifiedLeaderTask[];
  open: ClassifiedLeaderTask[];
  history: ClassifiedLeaderTask[];
  archived: ClassifiedLeaderTask[];
}

export interface LeaderTaskStatePresentation {
  /** Icon-only for in_review (eye) and active execution (progress ring); short text otherwise. */
  visual: "review_icon" | "running_icon" | "text";
  /** Visible inline label in the row; undefined for icon-only states. */
  inlineLabel: string | undefined;
  /** Semantic color token for the icon or inline status label. */
  tone: LeaderTaskTone;
  /** Full status meaning for hover/focus tooltip and screen readers. */
  meaning: string;
}

export interface LeaderTaskTime {
  label: string;
  isRunDuration: boolean;
}

export interface LeaderTaskQuestionIndex {
  taskIds: ReadonlySet<string>;
  sessionIds: ReadonlySet<string>;
}

/** Tasks proposed by an agent in this Leader conversation (origin wins over relinked chat). */
export function isLeaderChatTask(
  task: BoardTaskView,
  conversationId: string,
): boolean {
  return (
    task.createdBy.kind === "agent" &&
    (task.originConversationId === undefined
      ? task.conversationId
      : task.originConversationId) === conversationId
  );
}

/** Collects evidence of tasks currently waiting on a user reply from inbox items and pending asks. */
export function buildQuestionIndex(
  inboxItems: readonly InboxItemView[],
  pendingInteractions: readonly InteractionView[],
): LeaderTaskQuestionIndex {
  const taskIds = new Set<string>();
  for (const item of inboxItems) {
    if (item.taskId !== null && item.kind === "question" && !item.archived) {
      taskIds.add(item.taskId);
    }
  }
  const sessionIds = new Set<string>();
  for (const item of pendingInteractions) {
    if (item.status === "pending" && item.sessionId) {
      sessionIds.add(item.sessionId);
    }
  }
  return { taskIds, sessionIds };
}

function hasPendingQuestion(
  task: BoardTaskView,
  questions: LeaderTaskQuestionIndex,
): boolean {
  if (questions.taskIds.has(task.id)) return true;
  const liveSession = task.usage?.liveSessionId;
  return Boolean(liveSession && questions.sessionIds.has(liveSession));
}

function hasCancelledDependency(task: BoardTaskView): boolean {
  return Boolean(task.waitingOn?.some((edge) => edge.state === "cancelled"));
}

/**
 * Classifies one task into exactly one sidebar group with a deterministic intra-group priority.
 *
 * - Ended tasks (`done`, `cancelled`) always go to `history`.
 * - Only evidence-backed user actions go to `attention`: pending reply, actionable review,
 *   cancelled-dependency decision, or a failed run.
 * - Generic `blocked` tasks and non-executing `in_progress` tasks stay in `open` without claiming
 *   the user is blocking them or that a run is currently executing.
 */
export function classifyLeaderTask(
  task: BoardTaskView,
  questions: LeaderTaskQuestionIndex,
): ClassifiedLeaderTask {
  if (task.status === "done") {
    return { task, group: "history", kind: "done", rank: 0 };
  }
  if (task.status === "cancelled") {
    return { task, group: "history", kind: "cancelled", rank: 0 };
  }
  if (hasPendingQuestion(task, questions)) {
    return { task, group: "attention", kind: "question", rank: 0 };
  }
  if (task.status === "in_review") {
    if (taskNeedsAttention(task)) {
      return { task, group: "attention", kind: "review", rank: 1 };
    }
    return { task, group: "open", kind: "review_parent", rank: 8 };
  }
  if (task.status === "blocked" && hasCancelledDependency(task)) {
    return { task, group: "attention", kind: "blocked_decision", rank: 2 };
  }
  if (task.status === "in_progress" && task.runStatus === "failed") {
    return { task, group: "attention", kind: "failed", rank: 3 };
  }
  if (task.status === "in_progress" && isExecutingRunStatus(task.runStatus)) {
    return {
      task,
      group: "open",
      kind: task.runStatus === "starting" ? "starting" : "running",
      rank: 0,
    };
  }
  if (task.status === "in_progress" && task.runStatus === "queued") {
    return { task, group: "open", kind: "queued", rank: 1 };
  }
  if (task.status === "blocked") {
    return { task, group: "open", kind: "blocked", rank: 2 };
  }
  if (task.status === "in_progress" && task.runStatus === "interrupted") {
    return { task, group: "open", kind: "stopped", rank: 3 };
  }
  if (task.status === "in_progress") {
    return { task, group: "open", kind: "paused", rank: 4 };
  }
  if (isWaiting(task)) {
    return { task, group: "open", kind: "waiting", rank: 5 };
  }
  if (task.status === "todo") {
    return { task, group: "open", kind: "todo", rank: 6 };
  }
  return { task, group: "open", kind: "backlog", rank: 7 };
}

function compareActiveEntries(
  a: ClassifiedLeaderTask,
  b: ClassifiedLeaderTask,
): number {
  return (
    a.rank - b.rank ||
    b.task.number - a.task.number ||
    a.task.id.localeCompare(b.task.id)
  );
}

function activityAt(task: BoardTaskView): number {
  return task.lastActivityAt ?? task.updatedAt;
}

function compareHistoryEntries(
  a: ClassifiedLeaderTask,
  b: ClassifiedLeaderTask,
): number {
  return (
    activityAt(b.task) - activityAt(a.task) ||
    b.task.number - a.task.number ||
    a.task.id.localeCompare(b.task.id)
  );
}

/** Partitions and stably sorts this chat's tasks into disjoint groups without duplicates or drops. */
export function partitionLeaderTasks(params: {
  tasks: readonly BoardTaskView[];
  archived: readonly BoardTaskView[];
  conversationId: string;
  inboxItems: readonly InboxItemView[];
  pendingInteractions: readonly InteractionView[];
}): LeaderTaskPartitions {
  const questions = buildQuestionIndex(
    params.inboxItems,
    params.pendingInteractions,
  );
  const seen = new Set<string>();
  const attention: ClassifiedLeaderTask[] = [];
  const open: ClassifiedLeaderTask[] = [];
  const history: ClassifiedLeaderTask[] = [];

  for (const task of params.tasks) {
    if (!isLeaderChatTask(task, params.conversationId) || seen.has(task.id)) {
      continue;
    }
    seen.add(task.id);
    const entry = classifyLeaderTask(task, questions);
    if (entry.group === "attention") attention.push(entry);
    else if (entry.group === "open") open.push(entry);
    else history.push(entry);
  }

  attention.sort(compareActiveEntries);
  open.sort(compareActiveEntries);
  history.sort(compareHistoryEntries);

  const archived: ClassifiedLeaderTask[] = [];
  for (const task of params.archived) {
    if (!isLeaderChatTask(task, params.conversationId) || seen.has(task.id)) {
      continue;
    }
    seen.add(task.id);
    archived.push(classifyLeaderTask(task, questions));
  }
  archived.sort(compareHistoryEntries);

  return {
    total: attention.length + open.length + history.length,
    attention,
    open,
    history,
    archived,
  };
}

/**
 * Visual and accessible presentation for a classified task state.
 * `in_review` and actively executing states render as distinct icons only (no inline status text);
 * hover/focus tooltips and screen readers still expose their full meaning.
 */
export function describeLeaderTaskState(
  entry: ClassifiedLeaderTask,
  lookup: {
    agent: (
      id: string | null | undefined,
    ) => { machineId: string | null } | undefined;
    machineName?: (id: string) => string | undefined;
  },
): LeaderTaskStatePresentation {
  const { task, kind } = entry;
  switch (kind) {
    case "review":
    case "review_parent":
      return {
        visual: "review_icon",
        inlineLabel: undefined,
        tone: "warning",
        meaning: uiText("taskInReview"),
      };
    case "running":
      return {
        visual: "running_icon",
        inlineLabel: undefined,
        tone: "blue",
        meaning: uiText("taskRunRunning"),
      };
    case "starting":
      return {
        visual: "running_icon",
        inlineLabel: undefined,
        tone: "blue",
        meaning: uiText("runStarting"),
      };
    case "question":
      return {
        visual: "text",
        inlineLabel: uiText("leaderTaskNeedsReply"),
        tone: "warningInk",
        meaning: uiText("leaderTaskNeedsReply"),
      };
    case "blocked_decision":
      return {
        visual: "text",
        inlineLabel: uiText("leaderTaskNeedsDecision"),
        tone: "red",
        meaning: uiText("taskBlockedNeedsDecision"),
      };
    case "failed":
      return {
        visual: "text",
        inlineLabel: uiText("failed"),
        tone: "red",
        meaning: uiText("failed"),
      };
    case "queued": {
      let meaning = uiText("taskRunQueued");
      if (task.queueReason === "machine_offline") {
        const executor = executorOf(task);
        const machineId = executor
          ? lookup.agent(executor)?.machineId
          : undefined;
        const machine = machineId ? lookup.machineName?.(machineId) : undefined;
        if (machine) meaning = uiText("taskQueuedForMachine", { machine });
      }
      return {
        visual: "text",
        inlineLabel: uiText("taskRunQueued"),
        tone: "muted",
        meaning,
      };
    }
    case "blocked":
      return {
        visual: "text",
        inlineLabel: uiText("taskBlocked"),
        tone: "red",
        meaning: uiText("taskBlocked"),
      };
    case "stopped":
      return {
        visual: "text",
        inlineLabel: uiText("taskRunStopped"),
        tone: "muted",
        meaning: uiText("taskRunStopped"),
      };
    case "paused":
      return {
        visual: "text",
        inlineLabel: uiText("leaderTaskPaused"),
        tone: "muted",
        meaning: uiText("leaderTaskPaused"),
      };
    case "waiting": {
      const wait = task.waitingOn?.[0];
      const meaning = wait
        ? task.waitingOn && task.waitingOn.length > 1
          ? uiText("taskWaitingForMore", {
              number: wait.number,
              more: task.waitingOn.length - 1,
            })
          : uiText("taskWaitingForNumber", { number: wait.number })
        : uiText("waitingForPrerequisites");
      return {
        visual: "text",
        inlineLabel: uiText("leaderTaskWaitingShort"),
        tone: "muted",
        meaning,
      };
    }
    case "todo":
      return {
        visual: "text",
        inlineLabel: uiText("taskToDo"),
        tone: "muted",
        meaning: uiText("taskToDo"),
      };
    case "backlog":
      return {
        visual: "text",
        inlineLabel: uiText("backlog"),
        tone: "faint",
        meaning: uiText("backlog"),
      };
    case "done":
      return {
        visual: "text",
        inlineLabel: statusName("done"),
        tone: "green",
        meaning: statusName("done"),
      };
    case "cancelled":
      return {
        visual: "text",
        inlineLabel: statusName("cancelled"),
        tone: "muted",
        meaning: statusName("cancelled"),
      };
  }
}

/**
 * Formats either the current run's elapsed duration (no "ago") for actively executing tasks,
 * or relative last-update time (with "ago" / "前") for everything else.
 */
export function formatLeaderTaskTime(
  entry: ClassifiedLeaderTask,
  now: number,
): LeaderTaskTime {
  const isRunDuration = entry.kind === "running" || entry.kind === "starting";
  const since =
    (isRunDuration ? entry.task.runStartedAt : entry.task.lastActivityAt) ??
    entry.task.updatedAt;
  const minutes = Math.floor(Math.max(0, now - since) / 60_000);

  if (isRunDuration) {
    if (minutes < 1) {
      return { label: uiText("taskUnderOneMinute"), isRunDuration: true };
    }
    if (minutes < 60) {
      return {
        label: uiText("taskMinutes", { count: minutes }),
        isRunDuration: true,
      };
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
      return {
        label: uiText("taskHours", { count: hours }),
        isRunDuration: true,
      };
    }
    return {
      label: uiText("subDays", { n: Math.floor(hours / 24) }),
      isRunDuration: true,
    };
  }

  if (minutes < 1) {
    return { label: uiText("taskJustNow"), isRunDuration: false };
  }
  if (minutes < 60) {
    return {
      label: uiText("taskAgo", {
        time: uiText("taskMinutes", { count: minutes }),
      }),
      isRunDuration: false,
    };
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return {
      label: uiText("taskAgo", {
        time: uiText("taskHours", { count: hours }),
      }),
      isRunDuration: false,
    };
  }
  return {
    label: uiText("taskAgo", {
      time: uiText("subDays", { n: Math.floor(hours / 24) }),
    }),
    isRunDuration: false,
  };
}
