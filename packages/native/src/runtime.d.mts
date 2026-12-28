export function readLines(
  chunk: Buffer,
  state: Uint32Array,
  limit: number,
  consume: (bytes: Buffer, status: number, payload: number) => void,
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
