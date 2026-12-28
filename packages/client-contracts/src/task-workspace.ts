import type {
  WorkspaceSearch,
  WorkspaceSearchResult,
} from "./workspace-search";
import type { ChatNameSource } from "./product";
import type {
  BrowserBackendMode,
  BrowserControlAction,
  BrowserConsoleEntry,
  BrowserInputEvent,
  BrowserNavigateAction,
  BrowserProfileSpec,
  BrowserTabState,
  BrowserViewport,
  TaskWorkspaceBrowserAttachResult,
  TaskWorkspaceBrowserInputResult,
  TaskWorkspaceBrowserListResult,
  TaskWorkspaceBrowserNodesResult,
  TaskWorkspaceBrowserOpenResult,
} from "./browser";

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
  /** Also changed since staging. */
  unstaged?: boolean;
  /** Lines added and taken away, as git counts them; -1 where it does not (a binary file). */
  plus: number;
  minus: number;
}

/**
 * What is said of a task's workspace when it is asked: whether Git knows it, and where it does,
 * what Git says of it.
 */
export interface WorkspaceStatusView {
  headSha?: string;
  /** Net change from the comparison base to disk, falling back to HEAD. */
  summary?: {
    files: number;
    plus: number;
    minus: number;
    complete: boolean;
    scope: "branch" | "working";
  };
  /** Omitted by older hosts and for plain folders. Working changes remain separate. */
  comparison?: WorkspaceComparison;
  /**
   * Whether the workspace is inside a Git repository. Where it is not (a plain folder a `local`
   * task works in) there is no branch and nothing changed, and the panel keeps to its files,
   * which need no Git (`tree`, `file`); a diff and a commit are refused (`not_a_repository`).
   * Omitted when unknown (older hosts or a failed status read).
   */
  isGit?: boolean;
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

export interface WorkspaceComparison {
  branches: string[];
  target: string | null;
  custom: boolean;
  freshness: "cached" | "fetched" | "failed";
  /** A result about the selected remote-tracking snapshot only. */
  state:
    | "merged"
    | "same"
    | "ahead"
    | "diverged"
    | "equivalent"
    | "missing"
    | "detached"
    | "unborn"
    | "unrelated"
    | "error";
  /**
   * Why `error` when nothing failed. `crossed`: the branches merged each other's older tips, so
   * they have more than one common ancestor and none of them is the one to compare from.
   *
   * Not a state of its own: a client cannot draw a state it does not know, and one that does
   * not know this still says that the comparison is unavailable. Absent from an older host, and
   * whenever anything else is the matter.
   */
  cause?: "crossed";
  targetOid?: string;
  /** Commits on HEAD not reachable from target (when common ancestor is unique). */
  ahead?: number;
  /** Commits on target not reachable from HEAD (when common ancestor is unique). */
  behind?: number;
  /** Present only when the committed range was read successfully. */
  committed?: {
    /** Canonical `<target>:<oid>:<base>:<head>` token encoded with `formatComparisonSnapshot`. */
    snapshot: string;
    changes: WorkspaceChangeView[];
    truncated: boolean;
  };
}

/**
 * Decoded components of `WorkspaceComparison.committed.snapshot`:
 * - `target`: remote-tracking ref compared against (e.g. `origin/main`, never contains `:` or whitespace)
 * - `oid`: resolved commit OID of `target`
 * - `base`: unique merge-base commit OID between `oid` and `head`
 * - `head`: checkout `HEAD` commit OID
 */
export interface ComparisonSnapshotParts {
  target: string;
  oid: string;
  base: string;
  head: string;
}

const SNAPSHOT_OID_RE = /^[0-9a-f]{7,64}$/iu;
const SNAPSHOT_BAD_TARGET_RE = /[\s\u0000-\u001f\u007f]/u;

/** Encode comparison range parts into the wire `WorkspaceComparison.committed.snapshot` token. */
export function formatComparisonSnapshot(
  parts: ComparisonSnapshotParts,
): string {
  return `${parts.target}:${parts.oid}:${parts.base}:${parts.head}`;
}

/**
 * Parse a `WorkspaceComparison.committed.snapshot` token produced by `formatComparisonSnapshot`.
 * Returns `null` for empty, missing, extra-colon, whitespace/control-char, or non-hex-OID inputs.
 */
export function parseComparisonSnapshot(
  snapshot: string | null | undefined,
): ComparisonSnapshotParts | null {
  if (snapshot === undefined || snapshot === null || snapshot === "") {
    return null;
  }
  const segments = snapshot.split(":");
  if (segments.length !== 4) {
    return null;
  }
  const [target, oid, base, head] = segments;
  if (
    !target ||
    !oid ||
    !base ||
    !head ||
    SNAPSHOT_BAD_TARGET_RE.test(target) ||
    !SNAPSHOT_OID_RE.test(oid) ||
    !SNAPSHOT_OID_RE.test(base) ||
    !SNAPSHOT_OID_RE.test(head)
  ) {
    return null;
  }
  return { target, oid, base, head };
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

import { base64EncodedLength } from "./runtime-inventory";
/** Allow room for base64 and JSON in `REMOTE_MAX_FRAME_BYTES`. */
export const WORKSPACE_IMAGE_BYTES = 2 * 1024 * 1024;

type RasterMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export function workspaceImageMime(path: string): RasterMime | undefined {
  if (/\.png$/iu.test(path)) {
    return "image/png";
  }
  if (/\.jpe?g$/iu.test(path)) {
    return "image/jpeg";
  }
  if (/\.webp$/iu.test(path)) {
    return "image/webp";
  }
  if (/\.gif$/iu.test(path)) {
    return "image/gif";
  }
  return undefined;
}

export interface WorkspaceImage {
  mime: RasterMime;
  width: number;
  height: number;
  /** Complete file bytes in base64, never a path or URL. */
  data: string;
}

export function fitsWorkspaceImage(width: number, height: number): boolean {
  return (
    Number.isInteger(width) &&
    width > 0 &&
    width <= 8192 &&
    Number.isInteger(height) &&
    height > 0 &&
    height <= 8192 &&
    width * height <= 16 * 1024 * 1024
  );
}

/** Only construct data URLs for bounded raster replies matching the requested file. */
export function workspaceImageSource(
  path: string,
  image: WorkspaceImage,
): string | undefined {
  const { mime, data, width, height } = image;
  if (
    !mime ||
    mime !== workspaceImageMime(path) ||
    !fitsWorkspaceImage(width, height) ||
    typeof data !== "string" ||
    !data.length ||
    data.length % 4 !== 0 ||
    data.length > base64EncodedLength(WORKSPACE_IMAGE_BYTES) ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)
  ) {
    return;
  }
  const signatures = {
    "image/png": "iVBORw0KGgo",
    "image/jpeg": "/9j/",
    "image/gif": "R0lGOD",
    "image/webp": "UklGR",
  };
  if (
    !data.startsWith(signatures[mime]) ||
    (data.length / 4) * 3 -
      (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0) >
      WORKSPACE_IMAGE_BYTES
  ) {
    return;
  }
  return `data:${mime};base64,${data}`;
}

/** One file of a workspace, read to be read. */
export interface WorkspaceFileView {
  path: string;
  /** `text` is lines to read, `binary` a file of bytes, `missing` none at the path. */
  kind: "text" | "binary" | "missing";
  lines: string[];
  /** Optional read-only preview on binary replies. Older hosts omit it. */
  image?: WorkspaceImage;
  /** Present only for a complete, writable, round-trippable UTF-8 file.
   * Join lines with LF and append one LF iff finalNewline. Disk format stays on the machine. */
  edit?: { version: string; finalNewline: boolean };
  /** The file is longer than the limit; there is more than is shown. */
  truncated: boolean;
}

/** Lifecycle state of a pull/merge request associated with a workspace branch. */
export type WorkspacePullRequestState = "open" | "draft" | "merged" | "closed";

/** Lightweight pull/merge request metadata shown beside a workspace branch. */
export interface WorkspacePullRequestView {
  /** PR/MR number (e.g. 2591). */
  number: number;
  /** Validated http(s) URL to open externally. */
  url: string;
  /** Current state: open/draft (unmerged), merged, or closed. */
  state: WorkspacePullRequestState;
  /** Optional short title for tooltips and accessibility labels. */
  title?: string;
}

/** `taskWorkspace.pullRequest`: status for a branch or saved link (null when none/unavailable). */
export interface TaskWorkspacePullRequestResult {
  pullRequest: WorkspacePullRequestView | null;
}

export interface WorkspacePullRequestCheck {
  name: string;
  state: "passed" | "failed" | "pending" | "skipped";
  url?: string;
  startedAt?: string;
  completedAt?: string;
}

export interface WorkspacePullRequestComment {
  author: string;
  body: string;
  createdAt?: string;
  url?: string;
}

/** Fetched only for the checks tab. Missing fields mean the provider could not supply them. */
export interface WorkspacePullRequestDetails extends WorkspacePullRequestView {
  updatedAt?: string;
  baseBranch?: string;
  baseSha?: string;
  headSha?: string;
  behind?: number;
  mergeState: "mergeable" | "conflicting" | "blocked" | "unknown";
  conflictFiles?: string[];
  conflictFilesTruncated?: boolean;
  checks?: WorkspacePullRequestCheck[];
  comments?: WorkspacePullRequestComment[];
  checksTruncated?: boolean;
  commentsTruncated?: boolean;
}

/** Only supplied by the execution machine after checking the GitHub push target. */
export interface WorkspaceDeliveryEvidence {
  /** "clean" or a digest of the staged and unstaged contents, never file data. */
  worktree: string;
  repo: string;
  remoteName: string;
  headSha: string;
  remoteSha: string | null;
  defaultBranch: string;
  mergeReady: boolean;
  ciFailed: boolean;
  /** Complete, explicitly successful checks, independent of review approval. */
  ciPassed?: boolean;
}

/** A branch switch invalidates the snapshot, a transient failure can keep it. */
export type TaskWorkspacePullRequestDetailsResult =
  | {
      details: WorkspacePullRequestDetails | null;
      error?: never;
      delivery?: WorkspaceDeliveryEvidence;
    }
  | { details: null; error: "unavailable" | "branch_changed" };

export const deliveryCommands = [
  "create",
  "draft",
  "push",
  "fix",
  "resolve",
] as const;
/** Each queued step has one request in the execution conversation. */
export const deliverySteps = [...deliveryCommands, "merge", "notify"] as const;
export type WorkspaceDeliveryStep = (typeof deliverySteps)[number];
export const deliveryActions = [...deliveryCommands, "start", "pause"] as const;
export type WorkspaceDeliveryAction = (typeof deliveryActions)[number];
export const deliveryMergeMethods = ["squash", "merge", "rebase"] as const;

export const deliveryReasons = [
  "changed",
  "failed",
  "limit",
  "approval",
  "noProgress",
  "dirty",
  "unavailable",
  "conflict",
  "ci",
  "draft",
] as const;

export interface WorkspaceDeliveryView {
  repo?: string;
  dirty?: boolean;
  pr?: WorkspacePullRequestView;
  /** Identifies the observed scope. Rechecked before accepting an action. */
  token?: string;
  base?: string;
  actions: WorkspaceDeliveryAction[];
  phase?:
    | "checking"
    | "creating"
    | "pushing"
    | "fixing"
    | "resolving"
    | "notifying"
    | "merging"
    | "ready"
    | "paused"
    | "merged"
    | "closed";
  reason?: (typeof deliveryReasons)[number];
  attempt?: number;
}

export interface WorkspaceDeliveryTarget {
  taskId: string;
  directoryId?: string;
  branch: string;
}
export interface WorkspaceDeliveryRequest extends WorkspaceDeliveryTarget {
  action: WorkspaceDeliveryAction;
  token: string;
  fixCi?: boolean;
  resolveConflicts?: boolean;
  merge?: boolean;
  mergeMethod?: (typeof deliveryMergeMethods)[number];
}

/** `taskWorkspace.tree`: the workspace's files, relative to it, as its machine walked them. */
export type TaskWorkspaceTreeResult = {
  files: string[];
  truncated: boolean;
};

/** One interactive terminal of a workspace, as a list says it. */
export interface WorkspaceTerminalInfo {
  terminalId: string;
  /** False once the program has exited. */
  open: boolean;
  /** The exit status once it has exited; null while it runs or when there is none. */
  code: number | null;
  startedAt: number;
  /** A login shell on this computer, or an interactive `ssh` to the workspace's machine. */
  kind: "local" | "ssh";
  /** The machine the program runs on, as the machines list names it. */
  machineId: string;
}

/** One temporary session opened in a task's real working directory. */
export interface WorkspaceSessionInfo {
  /** Unsaved until conversations.send accepts a message. Older hosts save immediately. */
  draft?: true;
  nameSource?: ChatNameSource;
  conversationId: string;
  taskId: string;
  directoryId: string;
  machineId: string;
  agentId: string | null;
  name: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * What attaching gives: the output the terminal kept, and where it ends (`end`, characters
 * since the program started). Output after that comes as `data` events with their own `end`, so
 * whoever joins the two drops what it already has.
 */
export interface WorkspaceTerminalReplay {
  text: string;
  end: number;
  open: boolean;
  code: number | null;
}

/** A `data` event of `taskWorkspace.terminals.<terminalId>`. */
export interface WorkspaceTerminalData {
  text: string;
  end: number;
}

/** `taskWorkspace.commit`: the commit that was made, named by its short hash. */
export type TaskWorkspaceCommitResult = { commit: string };

/**
 * Each request names one task or conversation, and one of the directories it works in: the first
 * one is the default. The host resolves its machine and directory. A task whose runs have not made
 * a workspace yet is refused (`no_workspace`), as is a workspace that has been taken away.
 *
 * `directoryId` selects the checkout. A legacy client sending the owner's `projectId`
 * opens the first saved directory, even when the project's primary has changed.
 */
export type WorkspaceTarget = (
  | { taskId: string; conversationId?: never }
  | { conversationId: string; taskId?: never }
) & { directoryId?: string; projectId?: string };

export interface TaskWorkspaceDiffBatchItem {
  path: string;
  from?: string;
}

export type TaskWorkspaceDiffBatchEntry =
  | { ok: true; diff: WorkspaceDiffView }
  | { ok: false; code: string; message: string };

export interface TaskWorkspaceDiffBatchResult {
  results: Record<string, TaskWorkspaceDiffBatchEntry>;
  truncated?: boolean;
}

export interface TaskWorkspaceArgs {
  delivery: WorkspaceDeliveryTarget;
  requestDelivery: WorkspaceDeliveryRequest;
  status: WorkspaceTarget & { refreshRemote?: boolean };
  /** Non-blocking lookup of the PR/MR associated with the current branch (cached, degrades silently). */
  pullRequest: WorkspaceTarget & {
    branch?: string;
    /** A saved task link, mutually exclusive with branch discovery. */
    linkedUrl?: string;
    refresh?: boolean;
  };
  pullRequestDetails: WorkspaceTarget & { branch: string };
  /** Omit branch to reset to the automatic baseline. */
  setComparison: WorkspaceTarget & { branch?: string };
  diff: WorkspaceTarget & { path: string; from?: string; committed?: string };
  diffBatch: WorkspaceTarget & {
    items: TaskWorkspaceDiffBatchItem[];
    committed?: string;
  };
  file: WorkspaceTarget & { path: string; image?: boolean };
  tree: WorkspaceTarget;
  search: WorkspaceTarget & WorkspaceSearch;
  save: WorkspaceTarget & { path: string; version: string; text: string };
  commit: {
    taskId: string;
    message: string;
    directoryId?: string;
    projectId?: string;
  };
  /**
   * The terminal ops name the workspace like every other op: the host resolves the machine and
   * the directory, and a terminal belongs to that binding alone. `terminalOpen` starts a login
   * shell in the directory (this computer) or an interactive `ssh -tt` into it (an SSH
   * machine); the wire never carries a path. The output and the exit are events of
   * `taskWorkspace.terminals.<terminalId>`: `data` is `WorkspaceTerminalData`, `exit` is
   * `{ code: number | null }`.
   */
  terminalOpen: WorkspaceTarget & { cols?: number; rows?: number };
  terminalList: WorkspaceTarget;
  terminalAttach: WorkspaceTarget & { terminalId: string };
  terminalInput: WorkspaceTarget & { terminalId: string; data: string };
  terminalResize: WorkspaceTarget & {
    terminalId: string;
    cols: number;
    rows: number;
  };
  terminalClose: WorkspaceTarget & { terminalId: string };
  /**
   * Embedded browser ops follow the same workspace-binding invariant as terminals: every call
   * carries a `WorkspaceTarget` and the host resolves its machine and scope without trusting
   * client paths or cross-workspace ids. Tab stream events are published on
   * `taskWorkspace.browsers.<browserId>` (`WorkspaceBrowserEvent`).
   */
  browserNodes: WorkspaceTarget & { refresh?: boolean };
  browserList: WorkspaceTarget;
  browserOpen: WorkspaceTarget & {
    /** Initial URL (`http://`, `https://`, or `about:blank`); omitted opens `about:blank`. */
    url?: string;
    /** Target node selector: `"workspace"` (default), `"client"`, or a concrete `nodeId`. */
    node?: string;
    /** Backend mode (`"managed"` or `"attach"`); omitted uses the selected node's default. */
    mode?: BrowserBackendMode;
    /** Optional loopback (`127.0.0.1`) port when `mode === "attach"` (`isValidLoopbackPort`). */
    attachPort?: number;
    /** Profile selection; omitted uses the global named profile `"default"`. */
    profile?: BrowserProfileSpec;
    /** Initial viewport geometry; omitted uses `BROWSER_DEFAULT_VIEWPORT`. */
    viewport?: BrowserViewport;
  };
  browserClose: WorkspaceTarget & { browserId: string };
  browserAttach: WorkspaceTarget & {
    browserId: string;
    viewerId: string;
    viewport: BrowserViewport;
    /** Optional initial JPEG quality hint (1-100); server clamps and adjusts dynamically. */
    quality?: number;
  };
  browserDetach: WorkspaceTarget & { browserId: string; viewerId: string };
  browserFrameAck: WorkspaceTarget & {
    browserId: string;
    viewerId: string;
    seq: number;
  };
  browserNavigate: WorkspaceTarget & {
    browserId: string;
    action: BrowserNavigateAction;
  };
  browserInput: WorkspaceTarget & {
    browserId: string;
    event: BrowserInputEvent;
  };
  browserConsole: WorkspaceTarget & { browserId: string };
  browserControl: WorkspaceTarget & {
    browserId: string;
    action: BrowserControlAction;
  };
  /**
   * Independent multi-turn temporary sessions running in a task's validated working directory.
   * The host resolves the machine and path from the task binding and never accepts a client path.
   */
  sessionCreate: {
    taskId: string;
    directoryId?: string;
    projectId?: string;
    agentId?: string;
    name?: string;
    /** Reestablish a lost draft after a host restart, under its original host-issued UUID. */
    resumeId?: string;
  };
  /** Release only an in-memory draft. A saved conversation is never removed. */
  sessionDiscard: { taskId: string; conversationId: string };
  /** Saved task sessions across the board, including archived tasks. */
  sessionHistory: Record<string, never>;
  sessionList: {
    taskId: string;
    directoryId?: string;
    projectId?: string;
  };
}

/** What the `taskWorkspace` calls answer. */
export interface TaskWorkspaceResults {
  delivery: WorkspaceDeliveryView;
  requestDelivery: WorkspaceDeliveryView;
  status: WorkspaceStatusView;
  pullRequest: TaskWorkspacePullRequestResult;
  pullRequestDetails: TaskWorkspacePullRequestDetailsResult;
  setComparison: WorkspaceStatusView;
  diff: WorkspaceDiffView;
  diffBatch: TaskWorkspaceDiffBatchResult;
  file: WorkspaceFileView;
  save: WorkspaceFileView;
  tree: TaskWorkspaceTreeResult;
  search: WorkspaceSearchResult;
  commit: TaskWorkspaceCommitResult;
  terminalOpen: { terminalId: string };
  terminalList: { terminals: WorkspaceTerminalInfo[] };
  terminalAttach: WorkspaceTerminalReplay;
  terminalInput: { ok: boolean };
  terminalResize: { ok: boolean };
  terminalClose: { closed: boolean };
  browserNodes: TaskWorkspaceBrowserNodesResult;
  browserList: TaskWorkspaceBrowserListResult;
  browserOpen: TaskWorkspaceBrowserOpenResult;
  browserClose: { closed: boolean };
  browserAttach: TaskWorkspaceBrowserAttachResult;
  browserDetach: { detached: boolean };
  browserFrameAck: { ok: boolean };
  browserNavigate: { state: BrowserTabState };
  browserInput: TaskWorkspaceBrowserInputResult;
  browserConsole: { entries: readonly BrowserConsoleEntry[] };
  browserControl: { state: BrowserTabState };
  sessionCreate: { session: WorkspaceSessionInfo };
  sessionDiscard: { discarded: boolean };
  sessionHistory: { sessions: WorkspaceSessionInfo[] };
  sessionList: { sessions: WorkspaceSessionInfo[] };
}
