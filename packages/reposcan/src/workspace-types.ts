import {
  type LinkedPullRequestDiff,
  type PullRequestDiffError,
  type WorkspaceChangeKind,
  type WorkspaceDiffView,
  type TaskWorkspacePullRequestResult,
  type TaskWorkspacePullRequestDetailsResult,
  type WorkspaceStatusView,
} from "@yuki/client-contracts";

export type WorkspaceOpError =
  | "no_workspace"
  | "not_a_repository"
  | "bad_path"
  | "no_such_change"
  | "stale_comparison"
  | "file_io"
  | "git_failed";

export interface ComparisonOptions {
  readonly base?: string | null;
  readonly remoteName?: string;
  readonly defaultBranch?: string | null;
  readonly explicitBase?: boolean;
  readonly taskBranchPrefix?: string;
  readonly savedComparison?: string | null;
}

export type WorkspaceStatusRequest = ComparisonOptions & {
  readonly root: string;
  readonly scope: string;
  readonly refreshRemote?: boolean;
};

export type WorkspaceStatusReply =
  | { readonly status: WorkspaceStatusView }
  | { readonly error: WorkspaceOpError; readonly detail?: string };

export type WorkspaceDiffRequest = ComparisonOptions & {
  readonly root: string;
  readonly scope: string;
  readonly path: string;
  readonly from?: string;
  readonly committed?: string;
};

export type WorkspaceDiffReply =
  | { readonly diff: WorkspaceDiffView }
  | { readonly error: WorkspaceOpError; readonly detail?: string };

export interface WorkspaceDiffBatchItem {
  readonly path: string;
  readonly from?: string | null;
}

export type WorkspaceDiffBatchRequest = ComparisonOptions & {
  readonly root: string;
  readonly scope: string;
  readonly items: readonly WorkspaceDiffBatchItem[];
  readonly committed?: string;
};

export type WorkspaceDiffBatchEntry =
  | { readonly ok: true; readonly diff: WorkspaceDiffView }
  | {
      readonly ok: false;
      readonly error: WorkspaceOpError;
      readonly detail?: string;
    };

export type WorkspaceDiffBatchReply =
  | {
      readonly results: Record<string, WorkspaceDiffBatchEntry>;
      readonly truncated?: boolean;
    }
  | { readonly error: WorkspaceOpError; readonly detail?: string };

export interface WorkspacePullRequestRequest {
  readonly canonicalKey?: string;
  readonly remoteName?: string;
  readonly root: string;
  readonly scope: string;
  readonly branch?: string | null;
  /** An explicitly linked PR instead of a lookup by branch. */
  readonly linkedUrl?: string;
}

export type WorkspacePullRequestReply = TaskWorkspacePullRequestResult;
export interface WorkspacePullRequestDiffRequest {
  readonly root: string;
  readonly url: string;
}
export type WorkspacePullRequestDiffReply =
  | LinkedPullRequestDiff
  | { error: PullRequestDiffError };
export type WorkspacePullRequestDetailsRequest = Omit<
  WorkspacePullRequestRequest,
  "linkedUrl"
> & {
  readonly branch: string;
  readonly delivery?: boolean;
};
export type WorkspacePullRequestDetailsReply =
  TaskWorkspacePullRequestDetailsResult;

export interface WorkspaceExecOptions {
  timeoutMs?: number;
  maxBuffer?: number;
  /** Object directory to read from a temporary bare merge preview. */
  previewSource?: string;
}

export interface WorkspaceExecResult {
  readonly ok: boolean;
  readonly stdout: string;
}

export interface WorkspaceGitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly said: string;
}

export interface WorkspaceOpsDeps {
  readonly git: (
    args: readonly string[],
    cwd: string,
    what: string,
    options?: { maxStdout?: number; limitMs?: number },
  ) => Promise<WorkspaceGitResult>;
  readonly exec?: (
    command: string,
    args: readonly string[],
    cwd: string,
    options?: WorkspaceExecOptions,
  ) => Promise<WorkspaceExecResult>;
  readonly warn?: (message: string) => void;
}

export interface StatusEntry {
  readonly path: string;
  readonly from: string | null;
  readonly change: WorkspaceChangeKind;
  readonly staged: boolean;
  readonly unstaged?: boolean;
}
