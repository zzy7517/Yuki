/*
 * The inbox: one folded row per task, plus independent drafts, reports and schedules, kept on the host.
 *
 * A person's own actions never open a row. Newly created tasks that start right away (`todo`) do
 * not open a row, and starting or resuming an executor run (or continuing after review, answering
 * a question, or steering an active run) archives the handled row without resurrecting older
 * events. Still-pending questions, failures, reviews, unaddressed comments, and separate draft
 * rows stay open. Several things happening to one task fold into the row, which shows the latest
 * event. The row's title, number and status follow the task as it is now, even when that change
 * is not a new event (such as renaming or moving a failed task to blocked). That refresh does not
 * mark the row unread, move it, or wake a snooze. Snooze hides it and holds the count; a failed
 * run or a new question brings it back early. Accepting, cancelling, or archiving the task
 * archives the row. A later event opens a new unread row. Nothing is deleted.
 */
import type {
  InboxItemKind,
  InboxReview,
  InboxItemView,
  TaskCommentKind,
} from "@yuki/client-contracts";
import {
  commentEntry,
  commentForExecutor,
  statusEntry,
} from "@yuki/client-contracts";
import type { TaskBoard } from "./board";
import type { TaskQuestions } from "./questions";
import { executorOf } from "./store";
import type { Row, Store } from "../store";
import { isQuestionComment } from "./questions";
import { finished, FINISHED_SQL, workable } from "./status";

export type InboxKind = InboxItemKind;

type InboxView = "open" | "unread" | "archived" | "snoozed" | "all";

export type { InboxItemView };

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

interface InboxNote {
  id: string;
  taskId: string | null;
  kind: InboxKind;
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
      if (entry.runId) openRuns.add(entry.runId);
      else anonOpen = true;
    } else if (isExecutorRunEnd(entry)) {
      if (entry.runId) openRuns.delete(entry.runId);
      else {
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
  if (task.question !== null) return false;
  if (isExecutorRunStart(activity)) return true;
  if (isQuestionComment(activity)) return true;
  if (
    activity.kind === "comment" &&
    activity.actor === "user" &&
    activeRun &&
    workable(task.status) &&
    commentForExecutor(
      commentEntry(activity.data),
      task.executorAgentId ?? null,
    )
  )
    return true;
  if (activity.kind === "status") {
    const move = statusEntry(activity.data);
    if (
      (move?.from === "in_review" &&
        (move.to === "in_progress" || move.to === "todo")) ||
      move?.from === "later" ||
      move?.to === "later"
    )
      return true;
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
  if (task.archived || finished(task.status) || task.status === "later")
    return { type: "archive" };
  const activeRun = executorRunActiveAt(task.activities);
  for (let index = task.activities.length - 1; index >= 0; index--) {
    const activity = task.activities[index]!;
    if (activity.actor !== "user") {
      const note = noteOf(task, activity);
      if (note) return { type: "note", note };
    }
    if (clearsEarlierEvents(task, activity, activeRun[index]!))
      return { type: "archive" };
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
    messageId: null as string | null,
    at: activity.at,
  };
  if (activity.kind === "run_failed" || activity.kind === "run_interrupted") {
    return {
      ...base,
      kind: "failed",
      sourceId: activity.id,
      detail: activity.body?.trim() || "A run failed",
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
      detail: activity.body?.trim() || "A new comment",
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
    if (createdStatus !== "backlog") return null;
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
function reviewOf(task: InboxTaskFacts): InboxReview | undefined {
  if (task.archived || task.plan || task.status !== "in_review") return;
  const moveIndex = task.activities.findLastIndex(
    (a) => a.kind === "status" || a.kind === "created",
  );
  const move = task.activities[moveIndex];
  if (!move) return;
  let report: InboxActivity | undefined;
  for (let i = task.activities.length - 1; i >= 0; i--) {
    const entry = task.activities[i];
    if (!entry) continue;
    if (entry.commentKind === "report") {
      report = entry;
      break;
    }
    if (isExecutorRunStart(entry)) {
      // A reply has queued more work but the run has yet to move the task to in_progress.
      if (i > moveIndex) return;
      break;
    }
    if (entry.kind === "status" && entry !== move) break;
  }
  return {
    id: `review:${move.id}:${report?.id ?? ""}`,
    taskId: task.id,
    summary: report?.body?.trim() || task.title,
    at: Math.max(move.at, report?.at ?? 0),
  };
}

interface InboxRecord extends Row {
  id: string;
  task_id: string | null;
  kind: string;
  unread: number;
  archived: number;
  snooze_until: number | null;
  held: number;
  woke: string | null;
  title: string;
  number: number | null;
  detail: string;
  status: string | null;
  actor_agent: string | null;
  conversation_id: string | null;
  message_id: string | null;
  source_id: string | null;
  at: number;
  surfaced_at: number;
}

const viewOf = (row: InboxRecord): InboxItemView => ({
  id: row.id,
  ...(row.id.startsWith("report:") ? { report: true } : {}),
  taskId: row.task_id,
  kind: row.kind as InboxKind,
  unread: row.unread === 1,
  archived: row.archived === 1,
  snoozeUntil: row.snooze_until,
  held: row.held,
  woke: row.woke === "due" ? "due" : null,
  title: row.title,
  number: row.number,
  detail: row.detail,
  status: row.status,
  actorAgentId: row.actor_agent,
  conversationId: row.conversation_id,
  messageId: row.message_id,
  at: row.at,
  surfacedAt: row.surfaced_at,
});

/**
 * The inbox table. `list` and the unread count wake anything whose snooze has run out, so a
 * reader never sees a row that should already be back.
 *
 * A write and the telling of it are one thing: whichever of these methods changes a row says so
 * through `onChange`, so no caller has to remember to publish the inbox after it.
 */
export class TaskInbox {
  readonly #store: Store;
  readonly #now: () => number;
  readonly #onChange: (() => void) | undefined;

  constructor(store: Store, now?: () => number, onChange?: () => void) {
    this.#store = store;
    this.#now = now ?? Date.now;
    this.#onChange = onChange;
  }

  /** The rows moved: tell whoever is looking. Called once per change, by what made it. */
  #changed(): void {
    this.#onChange?.();
  }

  /** Bring back rows whose snooze has run out. The ids that came back. */
  wakeDue(now = this.#now()): string[] {
    const due = this.#store.all<{ id: string }>(
      `SELECT id FROM inbox_item
        WHERE archived = 0 AND snooze_until IS NOT NULL AND snooze_until <= ?`,
      now,
    );
    if (due.length === 0) return [];
    this.#store.run(
      `UPDATE inbox_item
          SET snooze_until = NULL, unread = 1, woke = 'due', surfaced_at = ?
        WHERE archived = 0 AND snooze_until IS NOT NULL AND snooze_until <= ?`,
      now,
      now,
    );
    this.#changed();
    return due.map((row) => row.id);
  }

  unreadCount(now = this.#now()): number {
    this.wakeDue(now);
    return (
      this.#store.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM inbox_item
          WHERE archived = 0 AND unread = 1
            AND (snooze_until IS NULL OR snooze_until <= ?)`,
        now,
      )?.n ?? 0
    );
  }

  list(
    view: InboxView = "open",
    kind?: InboxKind,
    now = this.#now(),
  ): InboxItemView[] {
    this.wakeDue(now);
    const kindSql = kind ? " AND kind = ?" : "";
    const params: (string | number)[] = [];
    let where: string;
    if (view === "all") where = "1 = 1";
    else if (view === "archived") where = "archived = 1";
    else if (view === "snoozed") {
      where = "archived = 0 AND snooze_until > ?";
      params.push(now);
    } else {
      where = "archived = 0 AND (snooze_until IS NULL OR snooze_until <= ?)";
      params.push(now);
      if (view === "unread") where += " AND unread = 1";
    }
    if (kind) params.push(kind);
    return this.#store
      .all<InboxRecord>(
        `SELECT * FROM inbox_item WHERE ${where}${kindSql} ORDER BY surfaced_at DESC, rowid DESC`,
        ...params,
      )
      .map(viewOf);
  }

  get(id: string): InboxItemView | undefined {
    const row = this.#store.get<InboxRecord>(
      "SELECT * FROM inbox_item WHERE id = ?",
      id,
    );
    return row ? viewOf(row) : undefined;
  }

  /** What a task's timeline means for its inbox row, and tell whoever is looking. */
  syncTask(
    taskId: string,
    board: Pick<TaskBoard, "detail" | "isPlan" | "inboxActivities">,
    questions: Pick<TaskQuestions, "waiting">,
  ): void {
    const task = board.detail(taskId);
    if (task === undefined) {
      this.forget(taskId);
      return;
    }
    const waiting = questions.waiting(taskId);
    const reviewRuns = new Set(
      task.runs.filter((run) => run.role === "bug_review").map((r) => r.id),
    );
    this.sync({
      id: task.id,
      number: task.number,
      title: task.title,
      status: task.status,
      archived: task.archivedAt != null,
      plan: task.status === "in_review" && board.isPlan(taskId),
      conversationId: task.conversationId,
      executorAgentId: executorOf(task),
      question: waiting,
      activities: board
        .inboxActivities(taskId)
        .filter((entry) => !entry.runId || !reviewRuns.has(entry.runId))
        .map((entry) => ({
          id: entry.id,
          kind: entry.kind,
          runId: entry.runId,
          actor: entry.actor.kind,
          agentId: entry.actor.agentId,
          body: entry.body,
          data: entry.data,
          commentKind: entry.commentKind,
          at: entry.createdAt,
        })),
    });
  }

  /** Drafts already waiting when the host starts. Later ones arrive through `drafts.listen`. */
  scanDrafts(): void {
    const rows = this.#store.all<{
      id: string;
      conversation_id: string;
      text: string;
      data: string;
      created_at: number;
      deleted_at: number | null;
    }>(
      `SELECT m.id, m.conversation_id, m.text, m.data, m.created_at, c.deleted_at
         FROM message m
         LEFT JOIN conversation c ON c.id = m.conversation_id
        WHERE m.kind = 'task_draft'`,
    );
    for (const row of rows) {
      let title = row.text;
      let discarded = row.deleted_at !== null;
      try {
        const data = JSON.parse(row.data) as {
          title?: string;
          discarded?: boolean;
        };
        if (typeof data.title === "string" && data.title !== "")
          title = data.title;
        discarded = discarded || data.discarded === true;
      } catch {
        // A draft whose data is not JSON still takes a row, under its text.
      }
      this.draft({
        messageId: row.id,
        conversationId: row.conversation_id,
        title,
        at: row.created_at,
        discarded,
      });
    }
    // Reconcile open non-task / report rows whose source draft or conversation is no longer live.
    const stale = this.#store.all<{ id: string }>(
      `SELECT i.id
         FROM inbox_item i
         LEFT JOIN message m ON m.id = i.message_id
         LEFT JOIN conversation c ON c.id = i.conversation_id
        WHERE i.archived = 0
          AND (
            (i.kind = 'draft' AND (m.id IS NULL OR m.kind != 'task_draft' OR c.id IS NULL OR c.deleted_at IS NOT NULL))
            OR (i.conversation_id IS NOT NULL AND (i.task_id IS NULL OR i.id GLOB 'report:*') AND (c.id IS NULL OR c.deleted_at IS NOT NULL))
          )`,
    );
    if (stale.length > 0) this.archive(stale.map((row) => row.id));
  }

  /** Archive open conversation-scoped rows (drafts, schedules, reports) when their chats are hidden. */
  archiveForConversations(
    conversationIds: readonly string[],
    now = this.#now(),
  ): string[] {
    const ids = [...new Set(conversationIds)];
    if (ids.length === 0) return [];
    const matched: string[] = [];
    for (let at = 0; at < ids.length; at += 400) {
      const page = ids.slice(at, at + 400);
      const rows = this.#store.all<{ id: string }>(
        `SELECT id
           FROM inbox_item
          WHERE archived = 0
            AND (task_id IS NULL OR id GLOB 'report:*')
            AND conversation_id IN (${page.map(() => "?").join(", ")})`,
        ...page,
      );
      for (const row of rows) matched.push(row.id);
    }
    return matched.length > 0 ? this.archive(matched, now) : [];
  }

  /**
   * What the person's inbox says waits on them, by task: a question, an acceptance, why a task is
   * blocked, a run to decide about. For the lines a task list says. Read only: no snooze is woken
   * and no row is marked.
   */
  waitingOnUser(
    taskIds: readonly string[],
    now: number = this.#now(),
  ): Map<string, { kind: string; detail: string }[]> {
    const waiting = new Map<string, { kind: string; detail: string }[]>();
    const ids = [...new Set(taskIds)];
    // A list's page is small; the join is still written for any number of ids.
    for (let at = 0; at < ids.length; at += 400) {
      const page = ids.slice(at, at + 400);
      const rows = this.#store.all<{
        task_id: string;
        kind: string;
        detail: string;
      }>(
        `SELECT i.task_id, i.kind, i.detail
           FROM inbox_item i
          WHERE i.archived = 0
            AND (i.snooze_until IS NULL OR i.snooze_until <= ?)
            AND i.kind IN ('question', 'review', 'blocked', 'failed')
            AND i.task_id IN (${page.map(() => "?").join(", ")})
          ORDER BY i.surfaced_at DESC, i.rowid DESC`,
        now,
        ...page,
      );
      for (const row of rows) {
        const listed = waiting.get(row.task_id) ?? [];
        listed.push({ kind: row.kind, detail: row.detail });
        waiting.set(row.task_id, listed);
      }
    }
    return waiting;
  }

  /**
   * Fold one event into the task's row. The same event twice is not a new notification: the
   * row keeps its unread mark, place and snooze, and only the task's current title, number and
   * status are brought up to date. While the row is snoozed, a failure or a new question brings
   * it back; anything else only adds to the count.
   */
  note(note: InboxNote, now = this.#now()): void {
    const current = this.#row(note.id);
    if (current && current.source_id === note.sourceId) {
      this.#refreshFacts(note);
      return;
    }
    if (
      current &&
      current.archived === 0 &&
      current.snooze_until !== null &&
      current.snooze_until > now
    ) {
      if (note.kind === "failed" || note.kind === "question") {
        this.#write(note, {
          unread: 1,
          archived: 0,
          snoozeUntil: null,
          held: current.held,
          woke: null,
          surfacedAt: now,
        });
        return;
      }
      this.#write(note, {
        unread: current.unread,
        archived: 0,
        snoozeUntil: current.snooze_until,
        held: current.held + 1,
        woke: current.woke === "due" ? "due" : null,
        surfacedAt: current.surfaced_at,
      });
      return;
    }
    this.#write(note, {
      unread: 1,
      archived: 0,
      snoozeUntil: null,
      held: 0,
      woke: null,
      surfacedAt: note.at,
    });
  }

  /** A projection rebuilt by sync on startup and every board change, never a second status. */
  readonly #reviews = new Map<string, InboxReview>();

  review(taskId: string): InboxReview | undefined {
    return this.#reviews.get(taskId);
  }

  reviews(): InboxReview[] {
    return [...this.#reviews.values()];
  }

  forget(taskId: string): void {
    this.#reviews.delete(taskId);
    this.archive([taskId]);
    this.#archiveReports(taskId);
  }

  #archiveReports(taskId: string): void {
    const rows = this.#store.all<{ id: string }>(
      "SELECT id FROM inbox_item WHERE id GLOB ? AND task_id = ? AND archived = 0",
      `report:${taskId}:*`,
      taskId,
    );
    this.archive(rows.map((row) => row.id));
  }

  /** What a task's timeline means now. */
  sync(task: InboxTaskFacts, now = this.#now()): void {
    const review = reviewOf(task);
    if (review) this.#reviews.set(task.id, review);
    else this.#reviews.delete(task.id);
    if (task.archived || task.status === "cancelled")
      this.#archiveReports(task.id);
    const decision = eventFromTask(task);
    if (decision.type === "archive") {
      this.archive([task.id], now);
      return;
    }
    if (decision.type === "note") {
      this.note(decision.note, now);
      return;
    }
    const row = this.#row(task.id);
    if (row)
      this.#refreshFacts({
        id: task.id,
        title: task.title,
        number: task.number,
        status: task.status,
        conversationId: task.conversationId,
      });
    if (
      row &&
      row.archived === 0 &&
      ((row.kind === "question" && task.question === null) ||
        row.kind === "created" ||
        row.kind === "comment")
    )
      this.archive([task.id], now);
  }

  /** A draft waiting in a chat. Confirming or discarding it archives the row. */
  draft(
    input: {
      messageId: string;
      conversationId: string;
      title: string;
      at: number;
      discarded?: boolean;
    },
    now = this.#now(),
  ): void {
    const id = `draft:${input.messageId}`;
    if (input.discarded) {
      this.archive([id], now);
      return;
    }
    this.note(
      {
        id,
        taskId: null,
        kind: "draft",
        sourceId: id,
        title: input.title,
        number: null,
        detail: "A draft is waiting",
        status: null,
        actorAgentId: null,
        conversationId: input.conversationId,
        messageId: input.messageId,
        at: input.at,
      },
      now,
    );
  }

  /** A scheduled run that completed or failed in its own standalone conversation. */
  schedule(
    input: {
      runId: string;
      conversationId: string | null;
      messageId?: string | null;
      title: string;
      detail: string;
      status: "succeeded" | "failed";
      actorAgentId: string | null;
      at: number;
    },
    now = this.#now(),
  ): void {
    const id = `schedule:${input.runId}`;
    this.note(
      {
        id,
        taskId: null,
        kind: "schedule",
        sourceId: id,
        title: input.title,
        number: null,
        detail: input.detail,
        status: input.status,
        actorAgentId: input.actorAgentId,
        conversationId: input.conversationId,
        messageId: input.messageId ?? null,
        at: input.at,
      },
      now,
    );
  }

  markRead(
    ids: readonly string[],
    unread: boolean,
    now = this.#now(),
  ): string[] {
    this.wakeDue(now);
    const changed: string[] = [];
    for (const id of ids) {
      const row = this.#row(id);
      if (!row || row.archived === 1) continue;
      if (row.snooze_until !== null && row.snooze_until > now) continue;
      const next = unread ? 1 : 0;
      if (row.unread === next) continue;
      this.#store.run(
        "UPDATE inbox_item SET unread = ? WHERE id = ?",
        next,
        id,
      );
      changed.push(id);
    }
    if (changed.length > 0) this.#changed();
    return changed;
  }

  markAllRead(now = this.#now()): string[] {
    this.wakeDue(now);
    const ids = this.#store
      .all<{ id: string }>(
        `SELECT id FROM inbox_item
          WHERE archived = 0 AND unread = 1
            AND (snooze_until IS NULL OR snooze_until <= ?)`,
        now,
      )
      .map((row) => row.id);
    if (ids.length === 0) return [];
    this.#store.run(
      `UPDATE inbox_item SET unread = 0
        WHERE archived = 0 AND unread = 1
          AND (snooze_until IS NULL OR snooze_until <= ?)`,
      now,
    );
    this.#changed();
    return ids;
  }

  archive(ids: readonly string[], now = this.#now()): string[] {
    const changed: string[] = [];
    for (const id of ids) {
      const row = this.#row(id);
      if (!row || row.archived === 1) continue;
      this.#store.run(
        "UPDATE inbox_item SET archived = 1, snooze_until = NULL WHERE id = ?",
        id,
      );
      changed.push(id);
    }
    void now;
    if (changed.length > 0) this.#changed();
    return changed;
  }

  unarchive(ids: readonly string[]): string[] {
    const changed: string[] = [];
    for (const id of ids) {
      const row = this.#row(id);
      if (!row || row.archived === 0) continue;
      this.#store.run("UPDATE inbox_item SET archived = 0 WHERE id = ?", id);
      changed.push(id);
    }
    if (changed.length > 0) this.#changed();
    return changed;
  }

  /** Archive every open row that is already read. Snoozed rows stay. */
  archiveRead(now = this.#now()): string[] {
    this.wakeDue(now);
    const ids = this.#openIds("AND unread = 0", now);
    return this.archive(ids, now);
  }

  /** Archive every open row whose task is done, cancelled, or itself archived. */
  archiveCompleted(now = this.#now()): string[] {
    this.wakeDue(now);
    const ids = this.#store
      .all<{ id: string }>(
        `SELECT i.id FROM inbox_item i
          JOIN task t ON t.id = i.task_id
          WHERE i.archived = 0
            AND (i.snooze_until IS NULL OR i.snooze_until <= ?)
            AND (t.status IN (${FINISHED_SQL}) OR t.archived_at IS NOT NULL)`,
        now,
      )
      .map((row) => row.id);
    return this.archive(ids, now);
  }

  archiveAll(now = this.#now()): string[] {
    this.wakeDue(now);
    return this.archive(this.#openIds("", now), now);
  }

  snooze(ids: readonly string[], until: number, now = this.#now()): string[] {
    // A time that has already passed is not a snooze: the next read would wake the row
    // at once and put it back unread at the top.
    if (!(until > now)) return [];
    const changed: string[] = [];
    for (const id of ids) {
      const row = this.#row(id);
      if (!row || row.archived === 1) continue;
      this.#store.run(
        `UPDATE inbox_item
            SET snooze_until = ?, held = 0, woke = NULL
          WHERE id = ?`,
        until,
        id,
      );
      changed.push(id);
    }
    if (changed.length > 0) this.#changed();
    return changed;
  }

  /** End a snooze now. The row comes back unread, at the top. */
  wake(ids: readonly string[], now = this.#now()): string[] {
    const changed: string[] = [];
    for (const id of ids) {
      const row = this.#row(id);
      if (!row || row.archived === 1) continue;
      if (row.snooze_until === null || row.snooze_until <= now) continue;
      this.#store.run(
        `UPDATE inbox_item
            SET snooze_until = NULL, unread = 1, woke = NULL, surfaced_at = ?
          WHERE id = ?`,
        now,
        id,
      );
      changed.push(id);
    }
    if (changed.length > 0) this.#changed();
    return changed;
  }

  #openIds(extra: string, now: number): string[] {
    return this.#store
      .all<{ id: string }>(
        `SELECT id FROM inbox_item
          WHERE archived = 0 AND (snooze_until IS NULL OR snooze_until <= ?) ${extra}`,
        now,
      )
      .map((row) => row.id);
  }

  #row(id: string): InboxRecord | undefined {
    return this.#store.get<InboxRecord>(
      "SELECT * FROM inbox_item WHERE id = ?",
      id,
    );
  }

  /**
   * Write the task's current title, number and status onto an existing row. The event, unread
   * mark, sort time and snooze stay as they are.
   */
  #refreshFacts(facts: {
    id: string;
    title: string;
    number: number | null;
    status: string | null;
    conversationId: string | null;
  }): void {
    const row = this.#row(facts.id);
    if (!row) return;
    if (
      row.title === facts.title &&
      row.number === facts.number &&
      row.status === facts.status &&
      row.conversation_id === facts.conversationId
    )
      return;
    this.#store.run(
      `UPDATE inbox_item
          SET title = ?, number = ?, status = ?, conversation_id = ?
        WHERE id = ?`,
      facts.title,
      facts.number,
      facts.status,
      facts.conversationId,
      facts.id,
    );
    this.#changed();
  }

  #write(
    note: InboxNote,
    flags: {
      unread: number;
      archived: number;
      snoozeUntil: number | null;
      held: number;
      woke: "due" | null;
      surfacedAt: number;
    },
  ): void {
    this.#store.run(
      `INSERT INTO inbox_item (
         id, task_id, kind, unread, archived, snooze_until, held, woke, title, number,
         detail, status, actor_agent, conversation_id, message_id, source_id, at, surfaced_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         task_id = excluded.task_id,
         kind = excluded.kind,
         unread = excluded.unread,
         archived = excluded.archived,
         snooze_until = excluded.snooze_until,
         held = excluded.held,
         woke = excluded.woke,
         title = excluded.title,
         number = excluded.number,
         detail = excluded.detail,
         status = excluded.status,
         actor_agent = excluded.actor_agent,
         conversation_id = excluded.conversation_id,
         message_id = excluded.message_id,
         source_id = excluded.source_id,
         at = excluded.at,
         surfaced_at = excluded.surfaced_at`,
      note.id,
      note.taskId,
      note.kind,
      flags.unread,
      flags.archived,
      flags.snoozeUntil,
      flags.held,
      flags.woke,
      note.title,
      note.number,
      note.detail,
      note.status,
      note.actorAgentId,
      note.conversationId,
      note.messageId,
      note.sourceId,
      note.at,
      flags.surfacedAt,
    );
    this.#changed();
  }
}
