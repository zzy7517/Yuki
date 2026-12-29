import { taskNumberIn } from "@yuki/reposcan";
import { scopedModel } from "../agents";
import { resolveAssignee } from "./assignee";
import type { TaskBoardDeps } from "./board-dependencies";
import type { ProjectRecord } from "../projects";
import type { ReviewAssignment } from "./worker-runtime";
import type {
  TaskWorkspaceMode,
  TaskExecutionMode,
  TaskDraftData,
  BoardTaskView,
  TaskBugReviewSpec,
} from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";

/** A dependency as a caller names it: the task (`#N` or id), and whether only done resolves it. */
export interface DependencyInput {
  task: string;
  requireDone?: boolean | undefined;
}

/** One task of a batch the user makes (`TaskBoard.make`). */
export interface NewTaskInput {
  bugReview?: TaskBugReviewSpec | undefined;
  review?: ReviewAssignment | undefined;
  title: string;
  branchSlug?: string | undefined;
  description?: string | undefined;
  /** Who executes it: an agent's name or id. */
  assignee: string;
  modelOverride?: string | undefined;
  dispatch?: BoardTaskView["dispatch"];
  executionMode?: TaskExecutionMode | undefined;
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
    ...(draft.executionMode === "swarm"
      ? { executionMode: draft.executionMode }
      : {}),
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

/** Resolve the batch against the selected project and machine before writing rows. */
export function projectPlacement(
  project: ProjectRecord,
  input: {
    directoryIds?: readonly string[] | undefined;
    machineId?: string | undefined;
    repoIds?: readonly string[] | undefined;
  },
  projects: TaskBoardDeps["projects"],
): TaskPlacement {
  const asked = [...new Set(input.directoryIds)];
  if (project.mode === "git") {
    const machineId =
      input.machineId ??
      project.machineConfigs[0]?.machineId ??
      project.checkouts[0]?.machineId;
    if (machineId === undefined) {
      throw new Refusal(
        "machine_required",
        `Choose a machine to run tasks in ${project.name}.`,
        { projectId: project.id },
      );
    }
    if (asked.length > 0) {
      const boundIds = new Set(
        project.checkouts
          .filter((one) => one.machineId === machineId)
          .map((one) => one.directoryId),
      );
      for (const id of asked) {
        if (!boundIds.has(id)) {
          throw new Refusal(
            "directory_not_in_project",
            `${id} is not a bound checkout of ${project.name} on that machine.`,
            { projectId: project.id, directoryId: id },
          );
        }
      }
      return { projectId: project.id, directoryIds: asked, machineId };
    }
    const dirs = projects.resolveGitWorkspaces(
      project,
      machineId,
      input.repoIds,
    );
    return {
      projectId: project.id,
      directoryIds: dirs.map((one) => one.id),
      machineId,
    };
  }
  if (asked.length === 0) {
    const first = project.directories[0];
    if (first === undefined) {
      throw new Refusal(
        "project_has_no_directory",
        `${project.name} works in no directory: add one to the project before working in it.`,
        { projectId: project.id },
      );
    }
    return {
      projectId: project.id,
      directoryIds: [first.id],
      ...(project.machineId !== null && project.machineId !== ""
        ? { machineId: project.machineId }
        : {}),
    };
  }
  for (const id of asked) {
    if (!project.directories.some((one) => one.id === id)) {
      throw new Refusal(
        "directory_not_in_project",
        `${id} is not one of ${project.name}'s directories: a task works in the directories of its project.`,
        { projectId: project.id, directoryId: id },
      );
    }
  }
  return {
    projectId: project.id,
    directoryIds: asked,
    ...(project.machineId !== null && project.machineId !== ""
      ? { machineId: project.machineId }
      : {}),
  };
}

export function firstAssigneeMachine(
  input: readonly NewTaskInput[],
  deps: Pick<TaskBoardDeps, "agents" | "primaryMachineId">,
): string | undefined {
  const id = resolveAssignee(input[0]?.assignee, deps.agents);
  return id === undefined
    ? undefined
    : (deps.agents.get(id)?.machineId ?? deps.primaryMachineId);
}

/** Assign the executor and optional reviewer on the same machine before creating a task. */
export function planAssignment(
  entry: NewTaskInput,
  index: number,
  placement: TaskPlacement,
  workspace: TaskWorkspaceMode,
  deps: Pick<TaskBoardDeps, "agents" | "primaryMachineId" | "executorFits">,
): { assigneeAgent: string; modelOverride: string | undefined } {
  const { projectId, machineId } = placement;
  const assigneeAgent = resolveAssignee(entry.assignee, deps.agents);
  if (assigneeAgent === undefined) {
    throw new Error(`task ${index + 1} needs an executor`);
  }
  // Whoever works in a project is to run on its machine: asked of the project it works in.
  deps.executorFits?.(assigneeAgent, projectId);
  const agent = deps.agents.get(assigneeAgent);
  if (!agent || agent.systemRole) {
    throw new Error("Choose an ordinary agent.");
  }
  if (
    machineId !== undefined &&
    (agent.machineId ?? deps.primaryMachineId) !== undefined &&
    (agent.machineId ?? deps.primaryMachineId) !== machineId
  ) {
    throw new Refusal(
      "agent_other_machine",
      `${agent.name} runs on another machine than this task targets.`,
      { agentId: agent.id, machineId },
    );
  }
  if (entry.review) {
    const reviewer = deps.agents.get(entry.review.agentId);
    if (
      !reviewer ||
      reviewer.systemRole ||
      (reviewer.machineId ?? deps.primaryMachineId) !==
        (agent.machineId ?? deps.primaryMachineId)
    ) {
      throw new Error("Choose a reviewer on the task machine");
    }
    if (workspace !== "worktree") {
      throw new Error("Bug Review requires a Git workspace");
    }
  }
  const modelOverride = scopedModel(agent, entry.modelOverride);
  return { assigneeAgent, modelOverride };
}

/** Old records encode an upstream task in the default branch name. */
export function legacyBase(
  branch: string,
  upstream: (number: number) => string | null | undefined,
): { base: string; baseTaskNumber?: number } {
  const number = taskNumberIn(branch);
  if (number === undefined) {
    return { base: branch };
  }
  return { base: upstream(number) ?? branch, baseTaskNumber: number };
}
