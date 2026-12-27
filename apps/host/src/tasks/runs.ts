/*
 * The rows go through this host's `Store` (`store.ts`). A session is a row of this host's
 * (`sessions/index.ts`), not a file kept under a key, and no usage is counted by run.
 */
import {
  ACTIVE_RUN_STATUSES,
  EXECUTING_RUN_STATUSES,
  isActiveRunStatus,
  type TaskQueueReason,
  type TaskRunStatus,
  type TaskRunView,
} from "@yuki/client-contracts";
/**
 * The runs of tasks: the rows, and nothing that decides.
 *
 * A run is one attempt of a task's executor, or the turn of the reviewer (its
 * `agentId`; null is the executor). Each is a lane of the task: a run waits for the previous run of
 * its own lane. The table is also the queue: a `queued` row waits until the runner starts it. The
 * runner (`runner.ts`) decides when; this file only keeps what it is told and answers the questions
 * it asks (how many are going on a machine, is the task busy). Statuses only ever move forward
 * (queued, starting, running, then one of the three ends), and a run that ended never changes
 * again, so a late write from a run that was already stopped is dropped rather than undone.
 */
import {
  type Store,
  newId,
  sqlText,
  sqlLiteral,
  sqlNullableText,
  sqlNumber,
  sqlNullableNumber,
  rowOf,
} from "@yuki/host-core/store";

export interface RunRecord extends TaskRunView {
  taskId: string;
  role: NonNullable<TaskRunView["role"]>;
  /** The structured classification of a failed run, when one exists. */
  errorCode: string | null;
  retryable: boolean | null;
  /**
   * The last time the run itself moved. Nothing watches a hung run here.
   */
  lastEventAt: number | null;
  /**
   * It starts the work (a task's first run, a rerun), so it waits for the task's dependencies. A
   * comment continuing an existing executor session and a reviewer's answer do not.
   */
  waitsForDeps: boolean;
  /** It reported on its task (`finish_task`, or a reviewer's answer): kept, as a run on an SSH machine outlives the host that reads it. */
  reported: boolean;
  /**
   * It asked the user a question (`ask_user`), and the run ends as one that waits for them: also
   * kept, for the same reason as `reported`.
   */
  asked: boolean;
}

const readRunRow = rowOf({
  id: sqlText,
  task_id: sqlText,
  role: sqlLiteral("executor", "reviewer", "bug_review"),
  machine_id: sqlNullableText,
  agent_id: sqlNullableText,
  status: sqlText,
  queue_reason: sqlNullableText,
  session_id: sqlNullableText,
  continues_run_id: sqlNullableText,
  workspace: sqlNullableText,
  nudged: sqlNumber,
  error: sqlNullableText,
  error_code: sqlNullableText,
  retryable: sqlNullableNumber,
  last_event_at: sqlNullableNumber,
  waits_for_deps: sqlNumber,
  reported: sqlNumber,
  asked: sqlNumber,
  created_at: sqlNumber,
  started_at: sqlNullableNumber,
  finished_at: sqlNullableNumber,
});
type RunRow = ReturnType<typeof readRunRow>;

const recordOf = (row: RunRow): RunRecord => ({
  id: row.id,
  taskId: row.task_id,
  role: row.role,
  agentId: row.agent_id,
  status: row.status as TaskRunStatus,
  queueReason: row.queue_reason as TaskQueueReason | null,
  machineId: row.machine_id,
  sessionId: row.session_id,
  ...(typeof row.session_title === "string"
    ? { sessionTitle: row.session_title }
    : {}),
  continuesRunId: row.continues_run_id,
  workspace: row.workspace,
  nudged: row.nudged === 1,
  error: row.error,
  createdAt: Number(row.created_at),
  startedAt: row.started_at === null ? null : Number(row.started_at),
  finishedAt: row.finished_at === null ? null : Number(row.finished_at),
  errorCode: row.error_code,
  retryable: row.retryable === null ? null : row.retryable === 1,
  lastEventAt:
    row.last_event_at === null || row.last_event_at === undefined
      ? null
      : Number(row.last_event_at),
  waitsForDeps: row.waits_for_deps === 1,
  reported: row.reported === 1,
  asked: row.asked === 1,
});

/** A run as a task's page shows it: the record without what only the runner reads. */
export const viewOf = ({
  taskId: _taskId,
  errorCode: _errorCode,
  retryable: _retryable,
  lastEventAt: _lastEventAt,
  waitsForDeps: _waitsForDeps,
  reported: _reported,
  asked: _asked,
  ...view
}: RunRecord): TaskRunView => view;

export const ACTIVE_RUN_SQL = ACTIVE_RUN_STATUSES.map((s) => `'${s}'`).join(
  ", ",
);
const EXECUTING_RUN_SQL = EXECUTING_RUN_STATUSES.map((s) => `'${s}'`).join(
  ", ",
);

/** How a failed run is classified, as the runtime sorted it. */
export interface RunFailure {
  code: string;
  retryable: boolean;
}

export class TaskRunStore {
  readonly #store: Store;

  constructor(store: Store) {
    this.#store = store;
  }

  /**
   * A run, queued, on the machine it works on: its agent's, when the agent is pinned to one; else
   * the project's. A run that continues another one works in the session the other one made, and
   * says so with `continuesRunId` (`tasks.rerun` leaves it null: a rerun starts afresh and
   * remembers nothing). `agentId` is a reviewer's lane. `waitsForDeps` marks a run that
   * starts the work, which waits for the task's dependencies.
   */
  create(
    taskId: string,
    machineId: string | null,
    continuesRunId: string | null = null,
    agentId: string | null = null,
    waitsForDeps = false,
    role: RunRecord["role"] = agentId === null ? "executor" : "reviewer",
    explicitId?: string,
  ): RunRecord {
    const id = explicitId ?? newId();
    const now = Date.now();
    this.#store.run(
      `INSERT INTO task_run
         (id, task_id, machine_id, continues_run_id, agent_id, created_at, last_event_at, waits_for_deps, role)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      taskId,
      machineId,
      continuesRunId,
      agentId,
      now,
      now,
      waitsForDeps ? 1 : 0,
      role,
    );
    return this.get(id)!;
  }

  get(id: string): RunRecord | undefined {
    const row = this.#store.readOne(
      readRunRow,
      "SELECT * FROM task_run WHERE id = ?",
      id,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /** Only an open run of this task can reclaim its reply after a restart. */
  isOpen(taskId: string, runId: string): boolean {
    const status = this.#store.readValue(
      sqlText,
      "SELECT status FROM task_run WHERE task_id=? AND id=?",
      taskId,
      runId,
    );
    return status !== undefined && isActiveRunStatus(status as TaskRunStatus);
  }

  /** A task's runs, oldest first. */
  ofTask(taskId: string): RunRecord[] {
    return this.#store
      .readAll(
        readRunRow,
        `SELECT r.*, s.session_title FROM task_run r LEFT JOIN session s ON s.id = r.session_id
         WHERE r.task_id = ? ORDER BY r.created_at, r.rowid`,
        taskId,
      )
      .map(recordOf);
  }

  /**
   * The run whose session a continuation carries on: the newest session of this lane of the task
   * (the executor's, or a reviewer's), if it has one.
   */
  lastSessionOf(
    taskId: string,
    agentId?: string | null,
    role: RunRecord["role"] = agentId == null ? "executor" : "reviewer",
  ): RunRecord | undefined {
    const row = this.#store.readOne(
      readRunRow,
      `SELECT * FROM task_run
        WHERE task_id = ? AND agent_id IS ? AND role = ? AND session_id IS NOT NULL
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      taskId,
      agentId ?? null,
      role,
    );
    return row === undefined ? undefined : recordOf(row);
  }

  /** Runs waiting for their turn, in the order they were asked for. */
  queued(): RunRecord[] {
    return this.#store
      .readAll(
        readRunRow,
        "SELECT * FROM task_run WHERE status = 'queued' ORDER BY created_at, rowid",
      )
      .map(recordOf);
  }

  /** The task's runs that have not ended. */
  openOf(taskId: string): RunRecord[] {
    return this.ofTask(taskId).filter((run) => isActiveRunStatus(run.status));
  }

  /** Open runs belonging to an agent (either as a review lane or as the task's executor). */
  openOfAgent(agentId: string): RunRecord[] {
    return this.#store
      .readAll(
        readRunRow,
        `SELECT r.* FROM task_run r
          JOIN task t ON t.id = r.task_id
          WHERE r.status IN (${ACTIVE_RUN_SQL})
            AND (
              r.agent_id = ?
              OR (r.agent_id IS NULL AND COALESCE(t.assignee_agent, t.created_by_agent) = ?)
            )
          ORDER BY r.created_at, r.rowid`,
        agentId,
        agentId,
      )
      .map(recordOf);
  }

  /** All lanes sharing a task workspace (including its Bug Review subtask) are mutually exclusive. */
  busy(
    run: Pick<RunRecord, "id" | "taskId" | "agentId">,
    sharedTaskIds?: readonly string[],
  ): boolean {
    const ids =
      sharedTaskIds !== undefined && sharedTaskIds.length > 1
        ? sharedTaskIds
        : [run.taskId];
    const placeholders = ids.map(() => "?").join(", ");
    return (
      this.#store.get(
        `SELECT 1 FROM task_run WHERE task_id IN (${placeholders})
            AND id <> ? AND status IN (${EXECUTING_RUN_SQL}) LIMIT 1`,
        ...ids,
        run.id,
      ) !== undefined
    );
  }

  /** Why a queued run waits, or null when it does not (or no longer). Returns whether it changed. */
  setQueueReason(id: string, reason: TaskQueueReason | null): boolean {
    return (
      this.#store.run(
        `UPDATE task_run SET queue_reason = ?
          WHERE id = ? AND status = 'queued' AND queue_reason IS NOT ?`,
        reason,
        id,
        reason,
      ).changes > 0
    );
  }

  /**
   * queued -> starting. False when the run was stopped while it waited.
   */
  start(id: string): boolean {
    const now = Date.now();
    return (
      this.#store.run(
        `UPDATE task_run SET status = 'starting', queue_reason = NULL, started_at = ?, last_event_at = ?
          WHERE id = ? AND status = 'queued'`,
        now,
        now,
        id,
      ).changes > 0
    );
  }

  /** The session the run works in, and the directory it works in. */
  setSession(id: string, sessionId: string, workspace: string): void {
    this.#store.run(
      "UPDATE task_run SET session_id = ?, workspace = ? WHERE id = ?",
      sessionId,
      workspace,
      id,
    );
  }

  /** The same run may be reattached after a restart. Claim its one follow-up before sending. */
  claimNudge(id: string): boolean {
    return (
      this.#store.run(
        "UPDATE task_run SET nudged = 1 WHERE id = ? AND status = 'running' AND nudged = 0 AND reported = 0 AND asked = 0",
        id,
      ).changes > 0
    );
  }

  /** starting -> running. */
  running(id: string): boolean {
    return (
      this.#store.run(
        "UPDATE task_run SET status = 'running', last_event_at = ? WHERE id = ? AND status = 'starting'",
        Date.now(),
        id,
      ).changes > 0
    );
  }

  /**
   * The run asked the user a question (`runner.ts`, at the `ask_user` that was written), or was
   * answered and goes on: the run it belongs to ends differently either way.
   */
  setAsked(id: string, asked: boolean): void {
    this.#store.run(
      "UPDATE task_run SET asked = ? WHERE id = ?",
      asked ? 1 : 0,
      id,
    );
  }

  /** Whether a run has already recorded its formal task report (`task_run.reported = 1`). */
  isReported(id: string): boolean {
    return (
      this.#store.readValue(
        sqlNumber,
        "SELECT reported FROM task_run WHERE id = ?",
        id,
      ) === 1
    );
  }

  /** The run reported on its task (`runner.ts`, at the `finish_task` that was written). */
  reported(id: string): void {
    this.#store.run(
      `UPDATE task_run SET reported = 1 WHERE id = ? AND status IN (${EXECUTING_RUN_SQL})`,
      id,
    );
  }

  /** The run ends. Only a run that has not ended can: the second write of a race is dropped. */
  finish(
    id: string,
    status: "completed" | "failed" | "interrupted",
    error: string | null = null,
    failure?: RunFailure | undefined,
  ): RunRecord | undefined {
    const now = Date.now();
    const changed = this.#store.run(
      `UPDATE task_run SET status = ?, error = ?, error_code = ?, retryable = ?,
          queue_reason = NULL, last_event_at = ?, finished_at = ?
        WHERE id = ? AND status IN (${ACTIVE_RUN_SQL})`,
      status,
      error,
      failure?.code ?? null,
      failure === undefined ? null : failure.retryable ? 1 : 0,
      now,
      now,
      id,
    ).changes;
    return changed === 0 ? undefined : this.get(id);
  }

  /** The runs that are starting or going, wherever they are. */
  open(): RunRecord[] {
    return this.#store
      .readAll(
        readRunRow,
        `SELECT * FROM task_run WHERE status IN (${EXECUTING_RUN_SQL}) ORDER BY created_at, rowid`,
      )
      .map(recordOf);
  }

  /**
   * What a restart left going cannot be: those runs ended with it, save the ones `goesOn` names
   * (they go on where they are, on another machine, and are read again). Returns them as they now read.
   */
  recover(
    error: string,
    goesOn: (run: RunRecord) => boolean = () => false,
  ): RunRecord[] {
    return this.open()
      .filter((run) => !goesOn(run))
      .flatMap((run) => this.finish(run.id, "failed", error) ?? []);
  }
}
