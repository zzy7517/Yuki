/*
 * What a task's branch is called: the one place both programs name it by. A repository is shared
 * by every host and project that lists it, and a task's number is a host's own, so the first name
 * may be another task's; the host reads the names for the board, the tools and git
 * (`apps/host/src/tasks/graph.ts`), and the remote program makes the worktree's branch on its
 * machine by the same names (`worktree.ts` here).
 */

/** What a task's branch is called before the task's number. */
const BRANCH = "yuki/task";

/** The branch a task's worktree is made on when no other task of the repository has the name: named here alone, for the graph, the board, the tools and git. */
export const branchOf = (number: number): string => `${BRANCH}-${number}`;

/** The task a base names, when it is a task's default branch name as the board stores `#N` (`TaskBoard.#baseOf`); none for any other base. The reading of `branchOf`. */
export const taskNumberIn = (base: string): number | undefined => {
  const mentioned = /^yuki\/task-(\d+)$/.exec(base.trim());
  return mentioned === null ? undefined : Number(mentioned[1]);
};

/** The task number named by any Yuki task branch (`yuki/task-<N>` or `yuki/task-<N>-<mark>…`). */
export const taskNumberFromBranch = (base: string): number | undefined => {
  const mentioned = /^yuki\/task-(\d+)(?:-|$)/.exec(base.trim());
  return mentioned === null ? undefined : Number(mentioned[1]);
};

/** A project's mark in its tasks' branches: the first eight marks of its id, which no project of any host shares, a project's id being made once by the host that lists it. */
export const projectMark = (projectId: string): string =>
  projectId.replaceAll("-", "").slice(0, 8);

/**
 * The directory name of a task's worktree: `task-<N>` for the task's primary project, or
 * `task-<N>-<mark>` for another project of that number.
 */
export const worktreeDirName = (
  number: number,
  projectId: string,
  primary: boolean,
): string =>
  primary ? `task-${number}` : `task-${number}-${projectMark(projectId)}`;

/** Single canonical matcher for a Yuki task worktree directory name (`task-<N>` or `task-<N>-<mark>`). */
const WORKTREE_DIR = /^task-(\d+)(?:-[a-zA-Z0-9]+)?$/;

/** Parse a Yuki task worktree directory name (`task-<N>` or `task-<N>-<mark>`). */
export const parseWorktreeDir = (
  name: string,
): { number: number } | undefined => {
  const match = WORKTREE_DIR.exec(name);
  return match === null ? undefined : { number: Number(match[1]) };
};

/** Whether a directory name is a plain `task-<N>` worktree directory (legacy nested layout). */
export const parseLegacyWorktreeDir = (
  name: string,
): { number: number } | undefined => {
  const match = /^task-(\d+)$/.exec(name);
  return match === null ? undefined : { number: Number(match[1]) };
};

/**
 * The names a task's branch may take, the first first. `yuki/task-<N>` unless another task of
 * the repository has it: a task of another project or of another host, for numbers are a host's
 * own and a repository is whoever's. Then `yuki/task-<N>-<the project's mark>`, and the same
 * with a count after it.
 */
export function branchNames(number: number, projectId: string): string[] {
  const marked = `${BRANCH}-${number}-${projectMark(projectId)}`;
  return [
    branchOf(number),
    marked,
    ...Array.from({ length: 8 }, (_value, at) => `${marked}-${at + 2}`),
  ];
}
