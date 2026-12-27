/*
 * Shared private-directory and atomic JSON helpers for isolated account profiles.
 * Kept separate from `agent-profiles.ts` and `agent-profile-shared-assets.ts`
 * so the two modules have no circular dependency.
 */
import { randomUUID } from "node:crypto";
import { chmod, lstat, rename, rm, writeFile } from "node:fs/promises";

export function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : undefined
    : undefined;
}

/**
 * Enforce `0o700` permissions on a private profile directory on POSIX platforms
 * and verify the resulting mode bits so a group/world-accessible directory is
 * never silently accepted.
 */
export async function enforcePrivateDirMode(
  dirPath: string,
  onFailure: (message: string) => Error,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform === "win32") {
    return;
  }
  try {
    await chmod(dirPath, 0o700);
  } catch (error) {
    throw onFailure(
      `Could not restrict directory permissions to 0700 (${errnoCode(error) ?? "chmod_failed"})`,
    );
  }
  const info = await lstat(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw onFailure("Private directory cannot be a symbolic link");
  }
  if ((info.mode & 0o077) !== 0) {
    throw onFailure(
      `Private directory permissions remain too open (0${(info.mode & 0o777).toString(8)})`,
    );
  }
}

export async function writeJsonAtomic(
  filePath: string,
  payload: unknown,
): Promise<void> {
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(payload), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}
