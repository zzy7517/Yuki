export const VERSION: string;

export interface NshRelease {
  readonly archive: string;
  readonly sha256: string;
}

export const RELEASES: Record<string, NshRelease>;

export const HEAVY_COMMANDS: ReadonlySet<string>;

export function resolveToolsDir(options: {
  root: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}): string;

export function pinnedBinaryPath(
  toolsDir: string,
  version?: string,
  platform?: NodeJS.Platform,
): string;

export function isPinnedArchive(archive: string, release: NshRelease): boolean;

export function installArchiveToCache(options: {
  toolsDir: string;
  archivePath: string;
  release: NshRelease;
  version?: string;
  platform?: NodeJS.Platform;
  removeArchive?: boolean;
}): string;

export interface DefaultTestJobsOptions {
  readonly totalMemBytes?: number;
  readonly cpuCount?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export function defaultTestJobs(options?: DefaultTestJobsOptions): number;

export interface NshArgsOptions extends DefaultTestJobsOptions {
  readonly platform?: NodeJS.Platform;
}

export function nshArgsFor(
  argv: readonly string[],
  options?: NodeJS.Platform | NshArgsOptions,
): string[];

export function nshLockPath(toolsDir: string): string;

export function needsNshLock(
  argv: readonly string[],
  env?: NodeJS.ProcessEnv,
): boolean;

export interface NshLockHandle {
  readonly lockPath: string;
  readonly backend: "flock" | "lockfile";
  readonly waited: boolean;
  release(): void;
}

export interface AcquireNshLockOptions {
  readonly toolsDir: string;
  readonly command?: string;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly backend?: "auto" | "flock" | "lockfile";
  readonly flockBin?: string;
  readonly pollIntervalMs?: number;
  readonly corruptGraceMs?: number;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
}

export function acquireNshLock(
  options: AcquireNshLockOptions,
): Promise<NshLockHandle>;

export function dockerArgsFor(options: {
  repoRoot: string;
  appDir: string;
  toolsDir: string;
  homeDir: string;
  pinnedPath: string;
  argv: readonly string[];
  image?: string;
  uid?: number;
  gid?: number;
}): string[];

export function findUserOnlyFuseMount(
  mountinfo: string,
  targetPath: string,
): { readonly mountPoint: string; readonly fsType: string } | undefined;
