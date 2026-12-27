import { isTaskBranchPrefix } from "@yuki/client-contracts";

/** Validate a proposed ref independently of the legacy task-number layout. */
export function isValidTaskBranchName(name: string): boolean {
  const slash = name.lastIndexOf("/");
  const slug = name.slice(slash + 1);
  return (
    slash > 0 &&
    isTaskBranchPrefix(name.slice(0, slash)) &&
    name.length <= 128 &&
    !/^task-\d/u.test(slug) &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)
  );
}

const MAX_CANDIDATES = 1000;

/** Undo only suffixes that this allocator can produce. */
function withoutSuffix(name: string): string {
  return name.replace(/-([1-9]\d{0,3})$/u, (part, digits: string) =>
    Number(digits) >= 2 && Number(digits) <= MAX_CANDIDATES ? "" : part,
  );
}

function withoutNamespaceSuffix(name: string): string {
  const slash = name.indexOf("/");
  return slash === -1
    ? name
    : withoutSuffix(name.slice(0, slash)) + name.slice(slash);
}

/** For automatic base selection only. A namespace never proves ownership. */
export function isTaskBranchName(name: string, prefix?: string): boolean {
  const matches = (branch: string): boolean =>
    branch.startsWith("yuki/") ||
    (prefix !== undefined && prefix !== "" && branch.startsWith(`${prefix}/`));
  return matches(name) || matches(withoutNamespaceSuffix(name));
}

/** Verify the allocating machine's response before recording the new branch as managed. */
export function matchesTaskBranchAllocation(
  preferred: string,
  actual: string,
): boolean {
  return (
    isValidTaskBranchName(preferred) &&
    (preferred === actual ||
      preferred === withoutSuffix(actual) ||
      preferred === withoutNamespaceSuffix(actual))
  );
}

/** A branch and its descendants cannot coexist in Git. Move the namespace only if a parent blocks it. */
export function* taskBranchCandidates(
  name: string,
  occupied: readonly string[],
): Generator<string> {
  const parentBlocked = occupied.some((ref) => name.startsWith(`${ref}/`));
  const split = parentBlocked ? name.indexOf("/") : name.length;
  for (let i = 1; i <= MAX_CANDIDATES; i++) {
    const candidate =
      i === 1 ? name : `${name.slice(0, split)}-${i}${name.slice(split)}`;
    if (
      !occupied.some(
        (ref) =>
          ref === candidate ||
          ref.startsWith(`${candidate}/`) ||
          candidate.startsWith(`${ref}/`),
      )
    ) {
      yield candidate;
    }
  }
}

/** Base of legacy task branch names. */
const BRANCH = "yuki/task";

export const branchOf = (number: number): string => `${BRANCH}-${number}`;

/** Read an unmarked legacy task reference. New references store the task number separately. */
export const taskNumberIn = (base: string): number | undefined => {
  const mentioned = /^yuki\/task-(\d+)$/u.exec(base.trim());
  return mentioned === null ? undefined : Number(mentioned[1]);
};

/** The task number named by a legacy Yuki task branch (`yuki/task-<N>` or `yuki/task-<N>-<mark>…`). */
export const taskNumberFromBranch = (base: string): number | undefined => {
  const mentioned = /^yuki\/task-(\d+)(?:-|$)/u.exec(base.trim());
  return mentioned === null ? undefined : Number(mentioned[1]);
};

/** Short directory ID used in worktree paths and legacy branch names. */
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
const WORKTREE_DIR = /^task-(\d+)(?:-[a-zA-Z0-9]+)?$/u;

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
  const match = /^task-(\d+)$/u.exec(name);
  return match === null ? undefined : { number: Number(match[1]) };
};

/** Legacy candidates for older hosts and for verifying ownership of historical branches. */
export function branchNames(number: number, projectId: string): string[] {
  const marked = `${BRANCH}-${number}-${projectMark(projectId)}`;
  return [
    branchOf(number),
    marked,
    ...Array.from({ length: 8 }, (_value, at) => `${marked}-${at + 2}`),
  ];
}
