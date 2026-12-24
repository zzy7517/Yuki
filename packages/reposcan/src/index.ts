/*
 * The git repositories of a machine as its filesystem shows them — where a directory's repository
 * is by its markers (`markers.ts`), and the repositories inside a folder (`scan.ts`) — and the
 * git a task's worktree is made with: the branch it is made on, how it is made (`branches.ts`,
 * `worktree.ts`), what it holds and how it is taken away (`cleanup.ts`), in an environment that
 * names no other repository (`git.ts`). Read here by the host on its own machine, and by the
 * remote program on a machine reached over ssh: one set of rules for both. How a git process is
 * started stays with each program, and is handed to `worktree.ts` and `cleanup.ts` as its runner.
 */
export {
  compareKey,
  isWorktreeCheckout,
  markerRoot,
  markedRepository,
  realPath,
} from "./markers";
export {
  branchNames,
  branchOf,
  parseLegacyWorktreeDir,
  parseWorktreeDir,
  projectMark,
  taskNumberFromBranch,
  taskNumberIn,
  worktreeDirName,
} from "./branches";
export { gitEnv, NON_INTERACTIVE_GIT_ENV } from "./git";
export {
  classifyRemoteGitFailure,
  classifyRemoteGitOutput,
  isValidBranchRef,
  NON_INTERACTIVE_REMOTE_GIT_ARGS,
  NON_INTERACTIVE_SSH_COMMAND,
  nonInteractiveRemoteGitArgs,
  nonInteractiveSshCommandArgs,
  type RemoteGitFailureKind,
  sanitizeGitErrorDetail,
} from "./remote-git";
export {
  type DepsInput,
  type DepsOutcome,
  DEPS_CACHE_VERSION,
  DEPS_INSTALL_TIMEOUT_MS,
  DepsTidy,
  depsRoot,
  evictStale,
  findInstallPoints,
  insideWorktree,
  type InstallPoint,
  lockfileKey,
  MAX_KEPT_PER_DIRECTORY,
  prepareDeps,
} from "./deps";
export {
  byName,
  MAX_DEPTH,
  MAX_REPOSITORIES,
  scanNested,
  SKIPPED_DIRS,
  SKIPPED_PROJECT_DIRS,
  VCS_METADATA_DIRS,
} from "./scan";
export {
  type Build,
  type GitReply,
  type GitRunner,
  listWorktrees,
  prepareWorktree,
  type Worktree,
  type WorktreeBaseSync,
  type WorktreeBaseSyncStatus,
  type WorktreeInput,
  WorktreeFailure,
} from "./worktree";
export {
  type AtRiskFiles,
  AT_RISK_SAMPLE,
  countChanges,
  inspectWorktree,
  type InspectInput,
  keptForIgnoredFiles,
  type Leftover,
  leftoverWorktrees,
  worktreeInventory,
  type WorktreeInventory,
  removeDeadWorktree,
  removeWorktree,
  takeAwayWorktree,
  type TakingInput,
  type WorktreeFacts,
  type WorktreeRemoval,
  type WorktreeTaking,
} from "./cleanup";
export {
  prepareProjectWorkspace,
  type ProjectWorkspace,
} from "./project-workspace";
export { workspaceImage } from "./workspace-image";
export {
  validWorkspacePath,
  workspaceFile,
  type WorkspaceOp,
  type WorkspaceReply,
} from "./workspace-file";
export {
  MAX_FILES,
  MAX_LOOKED,
  nodeProjectFilesFs,
  type ProjectFileEntry,
  type ProjectFilesFs,
  type ProjectFilesOp,
  walkProjectFiles,
  workspaceFilesFs,
} from "./project-files";
export {
  automaticTarget,
  CHANGES_MAX,
  COUNT_LINES_MAX,
  countFileLinesLocal,
  DIFF_LINES_MAX,
  diffBatchKey,
  LINE_CHARS_MAX,
  detectPullRequestProvider,
  parseGhPullRequests,
  parseGlabMergeRequests,
  parseNumstat,
  parseRawAndNumstat,
  parseRawEntries,
  parseRemoteRefs,
  readDiffOutput,
  readStatusOutput,
  rowsOf,
  splitMultiDiff,
  type StatusEntry,
  UNCOUNTED_MAX,
  workspaceDiff,
  workspaceDiffBatch,
  type WorkspaceDiffBatchEntry,
  type WorkspaceDiffBatchItem,
  type WorkspaceDiffBatchReply,
  type WorkspaceDiffBatchRequest,
  type WorkspaceDiffReply,
  type WorkspaceDiffRequest,
  type WorkspaceExecResult,
  type WorkspaceGitResult,
  type WorkspaceOpError,
  type WorkspaceOpsDeps,
  workspacePullRequest,
  type WorkspacePullRequestReply,
  type WorkspacePullRequestRequest,
  workspaceStatus,
  type WorkspaceStatusReply,
  type WorkspaceStatusRequest,
} from "./workspace-ops";
export {
  checkpointWorkspace,
  createLayerGuard,
  GIT_BLOB_TIMEOUT_MS,
  LAYERFS_VERSION,
  layerfsSessionEnv,
  layerGuide,
  layerPackageDir,
  layerPackages,
  linuxBundleArch,
  manageLayer,
  manageLayerDetailed,
  managedLayerBin,
  managedLayerBuildDir,
  managedLayerDir,
  parseLayerPackages,
  pruneLayerProjects,
  type LayerGuard,
  type LayerManageResult,
  type LayerPackages,
  type PruneLayerOptions,
} from "./layerfs";
export {
  captureSnapshot,
  verifyAndRestoreIfMutated,
  isWorkspaceSnapshot,
  type WorkspaceSnapshot,
} from "./workspace-guard";
