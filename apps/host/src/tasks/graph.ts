/** Dependencies follow the checkout recorded for each directory. */
import type {
  BoardTaskStatus,
  TaskDependencyState,
  TaskWorkspaceMode,
} from "@yuki/client-contracts";
import {
  taskGraphCheckMutation,
  taskGraphDerive,
  taskGraphEdgeState,
  taskGraphGatePacked,
  taskGraphPropagate,
  type TaskGraphMutationCheck,
} from "@yuki/native";
/**
 * The task graph: which task waits for which, which task is part of which, and what follows.
 *
 * Pure graph algorithms (edge state, V-51 held/gate deduplication, parent status derivation and
 * deepest-first propagation, and effective-wait cycle/crossing validation) are single-sourced in
 * Blood (`native/core/tasks.blood`) over integer node indices (`0..N-1` ordered by `task.number`).
 * This class builds the index snapshot and formats user-facing error messages.
 */

/** The worktree a task has in one of the directories it works in. */
interface GraphWorkspace {
  directoryId: string;
  /** The branch it was made on, once one was (`workspace.ts`): the default name, or one of its own. */
  branch: string | null;
}

/** What the graph needs of a task. */
export interface GraphTask {
  id: string;
  number: number;
  title: string;
  status: BoardTaskStatus;
  /** The first of `workspaces`: where its runs start. */
  projectId: string | null;
  workspaceMode: TaskWorkspaceMode;
  /** The task it is a subtask of. */
  parentId: string | null;
  runsWithChildren?: boolean | undefined;
  /** The branch its worktree was made on in the first project (`workspace.ts`), if one was. */
  branch?: string | null | undefined;
  /** Every directory it works in, in its order, with the branch of its worktree there. */
  workspaces?: readonly GraphWorkspace[] | undefined;
}

/** One edge: `taskId` waits for `dependsOnId`. */
export interface GraphEdge {
  taskId: string;
  dependsOnId: string;
  requireDone: boolean;
}

/** An edge a task waits on, with the task whose edge it is (itself, or a parent of it). */
interface HeldEdge extends GraphEdge {
  /** Whether the edge is a parent's, which the task waits on as part of it. */
  inherited: boolean;
}

/** Whether a task's work may start, as far as what it waits for goes. */
type Gate =
  | { state: "resolved" }
  /** Some of what it waits for is not resolved yet: these, oldest edge first. */
  | { state: "waiting"; waitingOn: GraphTask[] }
  /** Something it waits for was cancelled and never resolves: the user decides. */
  | { state: "broken"; cancelled: GraphTask[]; waitingOn: GraphTask[] };

/** Where a task's worktree starts when nobody said, as its dependencies decide it. */
type DerivedBase =
  /** Nothing to derive from: the project checkout's HEAD, as always. */
  | { kind: "none" }
  /** The one task it builds on is not done: its branch, which must exist. */
  | { kind: "branch"; task: GraphTask; branch: string }
  /** The one task it builds on is done, and its branch usually merged and gone: HEAD. */
  | { kind: "head"; task: GraphTask };

/** A parent's status as its subtasks make it, and why, for the timeline. */
interface Derived {
  status: BoardTaskStatus;
  /** `all_cancelled` when there is no subtask left to work on, which is the user's to decide. */
  reason: "subtasks" | "all_cancelled";
}

/** One parent status change produced by bottom-up forest propagation. */
export interface PropagatedMove {
  readonly id: string;
  readonly status: BoardTaskStatus;
  readonly reason: "subtasks" | "all_cancelled";
}

/** Missing task references inside the graph, board and tools have no Wire problem code. */
export function requireTask<T extends GraphTask>(
  reference: string,
  task: T | undefined,
): T {
  if (task === undefined) {
    throw new Error(`no such task: ${reference}`);
  }
  return task;
}

/** During batch validation there is no waiting task yet. Existing edges can
 * still change requireDone after their target was cancelled. */
export function checkNewDependency(
  target: GraphTask,
  waiter?: GraphTask,
): void {
  if (target.status !== "cancelled") {
    return;
  }
  const blocked = waiter ? `${nameOf(waiter)} cannot` : "nothing can";
  throw new Error(`${nameOf(target)} is cancelled, so ${blocked} wait for it`);
}

/** A task as a reader names it: `#12 "Title"`. */
export const nameOf = (task: Pick<GraphTask, "number" | "title">): string =>
  `#${task.number} "${task.title}"`;

/** Before allocation there is no ref to show or check out. */
export const branchKnown = (
  task: Pick<GraphTask, "number" | "branch"> & {
    workspaces?: readonly GraphWorkspace[] | undefined;
  },
  directoryId?: string | null,
): string | null => {
  const there =
    directoryId === undefined || directoryId === null
      ? undefined
      : (task.workspaces ?? []).find((one) => one.directoryId === directoryId);
  return there ? there.branch : (task.branch ?? null);
};

/** Why a cycle through the tree is one: said whenever subtasks are part of the question. */
const TREE_HINT =
  " (a subtask waits for what its parents wait for, and waiting for a parent is waiting for its subtasks)";

const STATUS_CODE: Record<BoardTaskStatus, number> = {
  backlog: 0,
  todo: 1,
  in_progress: 2,
  in_review: 3,
  later: 4,
  done: 5,
  blocked: 6,
  cancelled: 7,
};

interface IndexedEdge {
  readonly edge: GraphEdge;
  readonly target: GraphTask;
  readonly targetIndex: number;
  readonly targetStatusCode: number;
  readonly requireDoneBit: number;
}

const SMALL_PACKED_EDGES = new Uint32Array(64 * 4);

export class TaskGraph {
  readonly #ordered: readonly GraphTask[];
  readonly #index: Map<string, number>;
  readonly #tasks: Map<string, GraphTask>;
  readonly #edges: GraphEdge[] = [];
  /** Edges by the task that waits, in the order they were made. */
  readonly #out = new Map<string, GraphEdge[]>();
  /** Pre-indexed outgoing edges for zero-lookup Blood gate evaluation. */
  readonly #outIndexed = new Map<string, IndexedEdge[]>();
  /** Edges by the task waited for. */
  readonly #in = new Map<string, GraphEdge[]>();
  /** Subtasks by parent, oldest first (the order the tasks were given in, by number). */
  readonly #children = new Map<string, GraphTask[]>();

  constructor(tasks: Iterable<GraphTask>, edges: Iterable<GraphEdge>) {
    const all = [...tasks].sort((a, b) => a.number - b.number);
    this.#ordered = all;
    this.#index = new Map(all.map((task, idx) => [task.id, idx]));
    this.#tasks = new Map(all.map((task) => [task.id, task]));
    for (const task of all) {
      if (task.parentId !== null && this.#tasks.has(task.parentId)) {
        push(this.#children, task.parentId, task);
      }
    }
    for (const edge of edges) {
      // An edge to a task this graph was not given is not one it can answer for.
      const target = this.#tasks.get(edge.dependsOnId);
      const targetIndex = this.#index.get(edge.dependsOnId);
      if (
        !this.#tasks.has(edge.taskId) ||
        target === undefined ||
        targetIndex === undefined
      ) {
        continue;
      }
      this.#edges.push(edge);
      push(this.#out, edge.taskId, edge);
      push(this.#outIndexed, edge.taskId, {
        edge,
        target,
        targetIndex,
        targetStatusCode: STATUS_CODE[target.status],
        requireDoneBit: edge.requireDone ? 1 : 0,
      });
      push(this.#in, edge.dependsOnId, edge);
    }
  }

  task(id: string): GraphTask | undefined {
    return this.#tasks.get(id);
  }

  /* ---------------------------------------------------------------- the tree */

  /** The task's own subtasks, oldest first. */
  childrenOf(id: string): GraphTask[] {
    return this.#children.get(id) ?? [];
  }

  /** Only plan parents derive their status from their children. Delegating Workers still run. */
  derivesStatus(id: string): boolean {
    return (
      this.hasChildren(id) && this.#tasks.get(id)?.runsWithChildren !== true
    );
  }

  hasChildren(id: string): boolean {
    return this.childrenOf(id).length > 0;
  }

  /** Its parent, its parent's parent, and so on up. */
  ancestorsOf(id: string): GraphTask[] {
    const out: GraphTask[] = [];
    const seen = new Set<string>([id]);
    let parent = this.#tasks.get(id)?.parentId ?? null;
    while (parent !== null && !seen.has(parent)) {
      const task = this.#tasks.get(parent);
      if (task === undefined) {
        break;
      }
      out.push(task);
      seen.add(parent);
      parent = task.parentId;
    }
    return out;
  }

  /** Every task under it, at any depth. */
  descendantsOf(id: string): GraphTask[] {
    const out: GraphTask[] = [];
    const walk = (at: string): void => {
      for (const child of this.childrenOf(at)) {
        out.push(child);
        walk(child.id);
      }
    };
    walk(id);
    return out;
  }

  /**
   * The status of a plan, or undefined for a task that runs independently. Cancelled
   * subtasks are dropped work and do not count; with none left, the parent is blocked for the user
   * to decide (it is not cancelled itself, which would cancel what waits for it in turn).
   */
  derive(id: string): Derived | undefined {
    const children = this.childrenOf(id);
    if (!this.derivesStatus(id)) {
      return undefined;
    }
    return taskGraphDerive(children.map((child) => child.status));
  }

  /**
   * Deepest-first parent-child status propagation across the entire task forest in one Blood pass.
   * Cancelled parents are skipped; each returned move reflects already-propagated child statuses.
   */
  propagate(): PropagatedMove[] {
    if (this.#ordered.length === 0) {
      return [];
    }
    const moves = taskGraphPropagate(
      this.#ordered.map((task) => ({
        parentIndex:
          task.parentId === null
            ? null
            : (this.#index.get(task.parentId) ?? null),
        status: task.status,
        runsWithChildren: task.runsWithChildren === true,
      })),
    );
    return moves.map((move) => ({
      id: this.#orderedAt(move.index).id,
      status: move.status,
      reason: move.reason,
    }));
  }

  /* ---------------------------------------------------------------- the edges */

  /** What the task itself waits for. */
  dependenciesOf(id: string): GraphEdge[] {
    return this.#out.get(id) ?? [];
  }

  /** What waits for the task itself. */
  dependentsOf(id: string): GraphEdge[] {
    return this.#in.get(id) ?? [];
  }

  /** What the task waits on: its own edges and its parents', each target once, its own first. */
  heldBy(id: string): HeldEdge[] {
    const collected = this.#collectGateEdges(id);
    if (collected.count === 0) {
      return [];
    }
    if (collected.count === 1) {
      const only = collected.sources[0];
      if (only === undefined) {
        return [];
      }
      return [{ ...only.edge, inherited: collected.ownCount === 0 }];
    }
    const evaluated = taskGraphGatePacked(
      collected.packed,
      collected.count,
      true,
    );
    const out = evaluated.out;
    if (out === null) {
      return [];
    }
    const held: HeldEdge[] = [];
    for (let i = 0; i < evaluated.count; i += 1) {
      const ob = i * 3;
      const origIdx = out[ob];
      if (origIdx === undefined) {
        continue;
      }
      const source = collected.sources[origIdx];
      if (source === undefined) {
        throw new RangeError(`TaskGraph gate index out of range: ${origIdx}`);
      }
      held.push({
        ...source.edge,
        requireDone: out[ob + 1] === 1,
        inherited: origIdx >= collected.ownCount,
      });
    }
    return held;
  }

  /** Where one edge stands. A manual plan's status is its subtasks', so it answers for them. */
  stateOf(edge: GraphEdge): TaskDependencyState {
    const target = requireTask(
      edge.dependsOnId,
      this.#tasks.get(edge.dependsOnId),
    );
    return taskGraphEdgeState(target.status, edge.requireDone);
  }

  /** Copy raw direct and inherited edges before yielding. The packed buffer is shared. */
  gateInputs(id: string): [number, number, number, number][] {
    const { sources, ownCount } = this.#collectGateEdges(id);
    return sources.map((edge, index) => [
      edge.targetIndex,
      edge.targetStatusCode,
      edge.requireDoneBit,
      index < ownCount ? 0 : 1,
    ]);
  }

  /** Whether the task's work may start: what it and its parents wait for, all resolved. */
  gate(id: string): Gate {
    const collected = this.#collectGateEdges(id);
    if (collected.count === 0) {
      return { state: "resolved" };
    }
    if (collected.count === 1) {
      const only = collected.sources[0];
      if (only === undefined) {
        return { state: "resolved" };
      }
      const edgeState = taskGraphEdgeState(
        only.target.status,
        only.edge.requireDone,
      );
      if (edgeState === "resolved") {
        return { state: "resolved" };
      }
      if (edgeState === "cancelled") {
        return { state: "broken", cancelled: [only.target], waitingOn: [] };
      }
      return { state: "waiting", waitingOn: [only.target] };
    }
    const evaluated = taskGraphGatePacked(
      collected.packed,
      collected.count,
      false,
    );
    if (evaluated.state === "resolved") {
      return { state: "resolved" };
    }
    const out = evaluated.out;
    const waitingOn: GraphTask[] = [];
    const cancelled: GraphTask[] = [];
    if (out !== null) {
      for (let i = 0; i < evaluated.count; i += 1) {
        const ob = i * 3;
        const edgeState = out[ob + 2];
        if (edgeState === 0) {
          continue;
        }
        const origIdx = out[ob];
        if (origIdx === undefined) {
          continue;
        }
        const source = collected.sources[origIdx];
        if (source === undefined) {
          throw new RangeError(`TaskGraph gate index out of range: ${origIdx}`);
        }
        if (edgeState === 1) {
          waitingOn.push(source.target);
        } else if (edgeState === 2) {
          cancelled.push(source.target);
        }
      }
    }
    if (evaluated.state === "broken") {
      return { state: "broken", cancelled, waitingOn };
    }
    return { state: "waiting", waitingOn };
  }

  /* ---------------------------------------------------------------- changes the graph allows */

  /**
   * Refuse an edge that cannot be: to the task itself, to a task that is not there, to one that
   * was cancelled (it would be broken from the start), or one that closes a cycle — then the
   * message says which, as `#1 → #2 → #1`. An edge that is already there is not new: changing its
   * `requireDone` is always allowed.
   */
  checkEdge(taskId: string, dependsOnId: string): void {
    const task = requireTask(taskId, this.#tasks.get(taskId));
    const target = requireTask(dependsOnId, this.#tasks.get(dependsOnId));
    if (taskId === dependsOnId) {
      throw new Error(`${nameOf(task)} cannot wait for itself`);
    }
    if (
      this.dependenciesOf(taskId).some((e) => e.dependsOnId === dependsOnId)
    ) {
      return;
    }
    checkNewDependency(target, task);
    const check = this.#checkMutation("edge", taskId, dependsOnId);
    if (check.kind === "ancestor") {
      throw new Error(
        `${nameOf(task)} cannot wait for ${nameOf(target)}: it is part of it, and waiting for a parent is waiting for all of its subtasks, itself included`,
      );
    }
    if (check.kind === "descendant") {
      throw new Error(
        `${nameOf(task)} cannot wait for ${nameOf(target)}, its own subtask: a subtask waits for what its parents wait for, so it would wait for itself`,
      );
    }
    if (check.kind === "cycle") {
      const cycle = this.#formatCycle(check.cycle);
      throw new Error(
        `${nameOf(task)} cannot wait for ${nameOf(target)}: that would close a cycle, ${cycle}${
          this.hasChildren(dependsOnId) ||
          this.hasChildren(taskId) ||
          task.parentId !== null ||
          target.parentId !== null
            ? TREE_HINT
            : ""
        }`,
      );
    }
  }

  /**
   * Refuse a parent that cannot be: one that is not there, the task itself or one of its own
   * subtasks (a task cannot be its own ancestor), or one that closes a cycle of waiting, since a
   * subtask inherits what its new parent waits for and anything waiting for the parent now waits
   * for it.
   */
  checkParent(taskId: string, parentId: string): void {
    const task = requireTask(taskId, this.#tasks.get(taskId));
    const parent = requireTask(parentId, this.#tasks.get(parentId));
    const check = this.#checkMutation("parent", taskId, parentId);
    if (check.kind === "ok" || check.kind === "already_present") {
      return;
    }
    if (check.kind === "self" || check.kind === "descendant") {
      throw new Error(
        `${nameOf(parent)} cannot be the parent of ${nameOf(task)}: a task cannot be its own ancestor`,
      );
    }
    if (check.kind === "cycle") {
      throw new Error(
        `${nameOf(task)} cannot be a subtask of ${nameOf(parent)}: that would close a cycle, ${this.#formatCycle(check.cycle)}${TREE_HINT}`,
      );
    }
  }

  /**
   * The branch the task's worktree starts at in one of its directories when nobody named one, from
   * what it waits for: only one dependency, in that directory, a worktree of its own there, and no
   * subtasks on either side (a parent has no branch of its own work). Asked when the worktree is
   * made, not when the task is, because by then the other task may be done and its branch merged
   * away. `directoryId` left out is the task's first directory.
   */
  derivedBase(id: string, directoryId?: string | null): DerivedBase {
    const task = this.#tasks.get(id);
    const edges = this.dependenciesOf(id);
    const firstEdge = edges[0];
    if (
      task === undefined ||
      edges.length !== 1 ||
      firstEdge === undefined ||
      this.derivesStatus(id)
    ) {
      return { kind: "none" };
    }
    const target = requireTask(
      firstEdge.dependsOnId,
      this.#tasks.get(firstEdge.dependsOnId),
    );
    const where = directoryId ?? task.workspaces?.[0]?.directoryId;
    if (
      where === null ||
      where === undefined ||
      target.workspaceMode !== "worktree" ||
      !(target.workspaces ?? []).some((one) => one.directoryId === where) ||
      this.derivesStatus(target.id)
    ) {
      return { kind: "none" };
    }
    if (target.status === "done") {
      return { kind: "head", task: target };
    }
    const branch = branchKnown(target, where);
    return branch === null
      ? { kind: "none" }
      : { kind: "branch", task: target, branch };
  }

  /* ---------------------------------------------------------------- inside */

  #orderedAt(index: number): GraphTask {
    const task = this.#ordered[index];
    if (task === undefined) {
      throw new RangeError(`TaskGraph node index out of range: ${index}`);
    }
    return task;
  }

  #indexOf(id: string): number {
    const index = this.#index.get(id);
    if (index === undefined) {
      throw new Error(`no such task: ${id}`);
    }
    return index;
  }

  #collectGateEdges(id: string): {
    readonly count: number;
    readonly ownCount: number;
    readonly sources: readonly IndexedEdge[];
    readonly packed: Uint32Array;
  } {
    const own = this.#outIndexed.get(id);
    const parent = this.#tasks.get(id)?.parentId ?? null;
    if (parent === null) {
      if (own === undefined || own.length === 0) {
        return {
          count: 0,
          ownCount: 0,
          sources: [],
          packed: SMALL_PACKED_EDGES,
        };
      }
      const count = own.length;
      if (count === 1) {
        return {
          count: 1,
          ownCount: 1,
          sources: own,
          packed: SMALL_PACKED_EDGES,
        };
      }
      const packed =
        count <= 64 ? SMALL_PACKED_EDGES : new Uint32Array(count * 4);
      for (let i = 0; i < count; i += 1) {
        const entry = own[i];
        if (entry === undefined) {
          continue;
        }
        const base = i * 4;
        packed[base] = entry.targetIndex;
        packed[base + 1] = entry.targetStatusCode;
        packed[base + 2] = entry.requireDoneBit;
        packed[base + 3] = 0;
      }
      return { count, ownCount: count, sources: own, packed };
    }

    const sources: IndexedEdge[] = own === undefined ? [] : [...own];
    const ownCount = sources.length;
    const firstParent = parent === id ? undefined : this.#tasks.get(parent);
    const parentEdges =
      firstParent === undefined
        ? undefined
        : this.#outIndexed.get(firstParent.id);
    if (parentEdges !== undefined) {
      for (const entry of parentEdges) {
        sources.push(entry);
      }
    }
    let at: string | null = firstParent?.parentId ?? null;
    if (
      firstParent !== undefined &&
      at !== null &&
      at !== id &&
      at !== firstParent.id
    ) {
      const seen = new Set<string>([id, firstParent.id]);
      while (at !== null && !seen.has(at)) {
        const ancestor = this.#tasks.get(at);
        if (ancestor === undefined) {
          break;
        }
        seen.add(at);
        const ancestorEdges = this.#outIndexed.get(ancestor.id);
        if (ancestorEdges !== undefined) {
          for (const entry of ancestorEdges) {
            sources.push(entry);
          }
        }
        at = ancestor.parentId;
      }
    }
    const count = sources.length;
    if (count <= 1) {
      return { count, ownCount, sources, packed: SMALL_PACKED_EDGES };
    }
    const packed =
      count <= 64 ? SMALL_PACKED_EDGES : new Uint32Array(count * 4);
    for (let i = 0; i < count; i += 1) {
      const entry = sources[i];
      if (entry === undefined) {
        continue;
      }
      const base = i * 4;
      packed[base] = entry.targetIndex;
      packed[base + 1] = entry.targetStatusCode;
      packed[base + 2] = entry.requireDoneBit;
      packed[base + 3] = i >= ownCount ? 1 : 0;
    }
    return { count, ownCount, sources, packed };
  }

  #checkMutation(
    mode: "edge" | "parent",
    subjectId: string,
    targetId: string,
  ): TaskGraphMutationCheck {
    return taskGraphCheckMutation({
      nodes: this.#ordered.map((task) => ({
        parentIndex:
          task.parentId === null
            ? null
            : (this.#index.get(task.parentId) ?? null),
        runsWithChildren: task.runsWithChildren === true,
      })),
      edges: this.#edges.map((edge) => ({
        fromIndex: this.#indexOf(edge.taskId),
        toIndex: this.#indexOf(edge.dependsOnId),
      })),
      mode,
      subjectIndex: this.#indexOf(subjectId),
      targetIndex: this.#indexOf(targetId),
    });
  }

  #formatCycle(indices: readonly number[]): string {
    return indices.map((idx) => `#${this.#orderedAt(idx).number}`).join(" → ");
  }
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) {
    map.set(key, [value]);
  } else {
    list.push(value);
  }
}
