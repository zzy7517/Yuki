/*
 * The files of a project's directory, shallow ones first: one walk for both ends. The host walks
 * its own projects with it (`apps/host/src/projects.ts`), and the remote program walks a machine's
 * for the host (`daemon/services.ts`, the `files` op of `places.serve`), so that a project's files
 * read the same wherever the project is.
 *
 * A walk of the directory, not of what git tracks, so it is the same for a project that keeps no
 * repository; the directories a project holds without being it are left out (`SKIPPED_PROJECT_DIRS`,
 * unified with `scan.ts`). Both listings and searches skip entries they cannot read.
 */
import { nativeScan } from "./native-scan";
import { lstat, readdir, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { SKIPPED_PROJECT_DIRS } from "./scan";

/** The most files a walk lists, whatever was asked for. */
export const MAX_FILES = 5000;

/** A walk stops here, in entries looked at, so a huge tree cannot hold it. */
export const MAX_LOOKED = 40_000;

export { SKIPPED_PROJECT_DIRS };

/**
 * The op of `places.serve` that is the host's own and not `@yuki/places`'s: a project's files,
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

/** One directory entry reported by `readdirEntries`, avoiding extra `lstat`/`stat` syscalls. */
export interface ProjectFileEntry {
  readonly name: string;
  readonly kind: "file" | "directory" | "unknown" | "skip";
}

/** What a walk needs of a filesystem; what cannot be read is skipped. */
export interface ProjectFilesFs {
  /** The names in a directory. */
  readdir(path: string): Promise<string[]>;
  /** Optional typed directory read (`withFileTypes: true`) to avoid per-entry stat calls. */
  readdirEntries?(path: string): Promise<readonly ProjectFileEntry[]>;
  /** Whether a path is a directory (the caller decides how links are treated). */
  isDirectory(path: string): Promise<boolean>;
}

/** Max directories read concurrently within one BFS level. */
const LEVEL_CONCURRENCY = 16;

/** The filesystem of the process, as a walk reads it. */
export const nodeProjectFilesFs: ProjectFilesFs = {
  readdir: (path) => readdir(path),
  readdirEntries: async (path) => {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.map((entry) => ({
      name: entry.name,
      kind: entry.isSymbolicLink()
        ? "unknown"
        : entry.isDirectory()
          ? "directory"
          : entry.isFile()
            ? "file"
            : "unknown",
    }));
  },
  isDirectory: async (path) => (await stat(path)).isDirectory(),
};

/** The workspace can open and save files, so its walk must stay under the bound directory. */
export const workspaceFilesFs: ProjectFilesFs = {
  readdir: nodeProjectFilesFs.readdir,
  readdirEntries: async (path) => {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.map((entry) => ({
      name: entry.name,
      kind: entry.isSymbolicLink()
        ? "skip"
        : entry.isDirectory()
          ? "directory"
          : entry.isFile()
            ? "file"
            : "unknown",
    }));
  },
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
 * walking the rest (`truncated`), and so does a tree past `MAX_LOOKED` entries. Only searches
 * count unreadable entries as incomplete, so a single match cannot imply a unique definition.
 */
export async function walkProjectFiles(
  fs: ProjectFilesFs,
  root: string,
  limit?: number,
  purpose: "list" | "search" = "list",
): Promise<{ files: string[]; truncated: boolean }> {
  const max = Math.min(Math.max(limit ?? 2000, 1), MAX_FILES);
  if (fs === workspaceFilesFs || fs === nodeProjectFilesFs) {
    const result = await nativeScan({
      root,
      skip: [...SKIPPED_PROJECT_DIRS],
      limit: max,
      depth: 0,
      budget: MAX_LOOKED,
      discover: false,
      confined: fs === workspaceFilesFs,
      search: purpose === "search",
    });
    if (result) {
      return { files: result.paths, truncated: result.truncated };
    }
  }
  const files: string[] = [];
  const separator = fs === workspaceFilesFs ? "/" : sep;
  let level: string[] = [""];
  let looked = 0;
  let truncated = false;
  let unreadable = false;
  while (level.length > 0 && !truncated) {
    const found: { path: string; kind: ProjectFileEntry["kind"] }[] = [];
    for (let at = 0; at < level.length; at += LEVEL_CONCURRENCY) {
      const batch = level.slice(at, at + LEVEL_CONCURRENCY);
      const lists = await Promise.all(
        batch.map(async (directory) => {
          const full = join(root, directory);
          try {
            if (fs.readdirEntries) {
              const entries = await fs.readdirEntries(full);
              return { directory, entries };
            }
            const names = await fs.readdir(full);
            return {
              directory,
              entries: names.map(
                (name): ProjectFileEntry => ({ name, kind: "unknown" }),
              ),
            };
          } catch {
            return undefined;
          }
        }),
      );
      for (const item of lists) {
        if (item === undefined) {
          unreadable = true;
          continue;
        }
        const included = item.entries.filter(
          (entry) => !SKIPPED_PROJECT_DIRS.has(entry.name),
        );
        for (const entry of included) {
          found.push({
            path:
              item.directory === ""
                ? entry.name
                : item.directory + separator + entry.name,
            kind: entry.kind,
          });
        }
      }
    }
    found.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const deeper: string[] = [];
    for (const entry of found) {
      if (++looked > MAX_LOOKED) {
        truncated = true;
        break;
      }
      if (entry.kind === "skip") {
        continue;
      }
      let directory: boolean;
      if (entry.kind === "directory") {
        directory = true;
      } else if (entry.kind === "file") {
        directory = false;
      } else {
        try {
          directory = await fs.isDirectory(join(root, entry.path));
        } catch {
          unreadable = true;
          continue;
        }
      }
      if (directory) {
        deeper.push(entry.path);
      } else {
        files.push(entry.path);
      }
      // One past the cap says there is more without walking the rest.
      if (files.length > max) {
        truncated = true;
        break;
      }
    }
    level = deeper;
  }
  return {
    files: files.slice(0, max),
    truncated: truncated || (purpose === "search" && unreadable),
  };
}
