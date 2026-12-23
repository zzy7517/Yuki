export interface ShardSpec {
  readonly index: number;
  readonly total: number;
}

export interface WeightedTestFile {
  readonly file: string;
  readonly weight: number;
}

export function parseShardSpec(raw: string): ShardSpec;

export function partitionShards(
  entries: readonly WeightedTestFile[],
  totalShards: number,
): string[][];

export function discoverClientTestFiles(testDir: string): string[];

export function weightClientTestFile(absPath: string): number;

export function weightHostTestFile(absPath: string): number;

export function withExcludedFilesParked<T>(
  options: {
    readonly baseDir: string;
    readonly excludedFiles: readonly string[];
    readonly parkParentDir: string;
  },
  fn: () => Promise<T> | T,
): Promise<T>;
