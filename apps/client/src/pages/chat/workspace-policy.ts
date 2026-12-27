/*
 * What the workspace's panel decides from what it is told, with nothing drawn and nothing
 * asked: which workspace of a task there is to read, what it says of itself where a branch is
 * named, what may be done in it — a file opened on its diff, a commit offered — and, in the
 * host's own words, why a commit it would not make was not made. Each is a function of what it
 * is given, so each is tried on its own (`workspace-tree.test.ts`).
 */
import type {
  BoardTaskDetail,
  WorkspacePullRequestState,
  WorkspacePullRequestView,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { uiText } from "../../i18n";
import { problemText } from "../../services/problem-text";

/**
 * The workspace of a task there is to read, as its page says of it; undefined while there is
 * none. A worktree a run has made is one, the first of the task's projects first. A task that
 * works in `local` has no worktree: its project's own directory is the workspace, which no run
 * has to make, so it is there as soon as the task has a project.
 */
export function workspaceOf(
  task: Pick<BoardTaskDetail, "projectId" | "workspace" | "workspaces">,
): { projectId: string } | undefined {
  if (task.workspace.mode === "local" && task.projectId !== null) {
    return { projectId: task.projectId };
  }
  const made = (task.workspaces ?? []).find((one) => one.path !== null);
  if (made !== undefined) {
    return { projectId: made.projectId };
  }
  // A host older than `workspaces` tells of the one there is: the task's own project's.
  return task.workspaces === undefined &&
    task.workspace.path !== null &&
    task.projectId !== null
    ? { projectId: task.projectId }
    : undefined;
}

/**
 * Whether the workspace is a plain folder, as its status says of it: no repository, so no
 * branch, nothing changed and nothing to commit — and its files all the same. A host older than
 * `isGit` says nothing of it, and is taken at that.
 */
export function notGit(status: WorkspaceStatusView | undefined): boolean {
  return status !== undefined && status.isGit === false;
}

/**
 * What is said where the branch is named: the branch; that there is no repository, where the
 * workspace is a plain folder; that the branch has no name of its own, as a detached HEAD has
 * not.
 */
export function branchWords(status: WorkspaceStatusView | undefined): string {
  if (status === undefined) {
    return "";
  }
  if (notGit(status)) {
    return uiText("workspaceNotRepository");
  }
  return status.branch ?? uiText("workspaceBranchUnknown");
}

const reviewStates = {
  open: { icon: "gitPullRequest", tone: "green", label: "workspacePrOpen" },
  draft: { icon: "gitPullRequest", tone: "muted", label: "workspacePrDraft" },
  merged: { icon: "gitMerge", tone: "purple", label: "workspacePrMerged" },
  closed: { icon: "gitPullRequest", tone: "muted", label: "workspacePrClosed" },
} as const;

/** Keep the branch badge and the checks header consistent. */
export function pullRequestState(state: WorkspacePullRequestState) {
  const { icon, tone, label } = reviewStates[state];
  return { icon, tone, stateText: uiText(label) };
}

/** Shared presentation for both the workspace branch PR link and the composer status badge. */
export interface PullRequestBadgePresentation {
  icon: "gitPullRequest" | "gitMerge";
  tone: "green" | "muted" | "purple";
  stateText: string;
  url: string;
  label: string;
  fullLabel: string;
  iconTestID: string;
}

export function pullRequestBadge(
  pr: WorkspacePullRequestView | null,
  testIdPrefix: string,
): PullRequestBadgePresentation | null {
  if (pr === null) {
    return null;
  }
  const meta = pullRequestState(pr.state);
  const label =
    pr.state === "open"
      ? uiText("workspacePrNumber", { number: pr.number })
      : uiText("workspacePrBadgeLabel", {
          number: pr.number,
          state: meta.stateText,
        });
  const fullLabel =
    pr.title !== undefined && pr.title !== ""
      ? uiText("workspacePrBadgeTitle", {
          number: pr.number,
          state: meta.stateText,
          title: pr.title,
        })
      : uiText("workspacePrBadgeLabel", {
          number: pr.number,
          state: meta.stateText,
        });
  return {
    ...meta,
    url: pr.url,
    label,
    fullLabel,
    iconTestID: `${testIdPrefix}-${pr.state}`,
  };
}

/** Whether a file opens on its diff: where git listed it as changed. Any other opens on its words. */
export function opensOnDiff(
  status: WorkspaceStatusView | undefined,
  path: string,
): boolean {
  return (
    !notGit(status) && status?.changes.some((one) => one.path === path) === true
  );
}

/**
 * Whether the commit is offered: where there is a repository and something in it to commit. A
 * plain folder has no commit to make, and an unchanged repository nothing to make one of.
 */
export function commitShown(status: WorkspaceStatusView | undefined): boolean {
  return status !== undefined && !notGit(status) && status.changes.length > 0;
}

/** The code a failure was refused with, where the host gave one. */
export function codeOf(problem: unknown): string | undefined {
  return problem instanceof WireError ? problem.problem?.code : undefined;
}

/**
 * Why a commit the host would not make was not made: it says so first, then the host's reason,
 * where the reason is one of its own (DESIGN §13); else what went wrong.
 */
export function commitFailure(problem: unknown): string {
  const code = codeOf(problem);
  return code === "nothing_to_commit"
    ? uiText("workspaceCommitNothing")
    : code === "git_identity_missing"
      ? uiText("workspaceCommitNoAuthor")
      : code === "not_a_repository"
        ? uiText("workspaceCommitNotRepository")
        : problemText(problem);
}

/**
 * Why a file that was opened could not be read: that it has no change to show, where it has
 * none; else what went wrong.
 */
export function openedFailure(problem: unknown): string {
  if (codeOf(problem) === "stale_comparison") {
    return uiText("workspaceStale");
  }
  return codeOf(problem) === "no_such_change"
    ? uiText("workspaceNoChange")
    : workspaceProblem(problem);
}

export function workspaceProblem(problem: unknown): string {
  switch (codeOf(problem)) {
    case "file_changed":
      return uiText("workspaceChanged");
    case "read_only":
      return uiText("workspaceReadOnly");
    case "too_large":
      return uiText("workspaceLarge");
    case "file_io":
      return uiText("workspaceIo");
    case "no_workspace":
      return uiText("workspaceUnavailable");
    case "bad_path":
      return uiText("workspaceBadPath");
    default:
      return problemText(problem);
  }
}
