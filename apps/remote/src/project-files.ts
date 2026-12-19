/*
 * The files of a project's directory, shallow ones first: one walk for both ends. The host walks
 * its own projects with it (`apps/host/src/projects.ts`), and the remote program walks a machine's
 * for the host (`daemon/services.ts`, the `files` op of `places.serve`), so that a project's files
 * read the same wherever the project is.
 *
 * A walk of the directory, not of what git tracks, so it is the same for a project that keeps no
 * repository; the directories a project holds without being it are left out (`SKIPPED`). What
 * cannot be read is skipped, as a walk of this machine's always skipped it.
 */
import { readdir, lstat, stat } from "node:fs/promises";
import { join, sep } from "node:path";

/** The most files a walk lists, whatever was asked for. */
export const MAX_FILES = 5000;

/** A walk stops here, in entries looked at, so a huge tree cannot hold it. */
export const MAX_LOOKED = 40_000;

/** Never walked into for a file list: what a project holds without being it. */
const SKIPPED: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".cache",
  ".next",
  ".nuxt",
  ".turbo",
  ".nsh",
  ".eta",
  ".yuki",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
]);

/**
 * The op of `places.serve` that is the host's own and not `@eta/places`'s: a project's files,
 * walked on the machine as the host walks its own. Not a `MachinePlaceOp` of the contracts: the
 * wire between the host and the program is the host's to extend.
 */
export interface ProjectFilesOp {
  op: "files";
  /** The directory, absolute. */
  path: string;
  limit?: number;
  confined?: boolean;
}

/** What a walk needs of a filesystem; what cannot be read is skipped. */
interface ProjectFilesFs {
  /** The names in a directory. */
  readdir(path: string): Promise<string[]>;
  /** Whether a path is a directory (the caller decides how links are treated). */
  isDirectory(path: string): Promise<boolean>;
}

/** The filesystem of the process, as a walk reads it. */
export const nodeProjectFilesFs: ProjectFilesFs = {
  readdir: (path) => readdir(path),
  isDirectory: async (path) => (await stat(path)).isDirectory(),
};

/** The workspace can open and save files, so its walk must stay under the bound directory. */
export const workspaceFilesFs: ProjectFilesFs = {
  readdir: nodeProjectFilesFs.readdir,
  isDirectory: async (path) => {
    const entry = await lstat(path);
    if (!entry.isFile() && !entry.isDirectory()) {
      throw new Error("not a regular file");
    }
    return entry.isDirectory();
  },
};

/**
 * The files under `root`, relative to it: shallow ones first, each level in the order a person
 * reads. One file past `limit` (2000 unless asked, 5000 at most) says there is more without
 * walking the rest (`truncated`), and so does a tree past `MAX_LOOKED` entries.
 */
export async function walkProjectFiles(
  fs: ProjectFilesFs,
  root: string,
  limit?: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const max = Math.min(Math.max(limit ?? 2000, 1), MAX_FILES);
  const files: string[] = [];
  const separator = fs === workspaceFilesFs ? "/" : sep;
  let level: string[] = [""];
  let looked = 0;
  let truncated = false;
  while (level.length > 0 && !truncated) {
    const found: string[] = [];
    for (const directory of level) {
      let names: string[];
      try {
        names = await fs.readdir(join(root, directory));
      } catch {
        continue;
      }
      for (const name of names) {
        if (SKIPPED.has(name)) {
          continue;
        }
        found.push(directory === "" ? name : directory + separator + name);
      }
    }
    found.sort();
    const deeper: string[] = [];
    for (const path of found) {
      if (++looked > MAX_LOOKED) {
        truncated = true;
        break;
      }
      let directory: boolean;
      try {
        directory = await fs.isDirectory(join(root, path));
      } catch {
        continue;
      }
      if (directory) {
        deeper.push(path);
      } else {
        files.push(path);
      }
      // One past the cap says there is more without walking the rest.
      if (files.length > max) {
        truncated = true;
        break;
      }
    }
    level = deeper;
  }
  return { files: files.slice(0, max), truncated };
}
