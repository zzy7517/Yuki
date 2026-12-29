import type { Buffer } from "node:buffer";

export function searchLines(
  lines: readonly string[],
  query: string,
  symbols: boolean,
  visit: (row: number, column: number) => "accept" | "skip" | "stop",
): void;
export function readLines(
  chunk: Buffer,
  state: Uint32Array,
  limit: number,
  consume: (bytes: Buffer, status: number, payload: number) => void,
): void;

export type McpFrameEvent =
  | {
      readonly kind: "payload-slice";
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: "frame-complete";
      readonly byteLength: number;
    }
  | {
      readonly kind: "malformed-header";
    };

export function scanMcpFrame(
  chunk: Uint8Array,
  stateU32: Uint32Array,
  stateF64: Float64Array,
  onEvent: (event: McpFrameEvent) => void,
): void;

export function diffLineIds(
  prevIds: Uint32Array,
  currIds: Uint32Array,
  outOps: Uint32Array,
  cellLimit?: number,
): number;
interface Counts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite1h?: number | null | undefined;
}
interface Priced {
  readonly cost: number;
  readonly cacheSavings: number;
  readonly priceKnown: boolean;
}
export function usageTier(
  tiers: readonly { readonly above: number }[] | undefined,
  input: number,
  read: number,
  write: number,
): number;
export function quoteUsage(
  tokens: Counts,
  rates: Counts | undefined,
  reported?: number,
): Priced;
interface CounterSnapshot {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number | undefined;
  readonly cacheWrite?: number | undefined;
  readonly reasoning?: number | undefined;
}
interface UsageDeltaValue {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}
export type CounterDiffResult =
  | {
      readonly status: "unreported";
      readonly reset: false;
      readonly aligned: false;
      readonly usage: undefined;
    }
  | {
      readonly status: "delta";
      readonly reset: false;
      readonly aligned: false;
      readonly usage: UsageDeltaValue;
    }
  | {
      readonly status: "reset";
      readonly reset: true;
      readonly aligned: false;
      readonly usage: UsageDeltaValue;
    }
  | {
      readonly status: "aligned";
      readonly reset: false;
      readonly aligned: true;
      readonly usage: UsageDeltaValue;
    };
export function counterReset(
  before: CounterSnapshot | undefined,
  after: CounterSnapshot | undefined,
): boolean;
export function counterDiff(
  before: CounterSnapshot | undefined,
  after: CounterSnapshot,
  unknownBefore?: boolean,
): Exclude<CounterDiffResult, { readonly status: "unreported" }>;
export function counterDiff(
  before: CounterSnapshot | undefined,
  after: CounterSnapshot | undefined,
  unknownBefore?: boolean,
): CounterDiffResult;
export function aggregateUsageBatch(
  totals: Float64Array,
  rows: readonly (Counts & {
    readonly reasoning: number | null;
    readonly total: number;
    readonly source: string;
    readonly parent: string | null;
    readonly status: string;
    readonly cacheReported: boolean;
  })[],
  evaluated: readonly (Priced & { readonly providerCost: number })[],
  targets?: readonly number[],
): void;
export function sessionCounters(
  data: BigUint64Array,
  daemon: number,
  count: number,
): BigUint64Array;
export function cpuCores(
  busy: number,
  total: number,
  logical: number,
): number | null;
export function walkStep(
  state: Uint32Array,
  kind: number,
  depth: number,
): number;
export function ptyStep(
  state: Uint32Array,
  event: number,
  a?: number,
  b?: number,
): number;
export function cell(value: number, low: number, high: number): number;
export function pathOrder(
  names: readonly string[],
  fold?: boolean,
): Uint32Array;
export function pressure(used: number, psi: number): 0 | 1 | 2;
export function eventPayloads(raw: string): string[];

interface GitEntry {
  path: string;
  from: string | null;
  change:
    | "modified"
    | "added"
    | "deleted"
    | "renamed"
    | "untracked"
    | "conflicted";
  staged: boolean;
  unstaged?: boolean;
}
interface GitCounts {
  plus: number;
  minus: number;
}
export function gitStatus(text: string): {
  branch: string | null;
  entries: GitEntry[];
};
export function gitNumstat(text: string): Map<string, GitCounts>;
export function gitRaw(text: string, stats: true): (GitEntry & GitCounts)[];
export function gitRaw(
  text: string,
  stats: false,
): Map<string, Pick<GitEntry, "change" | "from">>;
export function gitTotals(changes: readonly GitCounts[]): GitCounts;
export function gitFileLines(
  chunk: Buffer,
  state: Uint32Array,
  size: number,
  cap: number,
  limit: number,
): (GitCounts & { truncated?: true }) | undefined;
export function gitWorking(
  entries: readonly GitEntry[],
  tracked: ReadonlyMap<string, GitCounts>,
  probes: number,
  limit: number,
): string[];
export function gitWorking(
  entries: readonly GitEntry[],
  tracked: ReadonlyMap<string, GitCounts>,
  probes: number,
  limit: number,
  measured: ReadonlyMap<string, GitCounts & { truncated?: true }>,
): { changes: (GitEntry & GitCounts)[]; complete: boolean; truncated: boolean };

interface GitDiff
  extends GitCounts,
    Pick<GitEntry, "path" | "from" | "change"> {
  binary: boolean;
  truncated: boolean;
  hunks: {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    heading: string;
    lines: { kind: "context" | "add" | "del"; text: string }[];
  }[];
}
export function unifiedDiff(
  path: string,
  text: string,
  patch: boolean,
  chars: number,
  lines: number,
): GitDiff | undefined;
export function diffSections(text: string): Map<string, string>;
export function diffRemaining(
  left: number,
  item: unknown,
  key?: string,
): number;
export function limitDiff(diff: GitDiff): GitDiff;

export function validMediaHeader(bytes: Buffer, contentType: string): boolean;
export function splitSshArguments(
  input: string,
  mode: "open-ssh" | "quoted-include",
): string[];
export function parseSshConfigDirective(
  line: string,
): { key: string; rawValue: string } | null;
export function parseSshIncludeDirective(line: string): string[] | null;
export interface NativeSshConfigBlock {
  aliases: string[];
  hostname?: string;
  port?: number;
  user?: string;
  identityFile?: string;
  proxyCommand?: string;
  proxyJump?: string;
}
export function parseSshConfigBlocks(content: string): NativeSshConfigBlock[];
export interface NativeSshGRaw {
  host: string | undefined;
  hostname: string | undefined;
  user: string | undefined;
  rawPort: string | undefined;
  port: number;
  proxyCommand: string;
  proxyJump: string;
  rawIdentityFiles: string[];
  knownHostsFiles: string[] | null;
  strictHostKeyChecking: "ask" | "accept-new" | "yes" | "no";
}
export function parseSshGOutputRaw(stdout: string): NativeSshGRaw;

type NativeSshFailureKind =
  | "host-key"
  | "auth"
  | "refused"
  | "host-name"
  | "unreachable"
  | "timeout"
  | "other";
type NativeSshConnectionStatus =
  | "disconnected"
  | "connecting"
  | "deploying"
  | "connected"
  | "reconnecting"
  | "reconnection-failed"
  | "auth-failed"
  | "error";

export function sshIsRetryableFailureKind(kind: NativeSshFailureKind): boolean;
export function sshNextLadderDelayMs(
  delayIndex: number,
  ladder: readonly number[],
): number;
export type NativeSshAttemptFailureDecision =
  | {
      readonly action: "stop";
      readonly nextStatus: "auth-failed" | "error";
      readonly attempts: number;
    }
  | {
      readonly action: "exhausted";
      readonly nextStatus: "reconnection-failed";
      readonly attempts: number;
    }
  | {
      readonly action: "retry";
      readonly nextStatus: "reconnecting";
      readonly attempts: number;
      readonly nextDelayIndex: number;
      readonly waitMs: number;
    };
export function sshAttemptFailure(input: {
  readonly attempts: number;
  readonly delayIndex: number;
  readonly retryable: boolean;
  readonly kind: NativeSshFailureKind;
  readonly ladder: readonly number[];
}): NativeSshAttemptFailureDecision;

export type NativeSshConnectionDropDecision =
  | { readonly action: "ignore" }
  | { readonly action: "torn-down"; readonly nextGeneration: number }
  | {
      readonly action: "retry";
      readonly nextGeneration: number;
      readonly nextDelayIndex: number;
      readonly waitMs: number;
    };
export function sshConnectionDrop(input: {
  readonly eventGeneration: number;
  readonly currentGeneration: number;
  readonly want: boolean;
  readonly delayIndex: number;
  readonly ladder: readonly number[];
}): NativeSshConnectionDropDecision;

export function sshClockRemainingMs(
  leftMs: number,
  sinceMs: number,
  running: boolean,
  nowMs: number,
): number;

export type NativeSshReadyPollDecision =
  | { readonly action: "stale" }
  | { readonly action: "ready" }
  | { readonly action: "declined" }
  | { readonly action: "master-ended" }
  | { readonly action: "timeout" }
  | { readonly action: "sleep"; readonly sleepMs: number };
export function sshReadyPoll(input: {
  readonly eventGeneration: number;
  readonly currentGeneration: number;
  readonly checkOk: boolean;
  readonly declined: boolean;
  readonly masterEnded: boolean;
  readonly clockLeftMs: number;
  readonly clockSinceMs: number;
  readonly clockRunning: boolean;
  readonly nowMs: number;
  readonly pollMs: number;
}): NativeSshReadyPollDecision;

export function sshStatusFlags(status: NativeSshConnectionStatus): {
  readonly kept: boolean;
  readonly beingMade: boolean;
  readonly promotesToDeploying: boolean;
};
export function rasterFrame(
  bytes: Buffer,
  mime: string,
  crc32: (data: Buffer) => number,
):
  | {
      width: number;
      height: number;
      scanlines?: { data: Buffer; min: number; max: number } | undefined;
    }
  | undefined;

export interface NativeRemoteCandidate {
  readonly remote: string;
  readonly remoteBranch: string;
  readonly trackingRef: string;
  readonly shortName: string;
}

export function parseRemoteRefs(text: string): {
  refs: Map<string, string>;
  defaults: Map<string, string>;
};

export function selectAutomaticComparisonTarget(
  available: {
    readonly refs: ReadonlyMap<string, string>;
    readonly defaults: ReadonlyMap<string, string>;
  },
  options?: {
    readonly remoteName?: string | undefined;
    readonly defaultBranch?: string | null | undefined;
    readonly base?: string | null | undefined;
    readonly explicitBase?: boolean | undefined;
    readonly taskBranchPrefix?: string | undefined;
  },
): string | null;

export function splitRemoteShortName(
  remotes: readonly string[],
  shortName: string,
): NativeRemoteCandidate | undefined;

export function resolveDefaultRemoteCandidate(
  remotes: readonly string[],
  refs: ReadonlyMap<string, string>,
  defaults: ReadonlyMap<string, string>,
  configuredDefaultBranch?: string | null,
  taskBranchPrefix?: string,
): NativeRemoteCandidate | undefined;

export function selectFallbackNonTaskRemote(
  remotes: readonly string[],
  refs: ReadonlyMap<string, string>,
  taskBranchPrefix?: string,
): NativeRemoteCandidate | undefined;

export type NativeComparisonFreshness = "cached" | "fetched" | "failed";
export type NativeComparisonState =
  | "error"
  | "detached"
  | "same"
  | "merged"
  | "ahead"
  | "equivalent"
  | "diverged";

export function classifyComparisonDecision(input: {
  readonly freshness: NativeComparisonFreshness;
  readonly branch: string | null;
  readonly target: string;
  readonly base: string;
  readonly head: string;
  readonly oid: string;
  readonly hasCommittedChanges?: boolean | undefined;
  readonly treesEqual?: boolean | undefined;
}): { readonly state: NativeComparisonState; readonly needsTree: boolean };

export function classifyComparisonHead(reply: {
  readonly ok: boolean;
  readonly stdout: string;
  readonly said: string;
}):
  | { readonly ok: true; readonly head: string }
  | { readonly ok: false; readonly state: "unborn" | "error" };

export function classifyMergeBaseOutput(reply: {
  readonly ok: boolean;
  readonly stdout: string;
  readonly said: string;
}):
  | { readonly ok: true; readonly base: string }
  | {
      readonly ok: false;
      readonly state: "unrelated" | "error";
      readonly cause?: "crossed";
    };

export function selectFetchRemote(
  remotesStdout: string,
  target: string | null,
  remoteName?: string,
): { readonly remote: string; readonly safeBranch: string | null } | undefined;

export function isValidBranchRef(branch: string): boolean;

export function isValidRemoteFetchTarget(target: {
  readonly remote: string;
  readonly remoteBranch: string;
  readonly trackingRef: string;
}): boolean;

export function isTaskBranchName(name: string, prefix?: string): boolean;

export type NativeBaseSyncKind =
  | "default"
  | "task_branch"
  | "tag_ref"
  | "local_ref"
  | "remote_ref"
  | "unqualified";

export function classifyBaseSyncKind(
  from: string | undefined,
  baseTaskNumber?: number,
): NativeBaseSyncKind;

export function parseUpstreamTrackingRef(
  stdout: string,
  localBranch: string,
  remote: string,
  remoteBranch: string,
): string;

export type NativeLocalBranchAncestry =
  | "up_to_date"
  | "fast_forwarded"
  | "local_ahead"
  | "diverged";

export function classifyLocalBranchAncestry(input: {
  readonly localOid: string;
  readonly remoteOid: string;
  readonly localIsAncestorOfRemote: boolean;
  readonly remoteIsAncestorOfLocal: boolean;
}): NativeLocalBranchAncestry;

export function filterIgnoredFiles(
  stdout: string,
  maxRows: number,
): { readonly rows: string[]; readonly truncated: boolean };

export function isRegenerableIgnoredEntry(
  name: string,
  parent: string | undefined,
  isDirectory: boolean,
): boolean;

export function rankAtRiskPaths(
  paths: readonly string[],
  sampleLimit: number,
): string[];

export function gitCleanupCounts(status: string): {
  staged: number;
  unstaged: number;
  untracked: number;
};

export type ArtifactLayoutError =
  | "too_many_companions"
  | "invalid_part_path"
  | "conflicting_paths"
  | "file_as_folder";
export function trimIncompleteUtf8Length(bytes: Uint8Array): number;
export function artifactPartPath(path: unknown): boolean;
export function artifactLayout(
  entry: string,
  paths: readonly string[],
): ArtifactLayoutError | null;

export interface MemoryExtractedTerm {
  readonly term: string;
  readonly normalized: string;
  readonly start: number;
  readonly end: number;
  readonly isEntity: boolean;
  readonly mode: "u61" | "tri" | "like";
  readonly subTerms?: readonly MemoryExtractedTerm[];
}
export interface MemoryFormatClueInput {
  readonly prefix: string;
  readonly tail: string;
  readonly snippet: string;
  readonly truncated: boolean;
  readonly focus?: string;
  readonly matchedTerms: readonly string[];
}
export type MemoryFormatClueDecision =
  | { readonly changed: false }
  | { readonly changed: true; readonly snippet: string };
export interface MemoryRankTermInput {
  readonly normId: number;
  readonly start: number;
  readonly end: number;
  readonly isEntity: boolean;
}
export interface MemoryRankHitInput {
  readonly termId: number;
  readonly df: number;
}
export interface MemoryRankCandidateInput {
  readonly hitOffset: number;
  readonly hitCount: number;
  readonly kindTag: 0 | 1 | 2;
  readonly ts: number;
  readonly id: number;
}
export interface MemoryRankedWinner {
  readonly index: number;
  readonly score: number;
  readonly independentCount: number;
}
export function memoryEstimateTokens(text: string): number;
export function memoryHasRecallCue(text: string): boolean;
export function memoryFilterMandatoryIdentifiers(
  lowerTerms: readonly string[],
): number[];
export function memoryFindIdentifier(
  content: string,
  lowerTerms: readonly string[],
  caseInsensitive?: boolean,
): { readonly index: number; readonly pos: number } | null;
export function memoryExtractTerms(
  text: string,
  globalLeader?: boolean,
): MemoryExtractedTerm[];
export function memoryBuildSnippet(input: {
  readonly content: string;
  readonly originalLength: number;
  readonly hasFullText: boolean;
  readonly matchedTerms: readonly string[];
  readonly maxChars: number;
  readonly focus?: string;
}): { readonly snippet: string; readonly truncated: boolean };
export function memoryFormatClues(input: {
  readonly header: string;
  readonly clues: readonly MemoryFormatClueInput[];
  readonly maxTokens: number;
}): {
  readonly entries: readonly MemoryFormatClueDecision[];
  readonly estimatedTokens: number;
};
export function memoryCountIndependentHits(
  hits: readonly {
    readonly normId: number;
    readonly start: number;
    readonly end: number;
    readonly df: number;
  }[],
): number;
export function memoryRankCandidates(input: {
  readonly terms: readonly MemoryRankTermInput[];
  readonly hits: readonly MemoryRankHitInput[];
  readonly candidates: readonly MemoryRankCandidateInput[];
  readonly recallCue: boolean;
  readonly maxDf: number;
  readonly ultraDf: number;
  readonly maxClues: number;
}): MemoryRankedWinner[];

type NativeTaskStatus =
  | "backlog"
  | "todo"
  | "in_progress"
  | "in_review"
  | "later"
  | "done"
  | "blocked"
  | "cancelled";
type NativeRunStatus =
  | "queued"
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "interrupted";
type NativeRunRole = "executor" | "reviewer" | "bug_review";
type NativeDepGate = "resolved" | "waiting" | "broken";
type NativeStanding = "online" | "trying" | "down";

export interface TaskQueuedInput {
  readonly isExecutorLane: boolean;
  readonly derivesStatus: boolean;
  readonly waitsForDeps: boolean;
  readonly depGate: NativeDepGate;
  readonly laneBusy: boolean;
  readonly reviewGuarded: boolean;
  readonly cleanupTaking: boolean;
  readonly machineKnown: boolean;
  readonly isRemoteMachine: boolean;
  readonly machineStanding: NativeStanding;
}

export type TaskQueuedDecision =
  | { readonly kind: "withdraw_plan" }
  | { readonly kind: "block_cancelled_dep" }
  | {
      readonly kind: "wait";
      readonly reason: "task_busy" | "waiting_deps" | "machine_offline";
    }
  | { readonly kind: "start" };

export interface TaskPendingInput {
  readonly hasOpenRunInLane: boolean;
  readonly taskExists: boolean;
  readonly taskArchived: boolean;
  readonly isReviewerLane: boolean;
  readonly derivesStatus: boolean;
  readonly taskStatus: NativeTaskStatus;
  readonly waitingForQuestion: boolean;
  readonly blockedByDependency: boolean;
  readonly depGate: NativeDepGate;
  readonly hasContinuationSession: boolean;
}

export type TaskPendingDecision =
  | {
      readonly action: "hold";
      readonly reason:
        | "lane_open"
        | "task_later"
        | "waiting_question"
        | "blocked_by_dep"
        | "broken_dep_without_session";
    }
  | {
      readonly action: "discard";
      readonly reason:
        | "task_missing"
        | "task_archived"
        | "task_is_plan"
        | "task_not_workable";
    }
  | { readonly action: "start"; readonly waitsForDeps: boolean };

export interface TaskRecoveryInput {
  readonly runStatus: NativeRunStatus;
  readonly role: NativeRunRole;
  readonly isExecutorLane: boolean;
  readonly survivesRestart: boolean;
  readonly isRemoteMachine: boolean;
  readonly localDaemonOnline: boolean;
  readonly localDaemonStanding: NativeStanding;
  readonly hasSessionId: boolean;
  readonly hasNativeSession: boolean;
  readonly reported: boolean;
  readonly asked: boolean;
}

export type TaskRecoveryDecision =
  | { readonly action: "ignore" }
  | { readonly action: "track_away" }
  | { readonly action: "fail_restart"; readonly checkContinuation: boolean };

export interface TaskAwayInput {
  readonly runStatus: NativeRunStatus;
  readonly survivesRestart: boolean;
  readonly isRemoteMachine: boolean;
  readonly standing: NativeStanding;
  readonly role: NativeRunRole;
  readonly isExecutorLane: boolean;
  readonly hasSessionId: boolean;
  readonly reported: boolean;
  readonly asked: boolean;
}

export type TaskAwayDecision =
  | { readonly action: "drop" }
  | { readonly action: "wait" }
  | { readonly action: "interrupt_away"; readonly checkContinuation: boolean }
  | { readonly action: "resume" };

export interface WorkspaceVerdictRawInput {
  readonly isLeftover: boolean;
  readonly machineOnline: boolean;
  readonly factsState: "present" | "missing" | "unreadable" | null;
  readonly hasTask: boolean;
  readonly taskStatus: NativeTaskStatus | null;
  readonly archived: boolean;
  readonly hasChildren: boolean;
  readonly running: boolean;
  readonly finishedOn: boolean;
  readonly mergedDays: number | null;
  readonly idleDays: number | null;
  readonly keepIgnoredFiles: boolean;
  readonly aheadZero: boolean;
  readonly clean: boolean;
  readonly ignoredAtRisk: boolean;
  readonly quietDays: number;
}

export type WorkspaceVerdictRaw =
  | { readonly action: "remove"; readonly rule: "finished" | "merged" | "idle" }
  | {
      readonly action: "keep";
      readonly cause:
        | "machine-offline"
        | "missing"
        | "run-going"
        | "unreadable"
        | "rules-off"
        | "waiting"
        | "no-rule-matched"
        | "uncommitted"
        | "ignored-files"
        | "leftover";
      readonly rule?: "finished" | "merged" | "idle" | undefined;
      readonly waiting?:
        | { readonly elapsedDays: number; readonly afterDays: number }
        | undefined;
    };

export function taskQueuedDecision(input: TaskQueuedInput): TaskQueuedDecision;
export function taskPendingDecision(
  input: TaskPendingInput,
): TaskPendingDecision;
export function taskRecoveryDecision(
  input: TaskRecoveryInput,
): TaskRecoveryDecision;
export function taskAwayDecision(input: TaskAwayInput): TaskAwayDecision;

export interface TaskSettlementInput {
  readonly remote: boolean;
  readonly opened: boolean;
  readonly closing: boolean;
  readonly stopped: "closing" | "failed" | "interrupt" | undefined;
  readonly endedStatus: "completed" | "failed" | "interrupted";
  readonly hasEndedError: boolean;
  readonly hasReviewVerifyError: boolean;
  readonly reported: boolean;
  readonly asked: boolean;
  readonly inputStarted: boolean;
  readonly resumedGone: boolean;
  readonly role: NativeRunRole;
  readonly isExecutorLane: boolean;
  readonly runStatus: NativeRunStatus;
}

export type TaskSettlementErrorSource =
  | "review_verify"
  | "host_restart"
  | "stop_failed"
  | "stop_interrupt"
  | "stopped_outside"
  | "ended"
  | "none";

export type TaskSettlementDecision =
  | { readonly action: "detach_leave_running" }
  | {
      readonly action: "finish";
      readonly status: "completed" | "failed" | "interrupted";
      readonly errorSource: TaskSettlementErrorSource;
      readonly warnStoppedOutside: boolean;
      readonly clearInputs: boolean;
      readonly clearInputsAsInterrupt: boolean;
      readonly checkResumedContinuation: boolean;
    };

export function taskSettlementDecision(
  input: TaskSettlementInput,
): TaskSettlementDecision;

export function workspaceCleanupVerdict(
  input: WorkspaceVerdictRawInput,
): WorkspaceVerdictRaw;

export interface WorkspaceManualVerdictInput {
  readonly isLeftover: boolean;
  readonly claimedNow: boolean;
  readonly machineOnline: boolean;
  readonly identityKnown: boolean;
  readonly running: boolean;
  readonly factsState: "present" | "missing" | "unreadable" | null;
  readonly clean: boolean;
  readonly keepIgnoredFiles: boolean;
  readonly ignoredAtRisk: boolean;
  readonly discardChanges: boolean;
  readonly discardIgnoredFiles: boolean;
}

export type WorkspaceManualVerdict =
  | { readonly action: "remove" }
  | { readonly action: "remove_dead" }
  | { readonly action: "forget_and_remove" }
  | { readonly action: "forget_reclaimed" }
  | {
      readonly action: "keep";
      readonly cause:
        | "machine-offline"
        | "run-going"
        | "missing"
        | "unreadable"
        | "uncommitted"
        | "ignored-files";
    };

export function workspaceManualVerdict(
  input: WorkspaceManualVerdictInput,
): WorkspaceManualVerdict;

export type NativeEdgeState = "resolved" | "waiting" | "cancelled";

export function taskGraphEdgeState(
  targetStatus: NativeTaskStatus,
  requireDone: boolean,
): NativeEdgeState;

export interface TaskGraphDerived {
  readonly status: NativeTaskStatus;
  readonly reason: "subtasks" | "all_cancelled";
}

export function taskGraphDerive(
  childStatuses: readonly NativeTaskStatus[],
): TaskGraphDerived | undefined;

export interface TaskGraphGateEdgeInput {
  readonly targetIndex: number;
  readonly targetStatus: NativeTaskStatus;
  readonly requireDone: boolean;
  readonly inherited: boolean;
}

export interface TaskGraphGateEdgeResult {
  readonly index: number;
  readonly requireDone: boolean;
  readonly state: NativeEdgeState;
}

export interface TaskGraphGateResult {
  readonly state: NativeDepGate;
  readonly edges: TaskGraphGateEdgeResult[];
}

export function taskGraphGate(
  edges: readonly TaskGraphGateEdgeInput[],
): TaskGraphGateResult;

export interface TaskGraphGatePackedResult {
  readonly state: NativeDepGate;
  readonly count: number;
  readonly out: Uint32Array | null;
}

export function taskGraphGatePacked(
  edges: Uint32Array,
  count: number,
  needEdges?: boolean,
): TaskGraphGatePackedResult;

export interface TaskGraphPropagateNodeInput {
  readonly parentIndex: number | null;
  readonly status: NativeTaskStatus;
  readonly runsWithChildren: boolean;
}

export interface TaskGraphPropagateMove {
  readonly index: number;
  readonly status: NativeTaskStatus;
  readonly reason: "subtasks" | "all_cancelled";
}

export function taskGraphPropagate(
  nodes: readonly TaskGraphPropagateNodeInput[],
): TaskGraphPropagateMove[];

export interface TaskGraphMutationNodeInput {
  readonly parentIndex: number | null;
  readonly runsWithChildren: boolean;
}

export interface TaskGraphMutationEdgeInput {
  readonly fromIndex: number;
  readonly toIndex: number;
}

export type TaskGraphMutationCheck =
  | { readonly kind: "ok" }
  | { readonly kind: "self" }
  | { readonly kind: "already_present" }
  | { readonly kind: "ancestor" }
  | { readonly kind: "descendant" }
  | { readonly kind: "cycle"; readonly cycle: number[] };

export function taskGraphCheckMutation(input: {
  readonly nodes: readonly TaskGraphMutationNodeInput[];
  readonly edges: readonly TaskGraphMutationEdgeInput[];
  readonly mode: "edge" | "parent";
  readonly subjectIndex: number;
  readonly targetIndex: number;
}): TaskGraphMutationCheck;
