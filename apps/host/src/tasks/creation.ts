import type { TaskDraftData, BoardTaskView } from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";

/** A dependency as a caller names it: the task (`#N` or id), and whether only done resolves it. */
export interface DependencyInput {
  task: string;
  requireDone?: boolean | undefined;
}

/** One task of a batch the user makes (`TaskBoard.make`). */
export interface NewTaskInput {
  bugReview?: import("@yuki/client-contracts").TaskBugReviewSpec | undefined;
  review?: import("./worker-runtime").ReviewAssignment | undefined;
  title: string;
  branchSlug?: string | undefined;
  description?: string | undefined;
  /** Who executes it: an agent's name or id. */
  assignee: string;
  modelOverride?: string | undefined;
  dispatch?: BoardTaskView["dispatch"];
  dependsOn?: readonly DependencyInput[] | undefined;
  /** Earlier tasks of the batch it waits for, by index. */
  after?: readonly number[] | undefined;
  /** An earlier task of the batch it is a subtask of, by index; else the batch's parent. */
  under?: number | undefined;
  /** Where its worktree starts (`#N`, a branch or a commit; never one git would take for an option); absent or empty is derived. */
  base?: string | undefined;
}

export interface TaskPlacement {
  projectId: string;
  directoryIds: string[];
  machineId?: string;
}

/** A probe describes one machine and its ordered set of working directories. */
export function requireProbedPlacement(
  expected: TaskPlacement,
  actual: TaskPlacement,
): void {
  if (
    expected.projectId !== actual.projectId ||
    expected.machineId !== actual.machineId ||
    expected.directoryIds.length !== actual.directoryIds.length ||
    expected.directoryIds.some((id, i) => id !== actual.directoryIds[i])
  ) {
    throw new Refusal(
      "workspace_changed",
      "Workspace changed. Retry the task.",
    );
  }
}

export function taskTitle(
  value: string,
  subject: "task" | "draft" = "task",
): string {
  const title = value.trim();
  if (!title) {
    throw new Error(`a ${subject} needs a title`);
  }
  return title;
}

/** A numeric base may name a task that has yet to appear. A known task
 * in a different project cannot supply a branch for this one. */
export function baseTaskNumber(
  base: string,
  projectId: string | null,
  find: (
    number: string,
  ) => { projectId: string | null; number: number } | undefined,
): number | undefined {
  const digits = /^#?(\d+)$/u.exec(base)?.[1];
  if (digits === undefined) {
    return undefined;
  }
  // A full Git object ID can consist entirely of digits, including leading zeroes.
  const explicit = base.startsWith("#");
  if (!explicit && (digits.length === 40 || digits.length === 64)) {
    return undefined;
  }
  const number = Number(digits);
  if (!Number.isSafeInteger(number) || number < 1) {
    if (explicit) {
      throw new Error("Invalid base task number. Use a positive safe integer.");
    }
    return undefined;
  }
  const target = find(digits);
  if (target && target.projectId !== projectId) {
    throw new Error(
      `base #${target.number} belongs to a different project; choose a branch or task in the target project`,
    );
  }
  return number;
}

/** A model override belongs to the draft's assignee. A user can replace
 * it with another model or explicitly clear it with null. */
export function confirmedModel(
  draft: TaskDraftData,
  assignee: string,
  edited: string | null | undefined,
): string | undefined {
  if (edited !== undefined) {
    return edited ?? undefined;
  }
  return assignee === draft.assignee ? draft.modelOverride : undefined;
}

/** Both direct creation and user confirmation map draft IDs to board
 * references. Only confirmation applies edits to the saved proposal. */
export function taskFromDraft(
  draft: TaskDraftData,
  assignee: string,
  edits?: {
    title?: string | undefined;
    branchSlug?: string | undefined;
    description?: string | undefined;
    modelOverride?: string | null | undefined;
  },
): NewTaskInput {
  const confirming = edits !== undefined;
  const task: NewTaskInput = {
    title: edits?.title ?? draft.title,
    branchSlug: edits?.branchSlug ?? draft.branchSlug,
    description: edits?.description ?? draft.description,
    dispatch: draft.dispatch,
    assignee,
    modelOverride: confirming
      ? confirmedModel(draft, assignee, edits.modelOverride)
      : draft.modelOverride,
  };
  // Confirmation forwards even empty fields from a saved draft.
  const { base, dependsOn } = draft;
  if (base !== undefined && (confirming || base !== "")) {
    task.base = base;
  }
  if (dependsOn !== undefined && (confirming || dependsOn.length > 0)) {
    task.dependsOn = dependsOn.map(({ taskId, requireDone }) => ({
      task: taskId,
      requireDone,
    }));
  }
  return task;
}
