/** Task activity is ordered oldest first. These rules never read or change inbox rows. */
import {
  commentEntry,
  commentForExecutor,
  statusEntry,
  type InboxItemKind,
  type InboxReview,
  type TaskCommentKind,
} from "@yuki/client-contracts";
import { isQuestionComment } from "./questions";
import { finished, workable } from "./status";

export interface InboxActivity {
  id: string;
  kind: string;
  /** The run the entry is about, for `run_*` activities. */
  runId?: string | null | undefined;
  actor: "user" | "agent" | "system";
  /** The agent, when the actor is one. It may have been deleted since. */
  agentId: string | null;
  body: string | null;
  data: Record<string, unknown>;
  /** Semantic comment category classified from the linked chat message (`taskCommentKind`). */
  commentKind?: TaskCommentKind | undefined;
  at: number;
}

/** What the board knows about a task, enough to decide its inbox row. Newest activity last. */
export interface InboxTaskFacts {
  id: string;
  number: number;
  title: string;
  status: string;
  archived: boolean;
  plan?: boolean;
  conversationId: string | null;
  /** The task's current executor agent id, when it has one. */
  executorAgentId?: string | null | undefined;
  /** The question still waiting, when one is. */
  question: { id: string; prompt: string } | null;
  activities: readonly InboxActivity[];
}

export interface InboxNote {
  id: string;
  taskId: string | null;
  kind: InboxItemKind;
  /** Stable id of the event. The same one does not mark the row unread again. */
  sourceId: string;
  title: string;
  number: number | null;
  detail: string;
  status: string | null;
  actorAgentId: string | null;
  conversationId: string | null;
  messageId: string | null;
  at: number;
}

type InboxDecision =
  | { type: "none" }
  | { type: "archive" }
  | { type: "note"; note: InboxNote };

const isExecutorRunStart = (activity: InboxActivity): boolean =>
  activity.actor === "system" &&
  (activity.kind === "run_queued" || activity.kind === "run_started");

/**
 * Exhaustive decision on whether a comment category is routine execution traffic rather than
 * something that needs the user's attention. Switching over `TaskCommentKind` forces every new
 * comment kind added to `@yuki/client-contracts` to be explicitly classified here.
 */
function isRoutineCommentKind(kind: TaskCommentKind): boolean {
  switch (kind) {
    case "executor_progress":
    case "worker_message":
    case "leader_directive":
      return true;
    case "report":
    case "leader_note":
    case "reviewer":
    case "general":
      return false;
  }
}

const isExecutorRunEnd = (activity: InboxActivity): boolean =>
  activity.actor === "system" &&
  (activity.kind === "run_completed" ||
    activity.kind === "run_failed" ||
    activity.kind === "run_interrupted");

/**
 * Whether an executor run is already open at each activity index. Distinguishes a user reply
 * steered into an active run from a comment left while idle whose follow-up run failed to queue.
 */
function executorRunActiveAt(activities: readonly InboxActivity[]): boolean[] {
  const active = new Array<boolean>(activities.length);
  const openRuns = new Set<string>();
  let anonOpen = false;
  for (let index = 0; index < activities.length; index++) {
    const entry = activities[index]!;
    if (isExecutorRunStart(entry)) {
      if (
        entry.runId !== undefined &&
        entry.runId !== null &&
        entry.runId !== ""
      ) {
        openRuns.add(entry.runId);
      } else {
        anonOpen = true;
      }
    } else if (isExecutorRunEnd(entry)) {
      if (
        entry.runId !== undefined &&
        entry.runId !== null &&
        entry.runId !== ""
      ) {
        openRuns.delete(entry.runId);
      } else {
        anonOpen = false;
        openRuns.clear();
      }
    }
    active[index] = openRuns.size > 0 || anonOpen;
  }
  return active;
}

/**
 * Whether an activity settles earlier inbox items on this task so they should be archived rather
 * than kept open or resurrected. Never clears a task while an `ask_user` question is still waiting.
 */
function clearsEarlierEvents(
  task: InboxTaskFacts,
  activity: InboxActivity,
  activeRun: boolean,
): boolean {
  if (task.question !== null) {
    return false;
  }
  if (isExecutorRunStart(activity)) {
    return true;
  }
  if (isQuestionComment(activity)) {
    return true;
  }
  if (
    activity.kind === "comment" &&
    activity.actor === "user" &&
    activeRun &&
    workable(task.status) &&
    commentForExecutor(
      commentEntry(activity.data),
      task.executorAgentId ?? null,
    )
  ) {
    return true;
  }
  if (activity.kind === "status") {
    const move = statusEntry(activity.data);
    if (
      (move?.from === "in_review" &&
        (move.to === "in_progress" || move.to === "todo")) ||
      move?.from === "later" ||
      move?.to === "later"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * What the task's latest relevant activity means for its row. The person's own actions never open
 * a row. Done, cancelled, later and archived tasks leave. Once an executor run starts or resumes
 * (or a question is settled, an active run is steered by the user, or a review is moved back to
 * work) with no question still waiting, earlier handled items are archived instead of staying open.
 */
export function eventFromTask(task: InboxTaskFacts): InboxDecision {
  if (task.archived || finished(task.status) || task.status === "later") {
    return { type: "archive" };
  }
  const activeRun = executorRunActiveAt(task.activities);
  for (let index = task.activities.length - 1; index >= 0; index--) {
    const activity = task.activities[index];
    if (!activity) {
      continue;
    }
    if (activity.actor !== "user") {
      const note = noteOf(task, activity);
      if (note) {
        return { type: "note", note };
      }
    }
    if (clearsEarlierEvents(task, activity, activeRun[index] ?? false)) {
      return { type: "archive" };
    }
  }
  return { type: "none" };
}

function noteOf(
  task: InboxTaskFacts,
  activity: InboxActivity,
): InboxNote | null {
  const base = {
    id: task.id,
    taskId: task.id,
    title: task.title,
    number: task.number,
    status: task.status,
    // Whose action the row is: an agent's, or nobody's (the system's own change, a draft).
    actorAgentId: activity.actor === "agent" ? activity.agentId : null,
    conversationId: task.conversationId,
    messageId: null,
    at: activity.at,
  };
  if (activity.kind === "run_failed" || activity.kind === "run_interrupted") {
    return {
      ...base,
      kind: "failed",
      sourceId: activity.id,
      detail: (activity.body?.trim() ?? "") || "A run failed",
    };
  }
  if (
    activity.kind === "comment" &&
    activity.actor === "agent" &&
    !isQuestionComment(activity) &&
    !isRoutineCommentKind(activity.commentKind ?? "general")
  ) {
    return {
      ...base,
      kind: "comment",
      sourceId: activity.id,
      detail: (activity.body?.trim() ?? "") || "A new comment",
    };
  }
  if (isQuestionComment(activity) && task.question) {
    return {
      ...base,
      kind: "question",
      sourceId: `question:${task.question.id}`,
      detail: task.question.prompt,
      messageId: task.question.id,
    };
  }
  if (activity.kind === "status") {
    const move = statusEntry(activity.data);
    if (move?.to === "in_review") {
      return {
        ...base,
        kind: "review",
        sourceId: activity.id,
        detail: "Ready for review",
      };
    }
    if (move?.reason === "dependency_cancelled") {
      return {
        ...base,
        kind: "blocked",
        sourceId: activity.id,
        detail: "A task it waits on was cancelled",
      };
    }
    if (move?.to === "blocked" && task.question) {
      return {
        ...base,
        kind: "question",
        sourceId: `question:${task.question.id}`,
        detail: task.question.prompt,
        messageId: task.question.id,
        at: activity.at,
      };
    }
  }
  if (activity.kind === "created" && activity.actor === "agent") {
    const createdStatus =
      typeof activity.data.status === "string"
        ? activity.data.status
        : task.status;
    if (createdStatus !== "backlog") {
      return null;
    }
    return {
      ...base,
      kind: "created",
      sourceId: activity.id,
      detail: "Created a task",
    };
  }
  return null;
}

/** A submission and the status change that made it reviewable are both part of its identity.
 * Re-entering review or submitting again invalidates buttons on older devices. */
export function reviewFromTask(task: InboxTaskFacts): InboxReview | undefined {
  if (task.archived || task.plan === true || task.status !== "in_review") {
    return;
  }
  const moveIndex = task.activities.findLastIndex(
    (a) => a.kind === "status" || a.kind === "created",
  );
  const move = task.activities[moveIndex];
  if (!move) {
    return;
  }
  let report: InboxActivity | undefined;
  for (let i = task.activities.length - 1; i >= 0; i--) {
    const entry = task.activities[i];
    if (!entry) {
      continue;
    }
    if (entry.commentKind === "report") {
      report = entry;
      break;
    }
    if (isExecutorRunStart(entry)) {
      // A reply has queued more work but the run has yet to move the task to in_progress.
      if (i > moveIndex) {
        return;
      }
      break;
    }
    if (entry.kind === "status" && entry !== move) {
      break;
    }
  }
  const summary = (report?.body ?? move.body ?? "").trim();
  return {
    id: `review:${move.id}:${report?.id ?? ""}`,
    taskId: task.id,
    summary: summary === "" ? task.title : summary,
    at: Math.max(move.at, report?.at ?? 0),
  };
}

export interface InboxReminder {
  unread: boolean;
  snoozeUntil: number | null;
  held: number;
  woke: "due" | null;
  surfacedAt: number;
}

/** Only a failure or a question interrupts an active snooze. */
export function reminderFor(
  note: InboxNote,
  current: InboxReminder | undefined,
  now: number,
): InboxReminder {
  if (current && current.snoozeUntil !== null && current.snoozeUntil > now) {
    if (note.kind !== "failed" && note.kind !== "question") {
      return { ...current, held: current.held + 1 };
    }
    return {
      unread: true,
      snoozeUntil: null,
      held: current.held,
      woke: null,
      surfacedAt: now,
    };
  }
  return {
    unread: true,
    snoozeUntil: null,
    held: 0,
    woke: null,
    surfacedAt: note.at,
  };
}
