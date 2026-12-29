import {
  type BoardTaskView,
  type InboxItemView,
  type InteractionView,
  compareTaskPinned,
  executorOf,
  isExecutingRunStatus,
} from "@yuki/client-contracts";

import type { LinearStatusKind } from "../../components/status-dot";
import { uiText } from "../../i18n";
import { isWaiting } from "../tasks/facts";
import { statusName, taskNeedsAttention } from "../tasks/status";

export type LeaderTaskGroup = "attention" | "running" | "queued" | "history";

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
  | "later"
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

export function linearKindOf(kind: LeaderTaskStateKind): LinearStatusKind {
  switch (kind) {
    case "running":
    case "starting":
      return "running";
    case "review":
    case "review_parent":
      return "review";
    case "question":
      return "question";
    case "failed":
    case "blocked_decision":
      return "failed";
    case "blocked":
      return "blocked";
    case "queued":
    case "waiting":
    case "backlog":
      return "queued";
    case "paused":
      return "paused";
    case "stopped":
      return "stopped";
    case "todo":
      return "todo";
    case "later":
      return "later";
    case "done":
      return "done";
    case "cancelled":
      return "cancelled";
  }
}

export interface ClassifiedLeaderTask {
  task: BoardTaskView;
  group: LeaderTaskGroup;
  kind: LeaderTaskStateKind;
  rank: number;
  archived?: boolean;
}

export interface LeaderTaskPartitions {
  /** Total non-archived tasks belonging to this Leader conversation. */
  total: number;
  /** Active non-ended tasks (attention + running + queued). */
  active: number;
  attention: ClassifiedLeaderTask[];
  running: ClassifiedLeaderTask[];
  queued: ClassifiedLeaderTask[];
  includesOtherStates: boolean;
  history: ClassifiedLeaderTask[];
  archived: ClassifiedLeaderTask[];
}

export interface LeaderTaskStatePresentation {
  /** Optional short state word or live progress note shown on the secondary metadata line. */
  inlineLabel: string | undefined;
  /** Semantic tone for the secondary-line state word (kept quiet; red only for failures/decisions). */
  inlineTone: LeaderTaskTone;
  /** Semantic tone for the left 16px 1.5px linear status glyph. */
  iconTone: LeaderTaskTone;
  /** Full status meaning for hover/focus tooltip and screen readers. */
  meaning: string;
}

export interface LeaderTaskTime {
  /** Full human-readable duration or relative age for tooltips and screen readers. */
  label: string;
  /** Compact fixed-rhythm tabular stamp for the right edge of line 1 (`6m`, `2h`, `<1m`, `1d`). */
  shortLabel: string;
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
    if (item.status !== "pending") {
      continue;
    }
    if (item.taskId !== undefined && item.taskId !== "") {
      taskIds.add(item.taskId);
    } else if (item.sessionId !== "") {
      sessionIds.add(item.sessionId);
    }
  }
  return { taskIds, sessionIds };
}

function hasPendingQuestion(
  task: BoardTaskView,
  questions: LeaderTaskQuestionIndex,
): boolean {
  if (task.nextAction === "answer_question" || questions.taskIds.has(task.id)) {
    return true;
  }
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
 * - Genuinely executing tasks (`in_progress` with `running` / `starting`) go to `running`.
 * - Generic `blocked`, queued, paused, stopped, waiting, todo, and backlog tasks go to `queued`.
 */
export function classifyLeaderTask(
  task: BoardTaskView,
  questions: LeaderTaskQuestionIndex | undefined,
  archived = false,
  activeSwarmTaskIds?: ReadonlySet<string>,
): ClassifiedLeaderTask {
  const base = archived ? { archived: true } : {};
  if (task.status === "done") {
    return { task, group: "history", kind: "done", rank: 0, ...base };
  }
  if (task.status === "cancelled") {
    return { task, group: "history", kind: "cancelled", rank: 0, ...base };
  }
  if (task.status === "later") {
    if (isExecutingRunStatus(task.runStatus)) {
      return {
        task,
        group: "running",
        kind: task.runStatus === "starting" ? "starting" : "running",
        rank: task.runStatus === "running" ? 0 : 1,
        ...base,
      };
    }
    return { task, group: "queued", kind: "later", rank: 6, ...base };
  }
  if (questions && hasPendingQuestion(task, questions)) {
    return { task, group: "attention", kind: "question", rank: 0, ...base };
  }
  if (task.status === "in_review") {
    if (taskNeedsAttention(task)) {
      return { task, group: "attention", kind: "review", rank: 1, ...base };
    }
    return { task, group: "queued", kind: "review_parent", rank: 8, ...base };
  }
  if (task.status === "blocked" && hasCancelledDependency(task)) {
    return {
      task,
      group: "attention",
      kind: "blocked_decision",
      rank: 2,
      ...base,
    };
  }
  if (task.status === "in_progress" && task.runStatus === "failed") {
    return { task, group: "attention", kind: "failed", rank: 3, ...base };
  }
  if (
    task.status === "in_progress" &&
    (isExecutingRunStatus(task.runStatus) ||
      activeSwarmTaskIds?.has(task.id) === true)
  ) {
    return {
      task,
      group: "running",
      kind: task.runStatus === "starting" ? "starting" : "running",
      rank: task.runStatus === "starting" ? 1 : 0,
      ...base,
    };
  }
  if (task.status === "in_progress" && task.runStatus === "queued") {
    return { task, group: "queued", kind: "queued", rank: 0, ...base };
  }
  if (task.status === "blocked") {
    return { task, group: "queued", kind: "blocked", rank: 1, ...base };
  }
  if (task.status === "in_progress" && task.runStatus === "interrupted") {
    return { task, group: "queued", kind: "stopped", rank: 2, ...base };
  }
  if (task.status === "in_progress") {
    return { task, group: "queued", kind: "paused", rank: 3, ...base };
  }
  if (isWaiting(task)) {
    return { task, group: "queued", kind: "waiting", rank: 4, ...base };
  }
  if (task.status === "todo") {
    return { task, group: "queued", kind: "todo", rank: 5, ...base };
  }
  return { task, group: "queued", kind: "backlog", rank: 7, ...base };
}

function compareActiveEntries(
  a: ClassifiedLeaderTask,
  b: ClassifiedLeaderTask,
): number {
  return (
    compareTaskPinned(a.task, b.task) ||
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
  /** Needs You owns questions and actions. Keep the task’s actual run state here. */
  progressOnly?: boolean;
  /** Swarm task IDs with active workers (keeps them in `running` even when Coordinator is idle). */
  activeSwarmTaskIds?: ReadonlySet<string> | undefined;
}): LeaderTaskPartitions {
  const questions =
    params.progressOnly === true
      ? undefined
      : buildQuestionIndex(params.inboxItems, params.pendingInteractions);
  const seen = new Set<string>();
  const attention: ClassifiedLeaderTask[] = [];
  const running: ClassifiedLeaderTask[] = [];
  const queued: ClassifiedLeaderTask[] = [];
  const history: ClassifiedLeaderTask[] = [];

  for (const task of params.tasks) {
    if (!isLeaderChatTask(task, params.conversationId) || seen.has(task.id)) {
      continue;
    }
    seen.add(task.id);
    const entry = classifyLeaderTask(
      task,
      questions,
      false,
      params.activeSwarmTaskIds,
    );
    if (entry.group === "attention") {
      attention.push(entry);
    } else if (entry.group === "running") {
      running.push(entry);
    } else if (entry.group === "queued") {
      queued.push(entry);
    } else {
      history.push(entry);
    }
  }

  attention.sort(compareActiveEntries);
  running.sort(compareActiveEntries);
  queued.sort(compareActiveEntries);
  history.sort(compareHistoryEntries);

  const archived: ClassifiedLeaderTask[] = [];
  for (const task of params.archived) {
    if (!isLeaderChatTask(task, params.conversationId) || seen.has(task.id)) {
      continue;
    }
    seen.add(task.id);
    archived.push(classifyLeaderTask(task, questions, true));
  }
  archived.sort(compareHistoryEntries);

  const includesOtherStates = Boolean(params.progressOnly && attention.length);
  const active = attention.length + running.length + queued.length;
  return {
    total: active + history.length,
    active,
    attention: includesOtherStates ? [] : attention,
    running,
    includesOtherStates,
    queued: includesOtherStates ? [...attention, ...queued] : queued,
    history,
    archived,
  };
}

function runningProgressNote(task: BoardTaskView): string | undefined {
  if (task.subtasks && task.subtasks.total > 0) {
    return `${task.subtasks.done}/${task.subtasks.total}`;
  }
  return undefined;
}

/**
 * Visual and accessible presentation for a classified task state under the Cindy grouped ledger.
 * Semantic colour lives in the left 16px linear status icon; secondary-line status words stay
 * neutral (`mutedInk` / `faint`) except for failure/decision states (`red`).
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
        inlineLabel: uiText("taskInReview"),
        inlineTone: "mutedInk",
        iconTone: "warning",
        meaning: uiText("taskInReview"),
      };
    case "running": {
      const progress = runningProgressNote(task);
      return {
        inlineLabel: progress,
        inlineTone: "muted",
        iconTone: "blue",
        meaning:
          progress !== undefined && progress !== ""
            ? `${uiText("taskRunRunning")} · ${progress}`
            : uiText("taskRunRunning"),
      };
    }
    case "starting": {
      const progress = runningProgressNote(task) ?? uiText("starting");
      return {
        inlineLabel: progress,
        inlineTone: "muted",
        iconTone: "blue",
        meaning: uiText("runStarting"),
      };
    }
    case "question":
      return {
        inlineLabel: uiText("leaderTaskNeedsReply"),
        inlineTone: "mutedInk",
        iconTone: "warning",
        meaning: uiText("leaderTaskNeedsReply"),
      };
    case "blocked_decision":
      return {
        inlineLabel: uiText("leaderTaskNeedsDecision"),
        inlineTone: "red",
        iconTone: "red",
        meaning: uiText("taskBlockedNeedsDecision"),
      };
    case "failed":
      return {
        inlineLabel: uiText("failed"),
        inlineTone: "red",
        iconTone: "red",
        meaning: uiText("failed"),
      };
    case "queued": {
      let meaning = uiText("taskRunQueued");
      if (task.queueReason === "machine_offline") {
        const executor = executorOf(task);
        const machineId =
          executor !== null && executor !== ""
            ? lookup.agent(executor)?.machineId
            : undefined;
        const machine =
          machineId !== undefined && machineId !== null && machineId !== ""
            ? lookup.machineName?.(machineId)
            : undefined;
        if (machine !== undefined && machine !== "") {
          meaning = uiText("taskQueuedForMachine", { machine });
        }
      }
      return {
        inlineLabel: uiText("taskRunQueued"),
        inlineTone: "faint",
        iconTone: "faint",
        meaning,
      };
    }
    case "blocked":
      return {
        inlineLabel: uiText("taskBlocked"),
        inlineTone: "faint",
        iconTone: "faint",
        meaning: uiText("taskBlocked"),
      };
    case "stopped":
      return {
        inlineLabel: uiText("taskRunStopped"),
        inlineTone: "faint",
        iconTone: "faint",
        meaning: uiText("taskRunStopped"),
      };
    case "paused":
      return {
        inlineLabel: uiText("leaderTaskPaused"),
        inlineTone: "faint",
        iconTone: "faint",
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
        inlineLabel: uiText("leaderTaskWaitingShort"),
        inlineTone: "faint",
        iconTone: "faint",
        meaning,
      };
    }
    case "todo":
      return {
        inlineLabel: uiText("taskToDo"),
        inlineTone: "faint",
        iconTone: "faint",
        meaning: uiText("taskToDo"),
      };
    case "later":
      return {
        inlineLabel: uiText("taskLater"),
        inlineTone: "faint",
        iconTone: "muted",
        meaning: uiText("taskLater"),
      };
    case "backlog":
      return {
        inlineLabel: uiText("backlog"),
        inlineTone: "faint",
        iconTone: "faint",
        meaning: uiText("backlog"),
      };
    case "done":
      return {
        inlineLabel: statusName("done"),
        inlineTone: "faint",
        iconTone: "faint",
        meaning:
          entry.archived === true
            ? `${uiText("archivedLabel")} · ${statusName("done")}`
            : statusName("done"),
      };
    case "cancelled":
      return {
        inlineLabel: statusName("cancelled"),
        inlineTone: "faint",
        iconTone: "faint",
        meaning:
          entry.archived === true
            ? `${uiText("archivedLabel")} · ${statusName("cancelled")}`
            : statusName("cancelled"),
      };
  }
}

/**
 * Formats both full human-readable duration/age (for tooltips & screen readers) and a compact
 * tabular stamp (`<1m`, `6m`, `2h`, `1d`) for the right edge of line 1.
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
      return {
        label: uiText("taskUnderOneMinute"),
        shortLabel: uiText("leaderTaskUnderOneMinShort"),
        isRunDuration: true,
      };
    }
    if (minutes < 60) {
      return {
        label: uiText("taskMinutes", { count: minutes }),
        shortLabel: uiText("leaderTaskMinShort", { count: minutes }),
        isRunDuration: true,
      };
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
      return {
        label: uiText("taskHours", { count: hours }),
        shortLabel: uiText("leaderTaskHourShort", { count: hours }),
        isRunDuration: true,
      };
    }
    const days = Math.floor(hours / 24);
    return {
      label: uiText("subDays", { n: days }),
      shortLabel: uiText("leaderTaskDayShort", { count: days }),
      isRunDuration: true,
    };
  }

  if (minutes < 1) {
    return {
      label: uiText("taskJustNow"),
      shortLabel: uiText("leaderTaskJustNowShort"),
      isRunDuration: false,
    };
  }
  if (minutes < 60) {
    return {
      label: uiText("taskAgo", {
        time: uiText("taskMinutes", { count: minutes }),
      }),
      shortLabel: uiText("leaderTaskMinShort", { count: minutes }),
      isRunDuration: false,
    };
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return {
      label: uiText("taskAgo", {
        time: uiText("taskHours", { count: hours }),
      }),
      shortLabel: uiText("leaderTaskHourShort", { count: hours }),
      isRunDuration: false,
    };
  }
  const days = Math.floor(hours / 24);
  return {
    label: uiText("taskAgo", {
      time: uiText("subDays", { n: days }),
    }),
    shortLabel: uiText("leaderTaskDayShort", { count: days }),
    isRunDuration: false,
  };
}
