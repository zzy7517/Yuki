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

export function runClientShard(
  spec: ShardSpec,
  repoRoot: string,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
