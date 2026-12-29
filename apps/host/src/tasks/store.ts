/*
 * The rows are read and written through this host's `Store` (`store.ts`). The executor's newest
 * run is read with the task (`SELECT_TASK`) from this host's `task_run` (`runs.ts`). What only a
 * conversation's task card reads (`lastComment`) and writes (`annotate`) is left out with the
 * cards. A column that was written as JSON and does not read back is shown as empty, with a
 * line in the log (`warn`).
 */
import {
  type AttachmentView,
  type BoardTaskStatus,
  type BoardTaskView,
  type TaskActivityKind,
  type TaskActivityView,
  type TaskActor,
  type TaskBaseSyncStatus,
  type TaskBaseSyncView,
  type TaskCommentKind,
  type TaskExecutionMode,
  type TaskQueueReason,
  type TaskRunStatus,
  type TaskWaitPeriod,
  type TaskWorkspaceMode,
  commentEntry,
  isTaskDispatch,
  isTaskPinnable,
  statusEntry,
  conversationData,
  statusData,
  stripTaskActivityMessageData,
  taskCommentKind,
  taskMessageMeta,
  titleData,
} from "@yuki/client-contracts";

/**
 * The task board's rows.
 *
 * A task is a number, a title, a status, an executor and a timeline. The timeline is the record:
 * every change writes its activity in the same transaction as the change, so "what happened to
 * this" is a read and not a reconstruction, and a card can show the last thing that happened
 * without asking anyone.
 */
import {
  type Row,
  type Store,
  newId,
  sqlNumber,
  sqlNullableText,
  sqlNullableNumber,
  sqlText,
  rowOf,
} from "@yuki/host-core/store";
import { DEFAULT_TASK_STATUS, FINISHED_SQL } from "./status";

import { branchSlug } from "./branch-name";

/**
 * Where a task's runs work in one of its project's directories: the worktree's directory once a
 * run has made one, and the branch it is on or will be made on. The first row of a task is the
 * one its `worktreePath` and `worktreeBranch` say, kept equal.
 */
interface TaskWorkspaceRecord {
  directoryId: string;
  /** The worktree's directory, once a run has made it; cleared when it is taken away. */
  path: string | null;
  /** Last managed name. After confirmed deletion this is only a preference. */
  allocatedBranch?: string;
  /** Latest observed checkout. */
  branch: string | null;
  branchChanged?: true;
  /** The resolved base ref recorded when this directory's worktree was first created. */
  baseRef?: string | null;
  /** The commit SHA this directory's worktree HEAD started from when first created. */
  baseCommit?: string | null;
  /** The upstream sync summary recorded when this directory's worktree was first created. */
  baseSync?: TaskBaseSyncView | null;
}

/** A task as stored: the view, and the description only its own page shows. */
export interface TaskRecord extends BoardTaskView {
  branchSlug?: string;
  baseTaskNumber?: number;
  description: string;
  /** The files its description carries, in the order they were named. */
  descriptionAttachments: AttachmentView[];
  /** The project it belongs to: where its tasks are counted. Null for a note with no project. */
  projectId: string | null;
  /** The machine this task runs on; null for legacy/unassigned notes. */
  machineId?: string | null;
  /** Every directory it works in, in its order; empty for a task with no project. */
  workspaces: TaskWorkspaceRecord[];
  layerMachineId?: string;
  workspaceMode: TaskWorkspaceMode;
  executionMode: TaskExecutionMode;
  /** The branch or commit the worktree starts at, as the proposer named it; null is the checkout's HEAD. */
  baseBranch: string | null;
  /** The task it is a subtask of. */
  parentId: string | null;
  /** The agent that executes it, when that is not the maker; null is the maker. */
  assigneeAgentId: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  originConversationId: string | null;
}

export interface NewTask {
  branchSlug?: string | undefined;
  title: string;
  description?: string | undefined;
  /** The files its description carries; claimed by the board before the row is written. */
  descriptionAttachments?: readonly AttachmentView[] | undefined;
  status?: BoardTaskStatus | undefined;
  /** The agent that makes it, and executes it unless someone else is assigned; absent is the user (a task that cannot run). */
  createdByAgent?: string | undefined;
  /** The agent that executes it, when that is not the maker. */
  assigneeAgent?: string | undefined;
  modelOverride?: string | undefined;
  dispatch?: BoardTaskView["dispatch"];
  /** A literal Git ref or commit, an upstream task number, or null for the default base. */
  baseBranch?: string | number | null | undefined;
  /** The task it is a subtask of; checking it is the graph's. */
  parentId?: string | null | undefined;
  /** Where it is discussed, and, for good, where it came from. */
  conversationId?: string | undefined;
  /** The project it belongs to. */
  projectId?: string | undefined;
  /** The machine this task runs on (required for Git projects). */
  machineId?: string | null | undefined;
  /** Every directory it works in, the first one first; absent is none. */
  directoryIds?: string[] | undefined;
  workspaceMode?: TaskWorkspaceMode | undefined;
  executionMode?: TaskExecutionMode | undefined;
  /** More for the `created` entry. */
  origin?: Record<string, unknown> | undefined;
}

interface TaskChanges {
  title?: string | undefined;
  description?: string | undefined;
  /** Set with the description: the files it carries after this write. */
  descriptionAttachments?: readonly AttachmentView[] | undefined;
  status?: BoardTaskStatus | undefined;
  /** Null unlinks. */
  conversationId?: string | null | undefined;
  /**
   * Why the status changed, kept on its entry, when the system moved it for a reason a later
   * change has to recognize (`dependency_cancelled`).
   */
  statusReason?: string | undefined;
  /** Link an automatic review to the answer without copying it into a report. */
  reviewReplyId?: string | undefined;
  /** Manually pin or unpin this task for priority triage. */
  pinned?: boolean | undefined;
}

/** One edge of the graph as stored: `taskId` waits for `dependsOnId`. */
interface DependencyRecord {
  taskId: string;
  dependsOnId: string;
  requireDone: boolean;
  createdAt: number;
}

const readDependencyRow = rowOf({
  task_id: sqlText,
  depends_on_id: sqlText,
  require_done: sqlNumber,
  created_at: sqlNumber,
});
type DependencyRow = ReturnType<typeof readDependencyRow>;

const dependencyOf = (row: DependencyRow): DependencyRecord => ({
  taskId: row.task_id,
  dependsOnId: row.depends_on_id,
  requireDone: row.require_done === 1,
  createdAt: row.created_at,
});

const readTaskRow = rowOf({
  number: sqlNumber,
  run_id: sqlNullableText,
  run_status: sqlNullableText,
  run_started_at: sqlNullableNumber,
  run_finished_at: sqlNullableNumber,
  run_queue_reason: sqlNullableText,
  id: sqlText,
  title: sqlText,
  description: sqlText,
  description_attachments: sqlNullableText,
  status: sqlText,
  created_by_agent: sqlNullableText,
  conversation_id: sqlNullableText,
  project_id: sqlNullableText,
  machine_id: sqlNullableText,
  layerfs_machine_id: sqlNullableText,
  workspace_mode: sqlText,
  execution_mode: sqlText,
  base_branch: sqlNullableText,
  branch_slug: sqlNullableText,
  base_task_number: sqlNullableNumber,
  upstream_branch: sqlNullableText,
  parent_id: sqlNullableText,
  runs_with_children: sqlNumber,
  assignee_agent: sqlNullableText,
  model_override: sqlNullableText,
  dispatch: sqlNullableText,
  worktree_path: sqlNullableText,
  worktree_branch: sqlNullableText,
  origin_task_id: sqlNullableText,
  origin_conversation_id: sqlNullableText,
  created_at: sqlNumber,
  updated_at: sqlNumber,
  pinned: sqlNumber,
  archived_at: sqlNullableNumber,
  archived_by: sqlNullableText,
  comments: sqlNumber,
  completed_at: sqlNullableNumber,
  last_activity_at: sqlNullableNumber,
});
type TaskRow = ReturnType<typeof readTaskRow>;

interface ActivityDetail {
  keepArchived?: boolean;
  body?: string | undefined;
  data?: Record<string, unknown> | undefined;
  messageId?: string | undefined;
  runId?: string | undefined;
}

const readActivityRow = rowOf({
  id: sqlText,
  task_id: sqlText,
  run_id: sqlNullableText,
  kind: sqlText,
  actor: sqlText,
  actor_agent: sqlNullableText,
  body: sqlNullableText,
  data: sqlText,
  created_at: sqlNumber,
});
type ActivityRow = ReturnType<typeof readActivityRow>;

const readJoinedActivityRow = rowOf({
  id: sqlText,
  task_id: sqlText,
  message_id: sqlNullableText,
  run_id: sqlNullableText,
  kind: sqlText,
  actor: sqlText,
  actor_agent: sqlNullableText,
  body: sqlNullableText,
  activity_data: sqlText,
  message_data: sqlNullableText,
  created_at: sqlNumber,
});

/** A timeline entry plus its typed comment classification read by `TaskInbox`. */
export interface TaskInboxActivity extends TaskActivityView {
  commentKind: TaskCommentKind;
}

/**
 * The files a description carries, as the column keeps them. A column that holds what it should
 * not is shown as none of them (nothing else can be drawn), and said so through `unreadable`.
 */
function attachmentsOf(
  raw: string | null | undefined,
  unreadable: (how: string) => void = () => undefined,
): AttachmentView[] {
  if (raw === null || raw === undefined || raw === "") {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    unreadable("not JSON");
    return [];
  }
  if (!Array.isArray(parsed)) {
    unreadable("not a list");
    return [];
  }
  const files = parsed.filter(
    (file): file is AttachmentView =>
      !!file &&
      typeof file === "object" &&
      typeof (file as AttachmentView).id === "string" &&
      typeof (file as AttachmentView).name === "string" &&
      typeof (file as AttachmentView).contentType === "string" &&
      typeof (file as AttachmentView).size === "number",
  );
  if (files.length !== parsed.length) {
    unreadable(
      `${parsed.length - files.length} of ${parsed.length} entries are not whole files`,
    );
  }
  return files;
}

const BASE_SYNC_STATUSES: readonly TaskBaseSyncStatus[] = [
  "fast_forwarded",
  "up_to_date",
  "cached_remote",
  "local_ahead",
  "no_upstream",
  "fixed",
];

/** Read a workspace's stored base sync summary; malformed JSON degrades to undefined and warns once. */
function baseSyncOf(
  raw: unknown,
  unreadable: (how: string) => void = () => undefined,
): TaskBaseSyncView | undefined {
  if (raw === null || raw === undefined || raw === "") {
    return undefined;
  }
  if (typeof raw !== "string") {
    unreadable("not a string");
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    unreadable("not JSON");
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    unreadable("not an object");
    return undefined;
  }
  const at = parsed as Record<string, unknown>;
  if (
    typeof at.status !== "string" ||
    !(BASE_SYNC_STATUSES as readonly string[]).includes(at.status) ||
    typeof at.startCommit !== "string" ||
    typeof at.note !== "string" ||
    (at.baseRef !== null && typeof at.baseRef !== "string")
  ) {
    unreadable("missing required fields");
    return undefined;
  }
  return {
    status: at.status as TaskBaseSyncStatus,
    baseRef: at.baseRef,
    ...(typeof at.localBranch === "string"
      ? { localBranch: at.localBranch }
      : {}),
    ...(typeof at.upstream === "string" ? { upstream: at.upstream } : {}),
    startCommit: at.startCommit,
    ...(typeof at.previousCommit === "string"
      ? { previousCommit: at.previousCommit }
      : {}),
    note: at.note,
  };
}

/** Said where a row's own column holds what it should not. */
type Unreadable = (what: string) => void;

const sameAttachments = (
  left: readonly AttachmentView[],
  right: readonly AttachmentView[],
): boolean =>
  left.length === right.length &&
  left.every((file, index) => file.id === right[index]?.id);

function dispatchOf(
  row: TaskRow,
  unreadable: Unreadable,
): Pick<BoardTaskView, "dispatch"> {
  if (row.dispatch === null) {
    return {};
  }
  try {
    const dispatch: unknown = JSON.parse(row.dispatch);
    if (isTaskDispatch(dispatch)) {
      return { dispatch };
    }
  } catch {
    // Invalid JSON and invalid values are both unreadable.
  }
  unreadable(`the dispatch of task ${row.id}`);
  return {};
}

const recordOf = (
  row: TaskRow,
  workspaces: readonly TaskWorkspaceRecord[],
  unreadable: Unreadable = () => undefined,
): TaskRecord => ({
  id: row.id,
  number: row.number,
  title: row.title,
  description: row.description,
  descriptionAttachments: attachmentsOf(row.description_attachments, (how) => {
    unreadable(`the files of task ${row.id}'s description (${how})`);
  }),
  status: row.status as BoardTaskStatus,
  projectId: row.project_id,
  ...(row.machine_id !== null && row.machine_id !== ""
    ? { machineId: row.machine_id }
    : {}),
  // A task with a project always has a row for it, written with the task; one that predates them
  // is read as the project its own column names.
  workspaces:
    workspaces.length > 0
      ? [...workspaces]
      : row.project_id === null
        ? []
        : [
            {
              // A task written before directories had ids of their own is read as working in the
              // directory its project was: their ids are one, for a project that was a directory.
              directoryId: row.project_id,
              path: row.worktree_path,
              branch: row.worktree_branch,
            },
          ],
  ...(row.layerfs_machine_id !== null && row.layerfs_machine_id !== ""
    ? { layerMachineId: row.layerfs_machine_id }
    : {}),
  workspaceMode: row.workspace_mode as TaskWorkspaceMode,
  executionMode: row.execution_mode === "swarm" ? "swarm" : "single",
  baseBranch: row.upstream_branch ?? row.base_branch,
  ...(row.base_task_number === null
    ? {}
    : { baseTaskNumber: row.base_task_number }),
  ...(row.branch_slug !== null ? { branchSlug: row.branch_slug } : {}),
  parentId: row.parent_id,
  ...(row.runs_with_children === 1 ? { runsWithChildren: true } : {}),
  assigneeAgentId: row.assignee_agent,
  ...dispatchOf(row, unreadable),
  ...(row.model_override !== null && row.model_override !== ""
    ? { modelOverride: row.model_override }
    : {}),
  worktreePath: row.worktree_path,
  worktreeBranch: row.worktree_branch,
  ...(row.origin_task_id !== null && row.origin_task_id !== ""
    ? { originTaskId: row.origin_task_id }
    : {}),
  originConversationId: row.origin_conversation_id,
  runId: row.run_id ?? null,
  runStatus: (row.run_status as TaskRunStatus | null) ?? null,
  runStartedAt:
    row.run_started_at === null || row.run_started_at === undefined
      ? null
      : Number(row.run_started_at),
  // Why the newest run waits, while it is queued (it is NULL once the run starts or ends).
  queueReason: (row.run_queue_reason as TaskQueueReason | null) ?? null,
  createdBy:
    row.created_by_agent === null
      ? { kind: "user", agentId: null }
      : { kind: "agent", agentId: row.created_by_agent },
  conversationId: row.conversation_id,
  comments: row.comments,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  pinned:
    row.pinned === 1 &&
    isTaskPinnable({
      status: row.status as BoardTaskStatus,
      archivedAt: row.archived_at,
    }),
  ...(row.completed_at === null ? {} : { completedAt: row.completed_at }),
  ...(row.run_finished_at === null
    ? {}
    : { runFinishedAt: row.run_finished_at }),
  lastActivityAt: row.last_activity_at ?? row.created_at,
  archivedAt: row.archived_at,
  archivedBy: row.archived_by,
});

function parseJsonObject(
  raw: string,
  what: (how: string) => string,
  unreadable: Unreadable,
): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
    unreadable(what("not an object"));
  } catch {
    // A column that holds JSON can hold anything; a bad one degrades to empty, and is said so.
    unreadable(what("not JSON"));
  }
  return {};
}

const activityOf = (
  row: ActivityRow,
  unreadable: Unreadable = () => undefined,
): TaskActivityView => {
  const data = parseJsonObject(
    row.data,
    (how) => `the data of entry ${row.id} of task ${row.task_id} (${how})`,
    unreadable,
  );
  return {
    id: row.id,
    kind: row.kind as TaskActivityKind,
    runId: row.run_id,
    actor: { kind: row.actor as TaskActor["kind"], agentId: row.actor_agent },
    body: row.body,
    data,
    createdAt: row.created_at,
  };
};

/**
 * Statuses whose pure transition parks or closes a task without representing new active work:
 * entering them keeps `updated_at` intact and is excluded from `last_activity_at` ordering.
 * The `task_activity` status entry is still written with `Date.now()` for timeline audit,
 * `completedAt`, inbox clearing, and `archiveStale` quiet-period tracking.
 */
const QUIET_TRANSITION_STATUSES = [
  "later",
  "done",
  "cancelled",
] as const satisfies readonly BoardTaskStatus[];

const QUIET_TRANSITION_SQL = QUIET_TRANSITION_STATUSES.map(
  (status) => `'${status}'`,
).join(", ");

/**
 * A task with its comment count and its executor's newest run's status, start and why it waits,
 * which the board and every card show: a mentioned agent answering is not the task running.
 */
const SELECT_TASK = `
  SELECT t.*,
         CASE WHEN t.base_task_number IS NOT NULL THEN (
           SELECT source.branch
           FROM task upstream
           JOIN task_workspace source ON source.task_id = upstream.id
           JOIN task_workspace target ON target.task_id = t.id AND target.position = 0
           WHERE upstream.number = t.base_task_number AND upstream.project_id = t.project_id
             AND (source.directory_id = target.directory_id OR source.directory_id IN (
               SELECT sibling.directory_id FROM project_repo_checkout mine
               JOIN project_repo_checkout sibling ON sibling.repo_id = mine.repo_id
               WHERE mine.directory_id = target.directory_id AND mine.project_id = t.project_id
             ))
         ) END AS upstream_branch,
         -- Old Worker proposals only recorded the execution chat. Never reattach
         -- a task the user has explicitly detached, or infer from a relinked chat.
         CASE WHEN t.parent_id IS NULL AND t.created_by_agent IS NOT NULL THEN
           (SELECT c.task_id FROM conversation c
             WHERE c.id = t.origin_conversation_id AND c.task_id IS NOT NULL
               AND c.deleted_at IS NULL AND c.task_id <> t.id
               AND NOT EXISTS (SELECT 1 FROM task_activity a WHERE a.task_id = t.id AND a.kind = 'parent'))
         END AS origin_task_id,
         -- Same insertion order as lastStatusEntry, using task_activity_task (task_id, kind).
         CASE WHEN t.status = 'done' THEN
           (SELECT a.created_at FROM task_activity a WHERE a.task_id = t.id AND a.kind = 'status'
             ORDER BY a.rowid DESC LIMIT 1)
         END AS completed_at,
         (SELECT MAX(a.created_at) FROM task_activity a
           WHERE a.task_id = t.id
             AND NOT (
               a.kind = 'status'
               AND json_valid(a.data)
               AND json_extract(a.data, '$.to') IN (${QUIET_TRANSITION_SQL})
             )) AS last_activity_at,
         (SELECT COUNT(*) FROM task_activity a WHERE a.task_id = t.id AND a.kind = 'comment') AS comments,
         latest.id AS run_id, latest.status AS run_status,
         COALESCE(latest.started_at, latest.created_at) AS run_started_at,
         CASE WHEN latest.started_at IS NOT NULL THEN latest.finished_at END AS run_finished_at,
         latest.queue_reason AS run_queue_reason
    FROM task t
    LEFT JOIN task_run latest ON latest.rowid = (
      SELECT r.rowid FROM task_run r WHERE r.task_id = t.id AND r.agent_id IS NULL
       ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1)`;

export { executorOf } from "@yuki/client-contracts";

/** The kinds that put a task away and bring it back: the only entries that do not bring it back. */
const ARCHIVE_KINDS: readonly TaskActivityKind[] = ["archived", "unarchived"];

/** The ends of a run: the one an archive stopped does not bring its task back. */
const RUN_ENDS: readonly TaskActivityKind[] = [
  "run_completed",
  "run_failed",
  "run_interrupted",
];

export class TaskStore {
  readonly #store: Store;
  readonly #warn: (line: string) => void;
  // What was said already of a column that holds what it should not: a task's own, or an entry's.
  // Once each for as long as this store lives, for the board's lists are read on every look.
  readonly #said = new Set<string>();

  constructor(store: Store, warn: (line: string) => void = () => undefined) {
    this.#store = store;
    this.#warn = warn;
  }

  /** To hand wherever a row is read: says of that row's own column, once, what it could not be read as. */
  #unreadableOf(key: string): Unreadable {
    return (what) => {
      if (this.#said.has(key)) {
        return;
      }
      this.#said.add(key);
      this.#warn(
        `[tasks] ${what} could not be read as it was written, and is shown as empty`,
      );
    };
  }

  /**
   * Make a task, with its number and its first entry, in one write: a task whose timeline starts
   * in the middle is wrong, and so is a number given out twice.
   */
  create(input: NewTask): TaskRecord {
    const id = newId();
    const now = Date.now();
    const status = input.status ?? DEFAULT_TASK_STATUS;
    // The directories it works in, the first first: one row each, and the task's own columns are
    // the first row's. The project it belongs to is its own column, not a directory's.
    const directoryIds = input.directoryIds ?? [];
    const projectId = input.projectId ?? null;
    this.#store.transaction(() => {
      this.#store.run(
        `INSERT INTO task
           (id, title, description, description_attachments, status, created_by_agent, assignee_agent, model_override, dispatch, conversation_id, origin_conversation_id,
            project_id, machine_id, workspace_mode, execution_mode, base_branch, base_task_number, branch_slug, parent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.title,
        input.description ?? "",
        JSON.stringify(input.descriptionAttachments ?? []),
        status,
        input.createdByAgent ?? null,
        input.assigneeAgent ?? null,
        input.modelOverride ?? null,
        input.dispatch ? JSON.stringify(input.dispatch) : null,
        input.conversationId ?? null,
        input.conversationId ?? null,
        projectId,
        input.machineId ?? null,
        input.workspaceMode ?? "local",
        input.executionMode === "swarm" ? "swarm" : "single",
        typeof input.baseBranch === "string" ? input.baseBranch : null,
        typeof input.baseBranch === "number" ? input.baseBranch : null,
        branchSlug(input.branchSlug) ?? null,
        input.parentId ?? null,
        now,
        now,
      );
      directoryIds.forEach((one, position) => {
        this.#store.run(
          "INSERT INTO task_workspace (task_id, directory_id, position) VALUES (?, ?, ?)",
          id,
          one,
          position,
        );
      });
      this.#log(
        id,
        "created",
        input.createdByAgent === undefined
          ? { kind: "user", agentId: null }
          : { kind: "agent", agentId: input.createdByAgent },
        { data: { status, ...input.origin } },
      );
    });
    return this.get(id)!;
  }

  get(id: string): TaskRecord | undefined {
    const row = this.#store.readOne(
      readTaskRow,
      `${SELECT_TASK} WHERE t.id = ?`,
      id,
    );
    if (row === undefined) {
      return undefined;
    }
    return recordOf(row, this.#workspacesOf(id), this.#unreadableOf(row.id));
  }

  pullRequestLinks(taskId: string): string[] {
    return this.#store
      .readAll(
        rowOf({ url: sqlText }),
        "SELECT url FROM task_pull_request WHERE task_id = ? ORDER BY id",
        taskId,
      )
      .map(({ url }) => url);
  }

  hasPullRequestLink(taskId: string, url: string): boolean {
    return (
      this.#store.get(
        "SELECT 1 FROM task_pull_request WHERE task_id = ? AND url = ?",
        taskId,
        url,
      ) !== undefined
    );
  }

  setPullRequestLink(taskId: string, url: string, remove: boolean): boolean {
    const sql = remove
      ? "DELETE FROM task_pull_request WHERE task_id = ? AND url = ?"
      : "INSERT INTO task_pull_request(task_id, url) VALUES (?, ?) ON CONFLICT DO NOTHING";
    return this.#store.run(sql, taskId, url).changes !== 0;
  }

  /** A task by id or by number: the board says `12`, the wire says an id, and both are one task. */
  find(idOrNumber: string): TaskRecord | undefined {
    const byId = this.get(idOrNumber);
    if (byId !== undefined) {
      return byId;
    }
    if (!/^#?\d+$/u.test(idOrNumber)) {
      return undefined;
    }
    const row = this.#store.readOne(
      readTaskRow,
      `${SELECT_TASK} WHERE t.number = ?`,
      Number(idOrNumber.replace("#", "")),
    );
    if (row === undefined) {
      return undefined;
    }
    return recordOf(
      row,
      this.#workspacesOf(row.id),
      this.#unreadableOf(row.id),
    );
  }

  /** The board: the task touched last first. */
  list(): TaskRecord[] {
    // The workspaces of every task in one read: the board is read on every look, and a read for
    // each task would be a query for each row of the list.
    const workspaces = this.#workspacesByTask();
    return this.#store
      .readAll(
        readTaskRow,
        `${SELECT_TASK} ORDER BY t.updated_at DESC, t.number DESC`,
      )
      .map((row) =>
        recordOf(row, workspaces.get(row.id) ?? [], this.#unreadableOf(row.id)),
      );
  }

  /** Non-archived, non-finished Swarm tasks (used to reconcile eager SwarmState on startup). */
  listActiveSwarmTasks(): TaskRecord[] {
    const workspaces = this.#workspacesByTask();
    return this.#store
      .readAll(
        readTaskRow,
        `${SELECT_TASK} WHERE t.execution_mode = 'swarm' AND t.archived_at IS NULL AND t.status NOT IN (${FINISHED_SQL}) ORDER BY t.updated_at DESC, t.number DESC`,
      )
      .map((row) =>
        recordOf(row, workspaces.get(row.id) ?? [], this.#unreadableOf(row.id)),
      );
  }

  /** Switch a task one-way from single mode into Swarm mode. */
  setExecutionMode(id: string, mode: "swarm"): boolean {
    const { changes } = this.#store.run(
      "UPDATE task SET execution_mode = ?, updated_at = ? WHERE id = ? AND execution_mode != ?",
      mode,
      Date.now(),
      id,
      mode,
    );
    return changes > 0;
  }

  /** Update a task's persisted model override (`task.model_override`). */
  setModelOverride(id: string, model: string | null): boolean {
    const { changes } = this.#store.run(
      "UPDATE task SET model_override = ?, updated_at = ? WHERE id = ?",
      model,
      Date.now(),
      id,
    );
    return changes > 0;
  }

  /** One indexed read for the client list. Edits and background runs never move a status boundary. */
  waitPeriods(ids: string[]): Map<string, TaskWaitPeriod[]> {
    const periods = new Map<string, TaskWaitPeriod[]>();
    if (ids.length === 0) {
      return periods;
    }
    const rows = this.#store.readAll(
      rowOf({
        id: sqlText,
        task_id: sqlText,
        created_at: sqlNumber,
        data: sqlText,
      }),
      `SELECT id, task_id, created_at, data FROM task_activity
        WHERE task_id IN (SELECT value FROM json_each(?)) AND kind = 'status'
        ORDER BY task_id, rowid`,
      JSON.stringify(ids),
    );
    for (const row of rows) {
      const id = row.task_id;
      const move = statusEntry(
        parseJsonObject(
          row.data,
          (how) => `the status of entry ${row.id} (${how})`,
          this.#unreadableOf(row.id),
        ),
      );
      const open = periods.get(id)?.at(-1);
      if (!move || move.from === "done" || move.from === "cancelled") {
        periods.delete(id);
      } else if (open && open.end === undefined) {
        if (move.from === open.status) {
          open.end = row.created_at;
        } else {
          periods.delete(id);
        }
      }
      if (move?.to === "in_review" || move?.to === "later") {
        const list = periods.get(id) ?? [];
        list.push({ status: move.to, start: row.created_at });
        periods.set(id, list);
      }
    }
    return periods;
  }

  /** A cleaned worktree (or an unmounted layer) still holds its name for a future run. */
  reservedBranches(directoryId: string, taskId: string): string[] {
    return this.#store
      .readAll(
        rowOf({ branch: sqlText }),
        `SELECT DISTINCT COALESCE(branch, allocated_branch) AS branch FROM task_workspace
       WHERE task_id <> ? AND (branch IS NOT NULL OR allocated_branch IS NOT NULL) AND directory_id IN (
         SELECT ? UNION
         SELECT sibling.directory_id FROM project_repo_checkout mine
         JOIN project_repo source ON source.id = mine.repo_id
         JOIN project_repo other ON other.canonical_key = source.canonical_key
         JOIN project_repo_checkout sibling ON sibling.repo_id = other.id
         WHERE mine.directory_id = ?
       )`,
        taskId,
        directoryId,
        directoryId,
      )
      .map((row) => row.branch);
  }

  /** Every task's workspaces, in their order, from one read. */
  #workspacesByTask(): Map<string, TaskWorkspaceRecord[]> {
    const out = new Map<string, TaskWorkspaceRecord[]>();
    for (const row of this.#store.all(
      "SELECT task_id, directory_id, path, branch, allocated_branch, branch_changed, base_ref, base_commit, base_sync FROM task_workspace ORDER BY task_id, position",
    )) {
      const taskId = row.task_id as string;
      const one = this.#workspaceRow(taskId, row);
      const known = out.get(taskId);
      if (known === undefined) {
        out.set(taskId, [one]);
      } else {
        known.push(one);
      }
    }
    return out;
  }

  /** One task's workspaces, in their order. */
  #workspacesOf(taskId: string): TaskWorkspaceRecord[] {
    return this.#store
      .all(
        "SELECT directory_id, path, branch, allocated_branch, branch_changed, base_ref, base_commit, base_sync FROM task_workspace WHERE task_id = ? ORDER BY position",
        taskId,
      )
      .map((row) => this.#workspaceRow(taskId, row));
  }

  #workspaceRow(taskId: string, row: Row): TaskWorkspaceRecord {
    const directoryId = row.directory_id as string;
    const baseRef = (row.base_ref as string | null) ?? null;
    const baseCommit = (row.base_commit as string | null) ?? null;
    const baseSync = baseSyncOf(row.base_sync, (how) => {
      this.#unreadableOf(`ws:${taskId}:${directoryId}`)(
        `the base sync record of task ${taskId}'s workspace ${directoryId} (${how})`,
      );
    });
    return {
      directoryId,
      path: (row.path as string | null) ?? null,
      branch: (row.branch as string | null) ?? null,
      ...(typeof row.allocated_branch === "string"
        ? { allocatedBranch: row.allocated_branch }
        : {}),
      ...(row.branch_changed === 1 ? { branchChanged: true as const } : {}),
      ...(baseRef !== null ? { baseRef } : {}),
      ...(baseCommit !== null ? { baseCommit } : {}),
      ...(baseSync !== undefined ? { baseSync } : {}),
    };
  }

  /**
   * Change a task, one entry per field that really changed: "status, title" as one entry cannot
   * answer when it moved to review. A change that changes nothing writes nothing and does not
   * touch the task.
   */
  update(
    id: string,
    changes: TaskChanges,
    actor: TaskActor,
  ): TaskRecord | undefined {
    const before = this.get(id);
    if (before === undefined) {
      return undefined;
    }
    const next = {
      title: changes.title ?? before.title,
      description: changes.description ?? before.description,
      descriptionAttachments:
        changes.descriptionAttachments === undefined
          ? before.descriptionAttachments
          : [...changes.descriptionAttachments],
      status: changes.status ?? before.status,
      conversationId:
        changes.conversationId === undefined
          ? before.conversationId
          : changes.conversationId,
      pinned: false,
    };
    const entries: [TaskActivityKind, Record<string, unknown>][] = [];
    if (next.title !== before.title) {
      entries.push([
        "title",
        titleData({ from: before.title, to: next.title }),
      ]);
    }
    if (
      next.description !== before.description ||
      !sameAttachments(
        next.descriptionAttachments,
        before.descriptionAttachments,
      )
    ) {
      entries.push(["description", {}]);
    }
    if (next.status !== before.status) {
      entries.push([
        "status",
        statusData({
          from: before.status,
          to: next.status,
          ...(changes.statusReason === undefined
            ? {}
            : { reason: changes.statusReason }),
        }),
      ]);
    }
    if (next.conversationId !== before.conversationId) {
      entries.push([
        "conversation",
        conversationData({
          from: before.conversationId,
          to: next.conversationId,
        }),
      ]);
    }
    const willRevive = before.archivedAt != null && entries.length > 0;
    const requestedPinned =
      changes.pinned === undefined ? before.pinned === true : changes.pinned;
    next.pinned =
      requestedPinned &&
      isTaskPinnable({
        status: next.status,
        archivedAt: willRevive ? null : before.archivedAt,
      });
    const pinnedChanged = next.pinned !== (before.pinned === true);
    if (entries.length === 0 && !pinnedChanged) {
      return before;
    }
    const preserveUpdatedAt =
      entries.length === 0 ||
      (entries.length === 1 &&
        entries[0]?.[0] === "status" &&
        next.status !== before.status &&
        QUIET_TRANSITION_STATUSES.some((status) => status === next.status));
    this.#store.transaction(() => {
      for (const [kind, data] of entries) {
        this.#log(id, kind, actor, {
          data,
          messageId: kind === "status" ? changes.reviewReplyId : undefined,
        });
      }
      this.#store.run(
        `UPDATE task
            SET title = ?, description = ?, description_attachments = ?, status = ?, conversation_id = ?, pinned = ?, updated_at = ?
          WHERE id = ?`,
        next.title,
        next.description,
        JSON.stringify(next.descriptionAttachments),
        next.status,
        next.conversationId,
        next.pinned ? 1 : 0,
        preserveUpdatedAt ? before.updatedAt : Date.now(),
        id,
      );
    });
    return this.get(id);
  }

  /** Something that happened to a task besides a change to its fields; it counts as touching it. */
  record(
    taskId: string,
    kind: TaskActivityKind,
    actor: TaskActor,
    detail: ActivityDetail = {},
  ): TaskActivityView | undefined {
    if (this.get(taskId) === undefined) {
      return undefined;
    }
    return this.#store.transaction(() => {
      this.#store.run(
        "UPDATE task SET updated_at = ? WHERE id = ?",
        Date.now(),
        taskId,
      );
      return this.#log(taskId, kind, actor, detail);
    });
  }

  /* ---------------------------------------------------------------- the graph's rows */

  /** Every edge, oldest first: the graph is read whole, since a rule can reach across it. */
  dependencies(): DependencyRecord[] {
    return this.#store
      .readAll(
        readDependencyRow,
        "SELECT * FROM task_dependency ORDER BY created_at, rowid",
      )
      .map(dependencyOf);
  }

  /**
   * `taskId` waits for `dependsOnId`. Returns what was there before (undefined when the edge is
   * new), so the caller can say what changed. Checking it is the graph's, not this.
   */
  setDependency(
    taskId: string,
    dependsOnId: string,
    requireDone: boolean,
  ): DependencyRecord | undefined {
    const before = this.#store.readOne(
      readDependencyRow,
      "SELECT * FROM task_dependency WHERE task_id = ? AND depends_on_id = ?",
      taskId,
      dependsOnId,
    );
    this.#store.run(
      `INSERT INTO task_dependency (task_id, depends_on_id, require_done, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (task_id, depends_on_id) DO UPDATE SET require_done = excluded.require_done`,
      taskId,
      dependsOnId,
      requireDone ? 1 : 0,
      Date.now(),
    );
    return before === undefined ? undefined : dependencyOf(before);
  }

  /** Whether there was such an edge to take away. */
  removeDependency(taskId: string, dependsOnId: string): boolean {
    return (
      this.#store.run(
        "DELETE FROM task_dependency WHERE task_id = ? AND depends_on_id = ?",
        taskId,
        dependsOnId,
      ).changes > 0
    );
  }

  /**
   * The worktree a run made for the task in one of its directories, which the next run finds. The
   * task's own two columns are the first directory's row: both are written here, in one write, so
   * they cannot say different things.
   */
  setWorktree(
    id: string,
    directoryId: string,
    path: string,
    branch: string,
    baseSync?: TaskBaseSyncView,
    allocated = false,
  ): void {
    const now = Date.now();
    this.#store.transaction(() => {
      const sync = baseSync
        ? ", base_ref = ?, base_commit = ?, base_sync = ?"
        : "";
      this.#store.run(
        `UPDATE task_workspace SET
            allocated_branch = CASE WHEN branch IS NULL THEN ? ELSE allocated_branch END,
            branch_changed = branch_changed OR (branch IS NOT NULL AND branch <> ?),
            path = ?, branch = ?${sync}
          WHERE task_id = ? AND directory_id = ?`,
        allocated ? branch : null,
        branch,
        path,
        branch,
        ...(baseSync
          ? [baseSync.baseRef, baseSync.startCommit, JSON.stringify(baseSync)]
          : []),
        id,
        directoryId,
      );
      this.#store.run(
        `UPDATE task SET worktree_path = ?, worktree_branch = ?, updated_at = ?
          WHERE id = ? AND EXISTS (
            SELECT 1 FROM task_workspace
             WHERE task_id = task.id AND directory_id = ? AND position = 0
          )`,
        path,
        branch,
        now,
        id,
        directoryId,
      );
    });
  }

  /** Keep the last observed branch for reopening. A late cleanup cannot erase a newer checkout. */
  clearWorktree(
    id: string,
    directoryId: string,
    previous: { path: string; branch: string | null },
    branch: string | null = previous.branch,
  ): boolean {
    return this.#store.transaction(() => {
      const position = this.#store.readValue(
        sqlNumber,
        `UPDATE task_workspace
            SET path = NULL, branch_changed = branch_changed OR (branch IS NOT ?), branch = ?
          WHERE task_id = ? AND directory_id = ? AND path = ? AND branch IS ?
          RETURNING position`,
        branch ?? previous.branch,
        branch,
        id,
        directoryId,
        previous.path,
        previous.branch,
      );
      if (position === 0) {
        this.#store.run(
          "UPDATE task SET worktree_path = NULL, worktree_branch = ?, updated_at = ? WHERE id = ?",
          branch,
          Date.now(),
          id,
        );
      }
      return position !== undefined;
    });
  }

  /**
   * Whether anything is a regular subtask of this one: a task done because its subtasks are waits
   * for its archive before its worktree goes (`tasks/cleanup.ts`). Excludes system-managed Bug
   * Review subtasks, which share the parent's worktree rather than owning work of their own.
   */
  hasChildren(taskId: string): boolean {
    return (
      this.#store.get(
        `SELECT 1 AS one FROM task t
          WHERE t.parent_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM task_bug_review b WHERE b.review_task_id = t.id
            )
          LIMIT 1`,
        taskId,
      ) !== undefined
    );
  }

  /**
   * The tasks that are done, cancelled or archived and still have a worktree's path somewhere:
   * its removal was asked for and did not happen (the machine was away, or the worktree was not
   * clean then).
   */
  withWorktrees(): TaskRecord[] {
    const workspaces = this.#workspacesByTask();
    return this.#store
      .readAll(
        readTaskRow,
        `${SELECT_TASK} WHERE (t.status IN (${FINISHED_SQL}) OR t.archived_at IS NOT NULL)
           AND EXISTS (SELECT 1 FROM task_workspace w WHERE w.task_id = t.id AND w.path IS NOT NULL)`,
      )
      .map((row) =>
        recordOf(row, workspaces.get(row.id) ?? [], this.#unreadableOf(row.id)),
      );
  }

  /** The newest `status` entry of a task: who moved it last, and why. */
  lastStatusEntry(taskId: string): TaskActivityView | undefined {
    const row = this.#store.readOne(
      readActivityRow,
      `SELECT * FROM task_activity WHERE task_id = ? AND kind = 'status'
        ORDER BY rowid DESC LIMIT 1`,
      taskId,
    );
    return row === undefined
      ? undefined
      : activityOf(row, this.#unreadableOf(row.id));
  }

  /** A delegating task keeps its own status even when the host restarts. */
  retainExecutor(id: string): void {
    this.#store.run("UPDATE task SET runs_with_children = 1 WHERE id = ?", id);
  }

  /** Make the task a subtask of another, or (null) of none. Checking it is the graph's. */
  setParent(id: string, parentId: string | null): void {
    this.#store.run(
      "UPDATE task SET parent_id = ?, updated_at = ? WHERE id = ?",
      parentId,
      Date.now(),
      id,
    );
  }

  /* ---------------------------------------------------------------- archiving */

  /**
   * Put the task away, saying so on its timeline: who did it (`by`), and the rest of what the
   * entry keeps (`archivedEntry`). The caller decides whether it may be; this only writes it.
   */
  archive(
    id: string,
    by: string,
    actor: TaskActor,
    data: Record<string, unknown>,
    at: number = Date.now(),
  ): void {
    this.#store.transaction(() => {
      this.#store.run(
        "UPDATE task SET archived_at = ?, archived_by = ?, pinned = 0, updated_at = ? WHERE id = ?",
        at,
        by,
        at,
        id,
      );
      this.#log(id, "archived", actor, { data: { by, ...data } });
    });
  }

  /** Bring the task back to the board, saying why (`cause`: an entry's kind, or `manual`). */
  unarchive(id: string, actor: TaskActor, data: Record<string, unknown>): void {
    this.#store.transaction(() => {
      this.#store.run(
        "UPDATE task SET archived_at = NULL, archived_by = NULL, pinned = 0, updated_at = ? WHERE id = ?",
        Date.now(),
        id,
      );
      this.#log(id, "unarchived", actor, { data });
    });
  }

  /** When each task's timeline last moved: the time of its newest entry. */
  lastActivity(): Map<string, number> {
    return new Map(
      this.#store
        .readAll(
          rowOf({ task_id: sqlText, at: sqlNumber }),
          "SELECT task_id, MAX(created_at) AS at FROM task_activity GROUP BY task_id",
        )
        .map((row) => [row.task_id, Number(row.at)]),
    );
  }

  /**
   * The rule that brings an archived task back, in the one place every timeline entry is written:
   * anything new on it (a comment, a status, a run, an artifact, the graph) means it is not put
   * away any more, whoever put it away. Only the entries of archiving itself are not news, and
   * neither is the end of a run the archive stopped, which arrives after it. The task comes back
   * with an entry that says what brought it.
   */
  #revive(
    taskId: string,
    kind: TaskActivityKind,
    runId: string | undefined,
  ): void {
    if (ARCHIVE_KINDS.includes(kind)) {
      return;
    }
    const row = this.#store.readOne(
      rowOf({ archived_at: sqlNullableNumber }),
      "SELECT archived_at FROM task WHERE id = ?",
      taskId,
    );
    if (row?.archived_at === null || row?.archived_at === undefined) {
      return;
    }
    if (runId !== undefined && RUN_ENDS.includes(kind)) {
      const archived = this.#store.readOne(
        rowOf({ data: sqlText }),
        `SELECT data FROM task_activity WHERE task_id = ? AND kind = 'archived'
          ORDER BY rowid DESC LIMIT 1`,
        taskId,
      );
      const stopped = (
        JSON.parse(archived?.data ?? "{}") as { stoppedRuns?: unknown }
      ).stoppedRuns;
      if (Array.isArray(stopped) && stopped.includes(runId)) {
        return;
      }
    }
    this.#store.run(
      "UPDATE task SET archived_at = NULL, archived_by = NULL, pinned = 0 WHERE id = ?",
      taskId,
    );
    this.#log(
      taskId,
      "unarchived",
      { kind: "system", agentId: null },
      {
        data: { cause: kind },
      },
    );
  }

  /** Remove a task and, with it, its timeline and its edges. */
  remove(id: string): boolean {
    return this.#store.run("DELETE FROM task WHERE id = ?", id).changes > 0;
  }

  /** Only comments carry message content on the public task timeline. */
  #joinedActivities(taskId: string): {
    view: TaskActivityView;
    messageData: Record<string, unknown> | null;
    messageId: string | null;
  }[] {
    return this.#store
      .readAll(
        readJoinedActivityRow,
        `SELECT a.id, a.task_id, a.run_id, a.kind, a.actor, a.actor_agent, a.created_at,
          a.message_id, COALESCE(m.text, a.body) AS body,
          a.data AS activity_data, m.data AS message_data
         FROM task_activity a LEFT JOIN message m ON a.kind = 'comment' AND m.id = a.message_id
         WHERE a.task_id = ? ORDER BY a.rowid`,
        taskId,
      )
      .map((row) => {
        const warn = this.#unreadableOf(row.id);
        const messageData =
          row.message_data === null
            ? null
            : parseJsonObject(
                row.message_data,
                (how) =>
                  `the linked message data of entry ${row.id} of task ${row.task_id} (${how})`,
                warn,
              );
        const data =
          row.kind === "comment" && messageData !== null
            ? stripTaskActivityMessageData(messageData)
            : parseJsonObject(
                row.activity_data,
                (how) =>
                  `the data of entry ${row.id} of task ${row.task_id} (${how})`,
                warn,
              );
        return {
          view: {
            id: row.id,
            kind: row.kind as TaskActivityKind,
            runId: row.run_id,
            actor: {
              kind: row.actor as TaskActor["kind"],
              agentId: row.actor_agent,
            },
            body: row.body,
            data,
            createdAt: row.created_at,
          },
          messageData,
          messageId: row.message_id,
        };
      });
  }

  /** started_at marks preparation. Only run_started records when execution began. */
  runStarts(taskId: string): Record<string, number> {
    const starts = this.#store.readAll(
      rowOf({ run_id: sqlText, created_at: sqlNumber }),
      `SELECT run_id, created_at FROM task_activity
       WHERE task_id = ? AND kind = 'run_started' AND run_id IS NOT NULL ORDER BY rowid`,
      taskId,
    );
    return Object.fromEntries(
      starts.map((row) => [row.run_id, row.created_at]),
    );
  }

  /** Everything that happened to a task, oldest first. */
  activity(taskId: string): TaskActivityView[] {
    return this.#joinedActivities(taskId).map(({ view }) => view);
  }

  /**
   * Task timeline entries with typed comment classification (`TaskCommentKind`) derived from the
   * linked chat message metadata, keeping the public `activity()` wire shape untouched.
   */
  inboxActivities(taskId: string): TaskInboxActivity[] {
    const rows = this.#joinedActivities(taskId);
    // Load just the current review's answer, never earlier replies or tool traces.
    const move = rows.findLast(({ view }) => view.kind === "status");
    if (move !== undefined && move.messageId !== null) {
      move.view.body =
        this.#store.readValue(
          sqlText,
          "SELECT text FROM message WHERE id = ?",
          move.messageId,
        ) ?? null;
    }
    return rows.map(({ view, messageData }) => {
      const commentKind: TaskCommentKind =
        view.kind === "comment"
          ? taskCommentKind(
              taskMessageMeta(messageData ?? view.data),
              commentEntry(messageData ?? view.data),
            )
          : "general";
      return Object.assign(view, { commentKind });
    });
  }

  #log(
    taskId: string,
    kind: TaskActivityKind,
    actor: TaskActor,
    detail: ActivityDetail,
  ): TaskActivityView {
    const id = newId();
    if (detail.keepArchived !== true) {
      this.#revive(taskId, kind, detail.runId);
    }
    this.#store.run(
      `INSERT INTO task_activity (id, task_id, run_id, kind, actor, actor_agent, body, data, created_at, message_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      taskId,
      detail.runId ?? null,
      kind,
      actor.kind,
      actor.agentId,
      detail.body ?? null,
      JSON.stringify(detail.data ?? {}),
      Date.now(),
      detail.messageId ?? null,
    );
    const row = this.#store.readOne(
      readActivityRow,
      "SELECT * FROM task_activity WHERE id = ?",
      id,
    );
    if (!row) {
      throw new Error("Missing activity after insert");
    }
    return activityOf(row);
  }
}
