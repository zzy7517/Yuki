/** The host keeps one folded row per task and independent draft, report and schedule rows. */
import type {
  InboxItemKind,
  InboxReview,
  InboxItemView,
} from "@yuki/client-contracts";
import {
  type Store,
  sqlText,
  rowOf,
  sqlNumber,
  sqlNullableText,
  sqlNullableNumber,
} from "@yuki/host-core/store";
import type { TaskBoard } from "./board";
import {
  eventFromTask,
  reminderFor,
  reviewFromTask,
  type InboxNote,
  type InboxReminder,
  type InboxTaskFacts,
} from "./inbox-rules";
import type { TaskQuestions } from "./questions";
import { FINISHED_SQL } from "./status";
import { executorOf } from "./store";

export type InboxKind = InboxItemKind;
type InboxView = "open" | "unread" | "archived" | "snoozed" | "all";

const readInboxRecord = rowOf({
  id: sqlText,
  task_id: sqlNullableText,
  kind: sqlText,
  unread: sqlNumber,
  archived: sqlNumber,
  snooze_until: sqlNullableNumber,
  held: sqlNumber,
  woke: sqlNullableText,
  title: sqlText,
  number: sqlNullableNumber,
  detail: sqlText,
  status: sqlNullableText,
  actor_agent: sqlNullableText,
  conversation_id: sqlNullableText,
  message_id: sqlNullableText,
  source_id: sqlNullableText,
  at: sqlNumber,
  surfaced_at: sqlNumber,
});
type InboxRecord = ReturnType<typeof readInboxRecord>;

const reminderOf = (row: InboxRecord): InboxReminder => ({
  unread: row.unread === 1,
  snoozeUntil: row.snooze_until,
  held: row.held,
  woke: row.woke === "due" ? "due" : null,
  surfacedAt: row.surfaced_at,
});

const viewOf = (row: InboxRecord): InboxItemView => ({
  id: row.id,
  ...(row.id.startsWith("report:") ? { report: true } : {}),
  taskId: row.task_id,
  kind: row.kind as InboxKind,
  archived: row.archived === 1,
  ...reminderOf(row),
  title: row.title,
  number: row.number,
  detail: row.detail,
  status: row.status,
  actorAgentId: row.actor_agent,
  conversationId: row.conversation_id,
  messageId: row.message_id,
  at: row.at,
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
    const due = this.#store.readAll(
      rowOf({ id: sqlText }),
      `SELECT id FROM inbox_item
        WHERE archived = 0 AND snooze_until IS NOT NULL AND snooze_until <= ?`,
      now,
    );
    if (due.length === 0) {
      return [];
    }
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
      this.#store.readOne(
        rowOf({ n: sqlNumber }),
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
    if (view === "all") {
      where = "1 = 1";
    } else if (view === "archived") {
      where = "archived = 1";
    } else if (view === "snoozed") {
      where = "archived = 0 AND snooze_until > ?";
      params.push(now);
    } else {
      where = "archived = 0 AND (snooze_until IS NULL OR snooze_until <= ?)";
      params.push(now);
      if (view === "unread") {
        where += " AND unread = 1";
      }
    }
    if (kind) {
      params.push(kind);
    }
    return this.#store
      .readAll(
        readInboxRecord,
        `SELECT * FROM inbox_item WHERE ${where}${kindSql} ORDER BY surfaced_at DESC, rowid DESC`,
        ...params,
      )
      .map(viewOf);
  }

  get(id: string): InboxItemView | undefined {
    const row = this.#store.readOne(
      readInboxRecord,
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
    if (
      task === undefined ||
      (task.bugReviewTargetId !== undefined && task.bugReviewTargetId !== null)
    ) {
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
        .filter(
          (entry) =>
            entry.runId === null ||
            entry.runId === "" ||
            !reviewRuns.has(entry.runId),
        )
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
    const rows = this.#store.readAll(
      rowOf({
        id: sqlText,
        conversation_id: sqlText,
        text: sqlText,
        data: sqlText,
        created_at: sqlNumber,
        deleted_at: sqlNullableNumber,
      }),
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
        if (typeof data.title === "string" && data.title !== "") {
          title = data.title;
        }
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
    const stale = this.#store.readAll(
      rowOf({ id: sqlText }),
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
    if (stale.length > 0) {
      this.archive(stale.map((row) => row.id));
    }
  }

  /** Archive open conversation-scoped rows (drafts, schedules, reports) when their chats are hidden. */
  archiveForConversations(conversationIds: readonly string[]): string[] {
    const ids = [...new Set(conversationIds)];
    if (ids.length === 0) {
      return [];
    }
    const matched: string[] = [];
    for (let at = 0; at < ids.length; at += 400) {
      const page = ids.slice(at, at + 400);
      const rows = this.#store.readAll(
        rowOf({ id: sqlText }),
        `SELECT id
           FROM inbox_item
          WHERE archived = 0
            AND (task_id IS NULL OR id GLOB 'report:*')
            AND conversation_id IN (${page.map(() => "?").join(", ")})`,
        ...page,
      );
      for (const row of rows) {
        matched.push(row.id);
      }
    }
    return matched.length > 0 ? this.archive(matched) : [];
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
      const rows = this.#store.readAll(
        rowOf({ task_id: sqlText, kind: sqlText, detail: sqlText }),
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
      this.#refreshFacts(current, note);
      return;
    }
    const reminder = current?.archived === 0 ? reminderOf(current) : undefined;
    this.#write(note, reminderFor(note, reminder, now));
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
    const rows = this.#store.readAll(
      rowOf({ id: sqlText }),
      "SELECT id FROM inbox_item WHERE id GLOB ? AND task_id = ? AND archived = 0",
      `report:${taskId}:*`,
      taskId,
    );
    this.archive(rows.map((row) => row.id));
  }

  /** What a task's timeline means now. */
  sync(task: InboxTaskFacts, now = this.#now()): void {
    const review = reviewFromTask(task);
    if (review) {
      this.#reviews.set(task.id, review);
    } else {
      this.#reviews.delete(task.id);
    }
    if (task.archived || task.status === "cancelled") {
      this.#archiveReports(task.id);
    }
    const decision = eventFromTask(task);
    if (decision.type === "archive") {
      this.archive([task.id]);
      return;
    }
    if (decision.type === "note") {
      this.note(decision.note, now);
      return;
    }
    const row = this.#row(task.id);
    if (row) {
      this.#refreshFacts(row, task);
    }
    if (
      row &&
      row.archived === 0 &&
      ((row.kind === "question" && task.question === null) ||
        row.kind === "created" ||
        row.kind === "comment")
    ) {
      this.archive([task.id]);
    }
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
    if (input.discarded === true) {
      this.archive([id]);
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

  /** Let the update predicate decide eligibility. Publish once in input order. */
  #updateItems(
    ids: readonly string[],
    update: (id: string) => { changes: number },
  ): string[] {
    const changed = ids.filter((id) => update(id).changes > 0);
    if (changed.length > 0) {
      this.#changed();
    }
    return changed;
  }

  markRead(
    ids: readonly string[],
    unread: boolean,
    now = this.#now(),
  ): string[] {
    this.wakeDue(now);
    const next = unread ? 1 : 0;
    return this.#updateItems(ids, (id) =>
      this.#store.run(
        `UPDATE inbox_item SET unread = ?
        WHERE id = ? AND archived = 0 AND unread != ?
          AND (snooze_until IS NULL OR snooze_until <= ?)`,
        next,
        id,
        next,
        now,
      ),
    );
  }

  markAllRead(now = this.#now()): string[] {
    this.wakeDue(now);
    const ids = this.#store
      .readAll(
        rowOf({ id: sqlText }),
        `SELECT id FROM inbox_item
          WHERE archived = 0 AND unread = 1
            AND (snooze_until IS NULL OR snooze_until <= ?)`,
        now,
      )
      .map((row) => row.id);
    if (ids.length === 0) {
      return [];
    }
    this.#store.run(
      `UPDATE inbox_item SET unread = 0
        WHERE archived = 0 AND unread = 1
          AND (snooze_until IS NULL OR snooze_until <= ?)`,
      now,
    );
    this.#changed();
    return ids;
  }

  archive(ids: readonly string[]): string[] {
    return this.#updateItems(ids, (id) =>
      this.#store.run(
        "UPDATE inbox_item SET archived = 1, snooze_until = NULL WHERE id = ? AND archived = 0",
        id,
      ),
    );
  }

  unarchive(ids: readonly string[]): string[] {
    return this.#updateItems(ids, (id) =>
      this.#store.run(
        "UPDATE inbox_item SET archived = 0 WHERE id = ? AND archived = 1",
        id,
      ),
    );
  }

  /** Archive every open row that is already read. Snoozed rows stay. */
  archiveRead(now = this.#now()): string[] {
    this.wakeDue(now);
    const ids = this.#openIds("AND unread = 0", now);
    return this.archive(ids);
  }

  /** Archive every open row whose task is done, cancelled, or itself archived. */
  archiveCompleted(now = this.#now()): string[] {
    this.wakeDue(now);
    const ids = this.#store
      .readAll(
        rowOf({ id: sqlText }),
        `SELECT i.id FROM inbox_item i
          JOIN task t ON t.id = i.task_id
          WHERE i.archived = 0
            AND (i.snooze_until IS NULL OR i.snooze_until <= ?)
            AND (t.status IN (${FINISHED_SQL}) OR t.archived_at IS NOT NULL)`,
        now,
      )
      .map((row) => row.id);
    return this.archive(ids);
  }

  archiveAll(now = this.#now()): string[] {
    this.wakeDue(now);
    return this.archive(this.#openIds("", now));
  }

  snooze(ids: readonly string[], until: number, now = this.#now()): string[] {
    // A time that has already passed is not a snooze: the next read would wake the row
    // at once and put it back unread at the top.
    if (!(until > now)) {
      return [];
    }
    return this.#updateItems(ids, (id) =>
      this.#store.run(
        `UPDATE inbox_item SET snooze_until = ?, held = 0, woke = NULL
        WHERE id = ? AND archived = 0`,
        until,
        id,
      ),
    );
  }

  /** End a snooze now. The row comes back unread, at the top. */
  wake(ids: readonly string[], now = this.#now()): string[] {
    return this.#updateItems(ids, (id) =>
      this.#store.run(
        `UPDATE inbox_item SET snooze_until = NULL, unread = 1, woke = NULL, surfaced_at = ?
        WHERE id = ? AND archived = 0 AND snooze_until > ?`,
        now,
        id,
        now,
      ),
    );
  }

  #openIds(extra: string, now: number): string[] {
    return this.#store
      .readAll(
        rowOf({ id: sqlText }),
        `SELECT id FROM inbox_item
          WHERE archived = 0 AND (snooze_until IS NULL OR snooze_until <= ?) ${extra}`,
        now,
      )
      .map((row) => row.id);
  }

  #row(id: string): InboxRecord | undefined {
    return this.#store.readOne(
      readInboxRecord,
      "SELECT * FROM inbox_item WHERE id = ?",
      id,
    );
  }

  /**
   * Write the task's current title, number and status onto an existing row. The event, unread
   * mark, sort time and snooze stay as they are.
   */
  #refreshFacts(
    row: InboxRecord,
    facts: Pick<InboxNote, "title" | "number" | "status" | "conversationId">,
  ): void {
    if (
      row.title === facts.title &&
      row.number === facts.number &&
      row.status === facts.status &&
      row.conversation_id === facts.conversationId
    ) {
      return;
    }
    this.#store.run(
      `UPDATE inbox_item
          SET title = ?, number = ?, status = ?, conversation_id = ?
        WHERE id = ?`,
      facts.title,
      facts.number,
      facts.status,
      facts.conversationId,
      row.id,
    );
    this.#changed();
  }

  #write(note: InboxNote, flags: InboxReminder): void {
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
      Number(flags.unread),
      0,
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
