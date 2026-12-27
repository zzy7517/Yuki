/*
 * The questions a task's executor asks the user (`ask_user`). A question is a row: what was asked,
 * what the user answered, and what became of it when nobody answered. The rules that keep one
 * waiting at a time live here, with the table, since nothing else decides them:
 *
 * - **One question waits per task.** The table's partial unique index says so (`0011`); a new one
 *   cancels the one before it.
 * - **A question is cancelled** when the task is done, cancelled, archived or deleted, when the
 *   user writes a comment meant for the executor instead of answering (their words are the
 *   answer; one that calls in other agents alone is not, since it wakes nobody of the task's),
 *   when the run that asked goes on to `finish_task` or asks again, when the task is started
 *   over (`tasks.rerun`), and when the user says they will not answer. The board's changes are
 *   what tells this file (`board.onChange`), so a task
 *   moved by any means takes its question with it. The run that asked is told each time: it is a
 *   run like any other again, and what it does next is its own.
 * - **An answer goes back where the question came from**: the same session, in the run that asked
 *   if it is still going, else in a run of the same session that the user's words wake (the
 *   board's own rule for a comment, `runner.ts`).
 *
 * The shapes on the wire are the ones the client draws (`@yuki/client-contracts`, `inbox.ts`).
 * What is not here: approvals (`inbox.setApprovals`), deadlines, and the answer an agent whose
 * task was made by another agent gives (`tasks.autoAnswerAsks`).
 */
import {
  type InboxResponse,
  type InteractionView,
  type TaskActor,
  taskQuestionData,
} from "@yuki/client-contracts";
import { jsonObject, jsonStrings } from "@yuki/host-core/json-columns";
import {
  type Store,
  newId,
  sqlText,
  rowOf,
  sqlNullableText,
  sqlNumber,
} from "@yuki/host-core/store";
import type { TaskBoard } from "./board";
import type { TaskRunner } from "./runner";
import { finished } from "./status";

/** How long a question that is over stays: a month. */
const KEEP_SETTLED_MS = 30 * 24 * 60 * 60 * 1000;

/** How many questions the inbox hands a client: the waiting ones first, then the newest over. */
const INBOX_LIMIT = 100;

/**
 * How big one question may be. A card and a phone row draw every option, so a model that sends
 * a few hundred of them, or a question the length of a document, is refused and told to shorten
 * it. The tool and `ask` share these.
 */
export const ASK_QUESTION_MAX = 4000;
export const ASK_CONTEXT_MAX = 8000;
export const ASK_OPTIONS_MAX = 12;
export const ASK_OPTION_MAX = 500;

/** Refuse a question the card cannot draw. Nothing is written when this throws. */
export function refuseOversizedAsk(input: {
  prompt: string;
  context: string;
  options: readonly string[];
}): void {
  if (input.prompt.length > ASK_QUESTION_MAX) {
    throw new Error(
      `ask_user question is at most ${ASK_QUESTION_MAX} characters: shorten it`,
    );
  }
  if (input.context.length > ASK_CONTEXT_MAX) {
    throw new Error(
      `ask_user context is at most ${ASK_CONTEXT_MAX} characters: shorten it`,
    );
  }
  if (input.options.length > ASK_OPTIONS_MAX) {
    throw new Error(
      `ask_user accepts at most ${ASK_OPTIONS_MAX} options: offer fewer, or ask in words`,
    );
  }
  if (input.options.some((one) => one.length > ASK_OPTION_MAX)) {
    throw new Error(
      `ask_user options are at most ${ASK_OPTION_MAX} characters each: shorten them`,
    );
  }
}

/** The user, whose answers and comments these are. */
const USER: TaskActor = { kind: "user", agentId: null };

/** A question as a call asks it. */
export interface Asked {
  taskId: string;
  /** The run asking: one question waits for it, and its words end it. */
  runId: string;
  agentId: string;
  /** The run's session, which is where the answer wakes it. */
  sessionId: string | null;
  /** The conversation the task came from, when it has one. */
  conversationId?: string | null;
  prompt: string;
  context?: string | undefined;
  options?: readonly string[] | undefined;
  /** The user may pick more than one of the options. */
  multi?: boolean | undefined;
}

interface TaskQuestionDeps {
  store: Store;
  board: Pick<
    TaskBoard,
    "find" | "isPlan" | "postMessage" | "update" | "onChange"
  >;
  runner: Pick<TaskRunner, "asked" | "answered" | "tell" | "workingRunOf">;
  /** Told when a question is asked, answered or cancelled: what the inbox shows moved. */
  onChange?: ((taskId?: string) => void) | undefined;
  /** The time the rows are kept by; the machine's unless a test sets it. */
  now?: (() => number) | undefined;
  warn?: ((message: string) => void) | undefined;
}

/** A question's row, as the table keeps it. */
const readQuestionRow = rowOf({
  id: sqlText,
  task_id: sqlText,
  run_id: sqlNullableText,
  session_id: sqlNullableText,
  agent_id: sqlText,
  conversation_id: sqlNullableText,
  prompt: sqlText,
  context: sqlNullableText,
  options: sqlText,
  multi: sqlNumber,
  status: sqlText,
  answer: sqlNullableText,
  revision: sqlNumber,
  created_at: sqlNumber,
  updated_at: sqlNumber,
});
type QuestionRow = ReturnType<typeof readQuestionRow>;

/** Prefix written on timeline comments generated by `ask_user` (`askedText`). */
export const QUESTION_COMMENT_PREFIX = "Question for the user:";

/** Whether a task timeline activity is a question comment posted by `ask_user`. */
export function isQuestionComment(activity: {
  kind: string;
  body: string | null;
  data?: Record<string, unknown>;
}): boolean {
  if (activity.kind !== "comment") {
    return false;
  }
  if (activity.data?.question === true) {
    return true;
  }
  return (activity.body ?? "").startsWith(QUESTION_COMMENT_PREFIX);
}

/** The question a task's timeline carries, in the executor's name: what, why, and to pick from. */
function askedText(
  prompt: string,
  context: string | undefined,
  options: readonly string[],
  multi: boolean,
): string {
  return [
    `${QUESTION_COMMENT_PREFIX} ${prompt}`,
    ...(context === undefined || context.trim() === ""
      ? []
      : [`Why: ${context.trim()}`]),
    ...(options.length === 0
      ? []
      : [
          `Options: ${options.join(" / ")}${
            multi ? " (you may pick more than one)" : ""
          }`,
        ]),
    "",
    "The task waits for the answer, and it goes on once the user gives one.",
  ].join("\n");
}

/** What the user said, as a comment on the task: what they picked, and what they added to it. */
function answerText(response: InboxResponse): string {
  if (response.kind === "selection") {
    const picked = response.selections.join(", ");
    const comment = response.comment?.trim() ?? "";
    if (comment === "") {
      return picked;
    }
    return picked === "" ? comment : `${picked}\n\n${comment}`;
  }
  return response.kind === "freeform" ? response.text.trim() : "";
}

/** What an executor is told when the user does not answer: go on as it thinks best. */
const notAnsweredText = (prompt: string): string =>
  `The user did not answer your question: "${prompt}". Go on as you think best. If you cannot, call finish_task with status blocked.`;

const jsonAnswer = (raw: string | null): InboxResponse | null => {
  if (raw === null) {
    return null;
  }
  const parsed = jsonObject(raw);
  if (parsed === null || typeof parsed.kind !== "string") {
    return null;
  }
  return parsed as unknown as InboxResponse;
};

/** A question as the inbox hands it to a client. */
const viewOf = (row: QuestionRow): InteractionView => ({
  id: row.id,
  sessionId: row.session_id ?? "",
  // A task's question is the run's, on no reply of a conversation: the row is its own id.
  questionId: row.id,
  taskId: row.task_id,
  agentId: row.agent_id,
  conversationId: row.conversation_id,
  replyId: null,
  prompt: row.prompt,
  ...(row.context === null ? {} : { context: row.context }),
  options: jsonStrings(row.options),
  multi: row.multi === 1,
  status: row.status as InteractionView["status"],
  answer: jsonAnswer(row.answer),
  revision: row.revision,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

export class TaskQuestions {
  readonly #deps: TaskQuestionDeps;
  /**
   * The tasks that had a question waiting, so that a board change of any other task costs nothing.
   * Also how a question that went with its task is noticed: the rows cascade, so the table alone
   * cannot say that the inbox moved (`#reconsider`).
   */
  readonly #pending: Set<string>;
  /** Question ids mid-`ask()` before `board.update({ status: "blocked" })` has landed. */
  readonly #asking = new Set<string>();

  constructor(deps: TaskQuestionDeps) {
    this.#deps = deps;
    this.#pending = new Set(
      deps.store
        .readAll(
          rowOf({ task_id: sqlText }),
          "SELECT task_id FROM task_question WHERE status = 'pending'",
        )
        .map((row) => row.task_id),
    );
    // The board says when a task moved or was commented on; what that means for a question that
    // waits on it is this file's (`#reconsider`).
    deps.board.onChange(({ taskId, executorComment }) => {
      this.#reconsider(taskId, executorComment);
    });
  }

  /** The question waiting on a task, for the inbox. */
  waiting(taskId: string): { id: string; prompt: string } | null {
    const row = this.#pendingOf(taskId);
    return row === undefined ? null : { id: row.id, prompt: row.prompt };
  }

  /** The question waiting on a task, if one is. */
  #pendingOf(taskId: string): QuestionRow | undefined {
    return this.#deps.store.readOne(
      readQuestionRow,
      "SELECT * FROM task_question WHERE task_id = ? AND status = 'pending'",
      taskId,
    );
  }

  #row(id: string): QuestionRow | undefined {
    return this.#deps.store.readOne(
      readQuestionRow,
      "SELECT * FROM task_question WHERE id = ?",
      id,
    );
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #changed(taskId?: string): void {
    this.#deps.onChange?.(taskId);
  }

  /**
   * Ask the user a question, in the name of the agent whose run asked it: the question is on the
   * task's timeline, the task is blocked until it is answered, and the run is told so it stops.
   * One question waits per task, so one left from an earlier run is cancelled.
   */
  async ask(input: Asked): Promise<InteractionView> {
    const { board, runner, store } = this.#deps;
    const task = board.find(input.taskId);
    if (task === undefined) {
      throw new Error(`no such task: ${input.taskId}`);
    }
    if (board.isPlan(task.id)) {
      throw new Error(
        `#${task.number} has subtasks: it takes its status from them, so it cannot ask the user itself. Ask on a subtask instead`,
      );
    }
    if (input.sessionId === null || input.sessionId === "") {
      throw new Error(
        "this run has no session to be woken in, so it cannot ask the user",
      );
    }
    const prompt = input.prompt.trim();
    if (prompt === "") {
      throw new Error("a question needs some words");
    }
    const options = (input.options ?? [])
      .map((one) => one.trim())
      .filter((one) => one !== "");
    const context = input.context?.trim() ?? "";
    refuseOversizedAsk({ prompt, context, options });
    const pending = this.#pendingOf(task.id);
    if (pending !== undefined && pending.run_id === input.runId) {
      throw new Error(
        "this run has already asked the user: end your turn, and go on once they answer",
      );
    }
    if (pending !== undefined) {
      this.cancelPendingOf(task.id, "the run asked again");
    }
    const id = newId();
    const now = this.#now();
    store.run(
      `INSERT INTO task_question
         (id, task_id, run_id, session_id, agent_id, conversation_id, prompt, context, options, multi, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id,
      task.id,
      input.runId,
      input.sessionId,
      input.agentId,
      input.conversationId ?? task.originConversationId ?? null,
      prompt,
      context === "" ? null : context,
      JSON.stringify(options),
      input.multi === true ? 1 : 0,
      now,
      now,
    );
    this.#pending.add(task.id);
    this.#asking.add(id);
    const actor: TaskActor = { kind: "agent", agentId: input.agentId };
    try {
      // In the executor's own words on the timeline, and not handed back to it: it is the one
      // that asked. The run that asked is reminded to stop by what the tool tells it.
      await board.postMessage(
        task.id,
        askedText(prompt, context, options, input.multi === true),
        actor,
        { deliver: false, data: taskQuestionData() },
      );
      const current = this.#row(id);
      if (current === undefined) {
        this.#pending.delete(task.id);
        throw new Error(`no such task: ${task.id}`);
      }
      if (current.status !== "pending") {
        return viewOf(current);
      }
      const latest = board.find(task.id);
      if (
        latest === undefined ||
        finished(latest.status) ||
        (latest.archivedAt !== null && latest.archivedAt !== undefined) ||
        board.isPlan(latest.id) ||
        (latest.status !== task.status &&
          latest.status !== "blocked" &&
          latest.status !== "later")
      ) {
        this.cancelPendingOf(
          task.id,
          latest === undefined
            ? "the task was deleted"
            : board.isPlan(latest.id)
              ? "the task now has subtasks"
              : latest.archivedAt !== null && latest.archivedAt !== undefined
                ? "the task was archived"
                : `the task moved to ${latest.status}`,
        );
        const cancelled = this.#row(id);
        if (cancelled === undefined) {
          throw new Error(`no such task: ${task.id}`);
        }
        return viewOf(cancelled);
      }
      if (latest.status !== "later") {
        board.update(task.id, { status: "blocked" }, actor);
      }
    } catch (error) {
      this.cancelPendingOf(
        task.id,
        "the question could not be put on the task",
      );
      throw error;
    } finally {
      this.#asking.delete(id);
    }
    const after = this.#row(id);
    if (after === undefined) {
      this.#pending.delete(task.id);
      throw new Error(`no such task: ${task.id}`);
    }
    if (after.status !== "pending") {
      return viewOf(after);
    }
    runner.asked(input.runId);
    this.#changed(task.id);
    return viewOf(after);
  }

  /**
   * Answer a waiting question. What the user said goes on the task's timeline in their name,
   * which is what carries the executor on: it is steered into the run that asked if that run is
   * still going, and wakes a run of the same session if it has ended. Answering one that is not
   * waiting any more changes nothing, and says so.
   *
   * `words` is for a question whose answers are the host's own (a computer use approval): the
   * sentence that then goes on the timeline in the user's name says what they decided, where
   * otherwise it would be the option's label alone.
   */
  async answer(
    id: string,
    response: InboxResponse,
    options: { words?: ((response: InboxResponse) => string) | undefined } = {},
  ): Promise<{ interaction: InteractionView; answered: boolean }> {
    const { board, runner } = this.#deps;
    const row = this.#row(id);
    if (row === undefined) {
      throw new Error(`no such question: ${id}`);
    }
    if (row.status !== "pending") {
      return { interaction: viewOf(row), answered: false };
    }
    const now = this.#now();
    if (response.kind === "none") {
      // Nobody is waiting any more, and nothing goes on the timeline: the executor is told
      // instead, and decides what to do.
      if (!this.#settle(row, "canceled", response, now)) {
        return { interaction: viewOf(this.#row(id)!), answered: false };
      }
      if (row.run_id !== null) {
        runner.answered(row.run_id);
      }
      this.#changed(row.task_id);
      const task = board.find(row.task_id);
      if (task === undefined) {
        return { interaction: viewOf(this.#row(id)!), answered: true };
      }
      // A parked lane cannot start until the user wakes it. A blocked lane can
      // transition at next start unless it is continuing the current turn.
      if (
        !board.isPlan(task.id) &&
        (task.status === "later" ||
          (task.status === "blocked" &&
            runner.workingRunOf(task.id)?.id === row.run_id))
      ) {
        board.update(task.id, { status: "in_progress" }, USER);
      }
      await runner.tell(task.id, notAnsweredText(row.prompt));
      return { interaction: viewOf(this.#row(id)!), answered: true };
    }
    if (response.kind === "selection") {
      // What is picked is what was offered, and one of it where the question allows one. The
      // words go on the timeline as the user's own, so none is put there for them.
      const offered = jsonStrings(row.options);
      const outside = response.selections.filter(
        (one) => !offered.includes(one),
      );
      if (outside.length > 0) {
        throw new Error(
          `an answer is one of the options offered, or some words: ${outside.join(", ")} ${outside.length === 1 ? "was" : "were"} not offered`,
        );
      }
      if (row.multi === 0 && response.selections.length > 1) {
        throw new Error(
          "one option may be picked for this question: pick one, or answer in your own words",
        );
      }
    }
    const text =
      options.words === undefined
        ? answerText(response)
        : options.words(response);
    if (text === "") {
      throw new Error(
        "an answer is one of the options, or some words: neither was given",
      );
    }
    if (!this.#settle(row, "answered", response, now)) {
      return { interaction: viewOf(this.#row(id)!), answered: false };
    }
    if (row.run_id !== null) {
      runner.answered(row.run_id);
    }
    this.#changed(row.task_id);
    const task = board.find(row.task_id);
    if (task === undefined) {
      return { interaction: viewOf(this.#row(id)!), answered: true };
    }
    // The task is worked on again before the words arrive, so a run woken by them finds it so.
    if (
      (task.status === "blocked" || task.status === "later") &&
      !board.isPlan(task.id)
    ) {
      board.update(task.id, { status: "in_progress" }, USER);
    }
    await board.postMessage(task.id, text, USER);
    return { interaction: viewOf(this.#row(id)!), answered: true };
  }

  /** Write the end of a question; false when it was not waiting any more (a race answers once). */
  #settle(
    row: QuestionRow,
    status: "answered" | "canceled",
    answer: InboxResponse,
    now: number,
  ): boolean {
    // Forget the question only once the row has moved. Dropping it first left a question that
    // was still pending with nothing to reconsider it, when the write did not land.
    const changed =
      this.#deps.store.run(
        `UPDATE task_question SET status = ?, answer = ?, revision = revision + 1, updated_at = ?
          WHERE id = ? AND status = 'pending'`,
        status,
        JSON.stringify(answer),
        now,
        row.id,
      ).changes > 0;
    if (changed) {
      this.#pending.delete(row.task_id);
    }
    return changed;
  }

  /**
   * The question waiting on a task is over, saying why: the task moved, the run that asked
   * finished it or asked again, or the user answered in a comment. The run that asked is told,
   * as an answer tells it: it is a run like any other again, no longer waiting for an answer.
   */
  cancelPendingOf(taskId: string, why: string): number {
    const pending = this.#pendingOf(taskId);
    const changed = this.#deps.store.run(
      `UPDATE task_question SET status = 'canceled', revision = revision + 1, updated_at = ?
        WHERE task_id = ? AND status = 'pending'`,
      this.#now(),
      taskId,
    ).changes;
    this.#pending.delete(taskId);
    if (changed === 0) {
      return 0;
    }
    if (pending !== undefined && pending.run_id !== null) {
      this.#deps.runner.answered(pending.run_id);
    }
    this.#deps.warn?.(
      `[tasks] the question on task ${taskId} was cancelled: ${why}`,
    );
    this.#changed(taskId);
    return changed;
  }

  /**
   * The inbox: the questions waiting for an answer first, newest first, then the ones that are
   * over, newest first, bounded (`INBOX_LIMIT`).
   */
  list(): InteractionView[] {
    return this.#deps.store
      .readAll(
        readQuestionRow,
        `SELECT * FROM task_question
          ORDER BY (status = 'pending') DESC, created_at DESC, rowid DESC
          LIMIT MAX(?, (SELECT COUNT(*) FROM task_question WHERE status = 'pending'))`,
        INBOX_LIMIT,
      )
      .map(viewOf);
  }

  /** Take away the questions that are over and older than a month; the waiting ones stay. */
  prune(now: number = this.#now()): number {
    const gone = this.#deps.store.run(
      "DELETE FROM task_question WHERE status <> 'pending' AND updated_at < ?",
      now - KEEP_SETTLED_MS,
    ).changes;
    if (gone > 0) {
      this.#changed();
    }
    return gone;
  }

  /**
   * The board changed: a question waiting on the task may be over. The task done, cancelled,
   * archived or gone is the task saying it is not being worked on any more; a comment of the
   * user's after the question that is meant for the executor is their answer, in their own words.
   */
  #reconsider(taskId: string, executorComment = false): void {
    if (!this.#pending.has(taskId)) {
      return;
    }
    const pending = this.#pendingOf(taskId);
    if (pending === undefined) {
      // The question went with its task (the rows cascade), and the inbox has not been told.
      this.#pending.delete(taskId);
      this.#changed(taskId);
      return;
    }
    const task = this.#deps.board.find(taskId);
    if (task === undefined) {
      this.cancelPendingOf(taskId, "the task was deleted");
      return;
    }
    if (finished(task.status)) {
      this.cancelPendingOf(taskId, `the task is ${task.status}`);
      return;
    }
    if (task.archivedAt !== null && task.archivedAt !== undefined) {
      this.cancelPendingOf(taskId, "the task was archived");
      return;
    }
    if (this.#deps.board.isPlan(taskId)) {
      this.cancelPendingOf(taskId, "the task now has subtasks");
      return;
    }
    // A previous message can share this question's millisecond. Only the
    // newly committed user comment can answer it, including on a parked task.
    if (executorComment) {
      this.cancelPendingOf(taskId, "the user answered with a comment");
      return;
    }
    if (
      !this.#asking.has(pending.id) &&
      task.status !== "blocked" &&
      task.status !== "later"
    ) {
      this.cancelPendingOf(taskId, `the task moved to ${task.status}`);
    }
  }
}
