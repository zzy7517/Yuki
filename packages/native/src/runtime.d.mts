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

export type McpFrameMode = "idle" | "line" | "header" | "body";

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

export function mcpFrameMode(stateU32: Uint32Array): McpFrameMode;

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
export function addUsage(
  totals: Float64Array,
  row: Counts & {
    readonly reasoning: number | null;
    readonly total: number;
    readonly source: string;
    readonly parent: string | null;
    readonly status: string;
    readonly cacheReported: boolean;
  },
  priced: Priced & { readonly providerCost: number },
): void;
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
