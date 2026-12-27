import {
  type TaskActor,
  type TaskArchivedFilter,
  TASK_ARCHIVED_FILTERS,
  type TaskFields,
  type TaskWorkspaceMode,
  type TaskDraftEdits,
  type TaskArgs,
} from "@yuki/client-contracts";
import { isList, isOneOf } from "@yuki/json";
import { Args, Refusal } from "@yuki/host-core/wire";
import type { FieldsInput } from "./board";
import { bugReviewSpec } from "./worker-runtime";
import type { NewTaskInput, DependencyInput } from "./creation";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `archived` as a call sends it: absent is the board without the archived tasks. */
export function archivedFilterOf(
  value: unknown,
): TaskArchivedFilter | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isOneOf(value, TASK_ARCHIVED_FILTERS)) {
    throw new TypeError(
      `tasks.list: archived is ${TASK_ARCHIVED_FILTERS.join(" or ")}`,
    );
  }
  return value;
}

/** The fields a call may carry, as strings: the board says which are valid. */
export function fieldsOf(args: Args<TaskFields>): FieldsInput {
  // Absent `attachments` leaves the description's files as they are; `[]` clears them.
  const attachments = args.raw("attachments");
  return {
    title: args.optionalString("title"),
    description: args.optionalString("description"),
    ...(attachments === undefined
      ? {}
      : { attachments: args.strings("attachments") }),
    status: args.optionalString("status"),
    pinned: args.optionalBoolean("pinned"),
  };
}

/** Validate that a deprecated `workspace` wire argument is either absent or a known mode string. */
export function requireValidWorkspaceArg(
  where: string,
  asked: string | undefined,
): TaskWorkspaceMode | undefined {
  if (asked === undefined) {
    return undefined;
  }
  if (asked !== "worktree" && asked !== "local") {
    throw new TypeError(
      `${where} is not configurable, got ${JSON.stringify(asked)}`,
    );
  }
  return asked;
}

/**
 * Enforce that callers cannot override the host-determined workspace mode: Git repositories always
 * use `"worktree"` (isolated worktree / LayerFS) and non-Git directories always use `"local"`.
 * Absent is the standard path; a legacy caller sending the exact matching mode stays compatible.
 */
export function requireHostWorkspace(
  where: string,
  asked: string | undefined,
  resolved: TaskWorkspaceMode,
): void {
  const mode = requireValidWorkspaceArg(where, asked);
  if (mode === undefined || mode === resolved) {
    return;
  }
  throw new TypeError(
    resolved === "worktree"
      ? `${where} cannot be "local"; Git repositories always use an isolated worktree`
      : `${where} cannot be "worktree"; non-Git directories always use local`,
  );
}

/**
 * What a call edits on its way to the board: the fields a draft's user may change, and who does the
 * work and which project it targets (`TaskDraftEdits`). Older clients may still send
 * `edits.workspace`; it is checked against the host-determined mode for the target directory.
 */
export function draftEditsOf(args: Args): FieldsInput & {
  branchSlug?: string | undefined;
  assignee?: string | undefined;
  modelOverride?: string | null | undefined;
  bugReview?: TaskDraftEdits["bugReview"];
  requestedWorkspace?: TaskWorkspaceMode | undefined;
  projectId?: string | undefined;
} {
  const raw = args.raw("edits");
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isObject(raw)) {
    throw new TypeError("tasks.confirmDraft: edits must be an object");
  }
  const edits = new Args<TaskDraftEdits>({
    op: "call",
    target: "tasks",
    action: "confirmDraft",
    args: raw,
  });
  const requestedWorkspace = requireValidWorkspaceArg(
    "tasks.confirmDraft: edits.workspace",
    edits.legacyString("workspace"),
  );
  const projectId = edits.optionalString("projectId");
  return {
    ...fieldsOf(edits),
    branchSlug: edits.optionalString("branchSlug"),
    bugReview: raw.bugReview === null ? null : bugReviewSpec(raw.bugReview),
    assignee: edits.optionalString("assignee"),
    modelOverride: edits.nullableString("modelOverride"),
    ...(requestedWorkspace === undefined ? {} : { requestedWorkspace }),
    ...(projectId === undefined ? {} : { projectId }),
  };
}

/** A string of `tasks.create`: `tasks.create: <what> must be a string`. */
function stringOf(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`tasks.create: ${what} must be a string`);
  }
  return value;
}

/** `create`'s `tasks`: what each one is, as the board reads it (`NewTaskInput`). */
export function newTasksOf(args: Args<TaskArgs["create"]>): NewTaskInput[] {
  const raw = args.raw("tasks");
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new TypeError("tasks.create: tasks must be a list of at least one");
  }
  return raw.map((entry, i) => {
    if (!isObject(entry)) {
      throw new TypeError(`tasks.create: tasks[${i}] must be an object`);
    }
    const one = new Args<NewTaskInput>({
      op: "call",
      target: "tasks",
      action: "create",
      args: entry,
    });
    const dependsOn = entry.dependsOn ?? [];
    if (!Array.isArray(dependsOn)) {
      throw new TypeError(`tasks.create: tasks[${i}].dependsOn must be a list`);
    }
    return {
      bugReview: bugReviewSpec(entry.bugReview),
      title: one.string("title"),
      branchSlug: one.optionalString("branchSlug"),
      description: one.optionalString("description"),
      assignee: one.string("assignee"),
      modelOverride: one.optionalString("modelOverride"),
      dependsOn: dependsOn.map((edge, j): DependencyInput => {
        if (!isObject(edge) || typeof edge.task !== "string") {
          throw new TypeError(
            `tasks.create: tasks[${i}].dependsOn[${j}] needs a task`,
          );
        }
        return { task: edge.task, requireDone: edge.requireDone === true };
      }),
      after: indexesOf(entry.after, `tasks[${i}].after`),
      under: one.optionalInteger("under"),
      base:
        entry.base === undefined || entry.base === null
          ? undefined
          : stringOf(entry.base, `tasks[${i}].base`),
    };
  });
}

/** A list of batch indexes; absent is none. */
function indexesOf(value: unknown, what: string): number[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    !isList(value) ||
    !value.every(
      (n): n is number => typeof n === "number" && Number.isInteger(n),
    )
  ) {
    throw new TypeError(`tasks.create: ${what} must be a list of integers`);
  }
  return value;
}

export const USER: TaskActor = { kind: "user", agentId: null };

export function unknownTask(id: string, message = `no task is ${id}`): Refusal {
  return new Refusal("unknown_task", message, { id });
}
