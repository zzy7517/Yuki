import {
  compareTaskPinned,
  isExecutingRunStatus,
  isTaskPinnable,
  type BoardTaskView,
  type ProjectView,
} from "@yuki/client-contracts";
import { compareGroupNames } from "./group-sort";

export const running = (task: BoardTaskView): boolean =>
  (task.status === "in_progress" || task.status === "later") &&
  isExecutingRunStatus(task.runStatus);
export const problem = (task: BoardTaskView): boolean =>
  task.status === "blocked" ||
  (task.status === "in_progress" && task.runStatus === "failed");

export interface TaskBranch {
  task: BoardTaskView;
  parent?: TaskBranch;
  children: TaskBranch[];
  activity: number;
  active: number;
  alerts: number;
  pinned: boolean;
  visible: boolean;
}

export function taskTree(
  tasks: readonly BoardTaskView[],
  options: {
    selected?: string | undefined;
    history: boolean;
    backlog: boolean;
    sort: "recent" | "az";
    excluded: ReadonlySet<string>;
  },
) {
  const nodes = new Map<string, TaskBranch>();
  for (const task of tasks) {
    if (
      task.archivedAt != null ||
      (task.projectId !== undefined &&
        task.projectId !== null &&
        task.projectId !== "" &&
        options.excluded.has(task.projectId))
    ) {
      continue;
    }
    nodes.set(task.id, {
      task,
      children: [],
      visible: false,
      pinned: task.pinned === true && isTaskPinnable(task),
      activity: Math.max(
        task.createdAt,
        task.runStartedAt ?? 0,
        task.lastActivityAt ?? task.updatedAt,
      ),
      active: 0,
      alerts: 0,
    });
  }
  for (const node of nodes.values()) {
    const parent = nodes.get(
      node.task.parentId ?? node.task.originTaskId ?? "",
    );
    if (parent && parent !== node) {
      node.parent = parent;
    }
  }

  // A later manual reparent can close a cycle with a legacy source edge.
  // Prefer the explicit tree. Resolve every chain only once.
  const settled = new Set<TaskBranch>();
  for (const node of nodes.values()) {
    if (settled.has(node)) {
      continue;
    }
    const path = new Set<TaskBranch>();
    let at: TaskBranch | undefined = node;
    while (at && !settled.has(at)) {
      if (path.has(at)) {
        let cut = at;
        while (
          cut.task.parentId !== undefined &&
          cut.task.parentId !== null &&
          cut.task.parentId !== "" &&
          cut.parent &&
          cut.parent !== at
        ) {
          cut = cut.parent;
        }
        delete cut.parent;
        break;
      }
      path.add(at);
      at = at.parent;
    }
    for (const item of path) {
      settled.add(item);
    }
  }

  // Walk bottom-up so a finished parent remains as context for any active
  // descendant.
  const roots: TaskBranch[] = [];
  for (const node of nodes.values()) {
    if (node.parent) {
      node.parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const order = [...roots];
  for (const node of order) {
    for (const child of node.children) order.push(child);
  }
  const branches: TaskBranch[] = [];
  for (const node of order.reverse()) {
    const { task, parent } = node;
    const ended = task.status === "done" || task.status === "cancelled";
    // Keep a passed Bug Review subtask visible under its active parent until the parent itself closes.
    const keepCompletedReview =
      task.status === "done" &&
      Boolean(task.bugReviewTargetId) &&
      parent !== undefined &&
      parent.task.status !== "done" &&
      parent.task.status !== "cancelled";
    node.children = node.children
      .filter((child) => child.visible)
      .sort((a, b) => a.task.number - b.task.number);
    if (node.children.length > 0) {
      branches.push(node);
    }
    node.visible =
      node.children.length > 0 ||
      (ended
        ? options.history || keepCompletedReview
        : task.id === options.selected ||
          task.status !== "backlog" ||
          (task.parentId !== undefined &&
            task.parentId !== null &&
            task.parentId !== "") ||
          (task.originTaskId !== undefined && task.originTaskId !== "") ||
          options.backlog);
    if (parent && node.visible) {
      parent.activity = Math.max(parent.activity, node.activity);
      parent.active += node.active + Number(running(task));
      parent.alerts += node.alerts + Number(problem(task));
      parent.pinned ||= node.pinned;
    }
  }
  const visible = roots
    .filter((node) => node.visible)
    .sort(
      (a, b) =>
        compareTaskPinned(a, b) ||
        (options.sort === "az"
          ? compareGroupNames(a.task.title, b.task.title)
          : b.activity - a.activity) ||
        b.task.number - a.task.number,
    );
  return { roots: visible, nodes, branches };
}

/** Keep a single indent. Deeper descendants name their immediate parent. */
export function expandedTasks(
  roots: TaskBranch[],
  folded: ReadonlySet<string>,
): BoardTaskView[] {
  const stack = [...roots].reverse();
  const items: BoardTaskView[] = [];
  while (stack.length) {
    const node = stack.pop();
    if (!node) {
      break;
    }
    items.push(node.task);
    if (!folded.has(node.task.id)) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        const child = node.children[i];
        if (child) stack.push(child);
      }
    }
  }
  return items;
}

export function projectLabels(
  projects: readonly ProjectView[],
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const p of projects) {
    counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
  }
  return new Map(
    projects.map((p) => [
      p.id,
      counts.get(p.name) === 1 ? p.name : `${p.name} · ${p.display}`,
    ]),
  );
}
