/*
 * A task's workspace, as its chat's panel reads it. Two things are asked of it, as of two
 * different things: Git — the files that changed and how each one did, one file's diff, and a
 * commit made of what there is — and the files themselves, one file's words among them, which
 * need no Git and read the same where the workspace is a plain folder. All of it is asked on the
 * machine the workspace is on, so it is the same over SSH as it is here; a task whose runs have
 * not started yet has no directory to ask of, which every answer here says.
 */

/** How one file changed in a task's workspace. */
export type WorkspaceChangeKind =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "untracked"
  | "conflicted";

/** One file a workspace's status names. */
export interface WorkspaceChangeView {
  /** The file's path, relative to the workspace, as git spells it. */
  path: string;
  /** The path a rename moved it from; null where nothing did. */
  from: string | null;
  change: WorkspaceChangeKind;
  /** Whether the change is staged in the index (git's first letter). */
  staged: boolean;
  /** Lines added and taken away, as git counts them; -1 where it does not (a binary file). */
  plus: number;
  minus: number;
}

/**
 * What is said of a task's workspace when it is asked: whether Git knows it, and where it does,
 * what Git says of it.
 */
export interface WorkspaceStatusView {
  /**
   * Whether the workspace is inside a Git repository. Where it is not (a plain folder a `local`
   * task works in) there is no branch and nothing changed, and the panel keeps to its files,
   * which need no Git (`tree`, `file`); a diff and a commit are refused (`not_a_repository`).
   */
  isGit: boolean;
  /** The branch checked out there; null where none is to name (not a repository, a detached HEAD). */
  branch: string | null;
  /** The workspace's directory, as its machine writes it. */
  path: string;
  /** The changes, in git's own order. */
  changes: WorkspaceChangeView[];
  /** Lines added and taken away over all the files. */
  plus: number;
  minus: number;
  /** More files changed than were listed; the rest are not shown. */
  truncated: boolean;
}

/** One line of a diff: a line both sides have, one added, or one taken away. */
export type WorkspaceDiffLine = {
  kind: "context" | "add" | "del";
  text: string;
};

/** One hunk of a file's diff, as git wrote it. */
export interface WorkspaceDiffHunk {
  /** The line the old side starts at, and how many lines of it the hunk holds. */
  oldStart: number;
  oldLines: number;
  /** The same, of the new side. */
  newStart: number;
  newLines: number;
  /** What follows the @@ in git's header (a function's name, usually); empty where nothing does. */
  heading: string;
  lines: WorkspaceDiffLine[];
}

/** One file's diff, against what the workspace's HEAD has. */
export interface WorkspaceDiffView {
  path: string;
  /** The path a rename moved it from; null where nothing did. */
  from: string | null;
  change: WorkspaceChangeKind;
  /** A file of bytes git will not diff as words: no hunks and no counts. */
  binary: boolean;
  /** The diff was cut at its limit; there is more than is shown. */
  truncated: boolean;
  hunks: WorkspaceDiffHunk[];
  plus: number;
  minus: number;
}

/** One file of a workspace, read to be read. */
export interface WorkspaceFileView {
  path: string;
  /** `text` is lines to read, `binary` a file of bytes, `missing` none at the path. */
  kind: "text" | "binary" | "missing";
  lines: string[];
  /** The file is longer than the limit; there is more than is shown. */
  truncated: boolean;
}

/** `taskWorkspace.tree`: the workspace's files, relative to it, as its machine walked them. */
export type TaskWorkspaceTreeResult = {
  files: string[];
  truncated: boolean;
};

/** `taskWorkspace.commit`: the commit that was made, named by its short hash. */
export type TaskWorkspaceCommitResult = { commit: string };

/**
 * What the `taskWorkspace` calls read. `projectId` names which of a task's workspaces is asked
 * of; absent is the first one, which is where its runs start. A task whose runs have not made a
 * workspace yet is refused (`no_workspace`), as is a workspace that has been taken away.
 */
export interface TaskWorkspaceArgs {
  status: { taskId: string; projectId?: string };
  /** `from` names where a rename moved the file from, as the status said: its taking-away is read with its adding. */
  diff: { taskId: string; path: string; from?: string; projectId?: string };
  file: { taskId: string; path: string; projectId?: string };
  tree: { taskId: string; projectId?: string };
  commit: { taskId: string; message: string; projectId?: string };
}

/** What the `taskWorkspace` calls answer. */
export interface TaskWorkspaceResults {
  status: WorkspaceStatusView;
  diff: WorkspaceDiffView;
  file: WorkspaceFileView;
  tree: TaskWorkspaceTreeResult;
  commit: TaskWorkspaceCommitResult;
}
