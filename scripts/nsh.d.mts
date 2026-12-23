export const VERSION: string;

export interface NshRelease {
  readonly archive: string;
  readonly sha256: string;
}

export const RELEASES: Record<string, NshRelease>;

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

export function nshArgsFor(
  argv: readonly string[],
  platform?: NodeJS.Platform,
): string[];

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
