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
import { pathOrder } from "@yuki/native";
import { Walk } from "./walk";
import { lstat, readdir, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { SKIPPED_PROJECT_DIRS } from "./scan";

/** The most files a walk lists, whatever was asked for. */
export const MAX_FILES = 5000;

/** A walk stops here, in entries looked at, so a huge tree cannot hold it. */
export const MAX_LOOKED = 40_000;

export { SKIPPED_PROJECT_DIRS } from "./scan";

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

function entriesOf(link: "skip" | "unknown") {
  return async (path: string): Promise<ProjectFileEntry[]> => {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.map((entry): ProjectFileEntry => {
      const { name } = entry;
      if (entry.isSymbolicLink()) {
        return { name, kind: link };
      }
      if (entry.isDirectory()) {
        return { name, kind: "directory" };
      }
      return { name, kind: entry.isFile() ? "file" : "unknown" };
    });
  };
}

export const nodeProjectFilesFs: ProjectFilesFs = {
  readdir: (path) => readdir(path),
  readdirEntries: entriesOf("unknown"),
  isDirectory: async (path) => {
    const entry = await stat(path);
    return entry.isDirectory();
  },
};

/** Never follow links in an editable workspace. */
export const workspaceFilesFs: ProjectFilesFs = {
  readdir: nodeProjectFilesFs.readdir,
  readdirEntries: entriesOf("skip"),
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
  const walk = new Walk(purpose, max, MAX_LOOKED);
  const files: string[] = [];
  const separator = fs === workspaceFilesFs ? "/" : sep;
  let level: string[] = [""];
  while (level.length > 0) {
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
          walk.next("unreadable");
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
    const deeper: string[] = [];
    for (const index of pathOrder(found.map((entry) => entry.path))) {
      const entry = found[index];
      if (entry === undefined) {
        throw new Error("Missing project file");
      }
      let action = walk.next(entry.kind);
      if (action === "probe") {
        try {
          action = walk.next(
            (await fs.isDirectory(join(root, entry.path)))
              ? "probedDirectory"
              : "probedFile",
          );
        } catch {
          walk.next("unreadable");
          continue;
        }
      }
      if (action === "stop") {
        return { files, truncated: walk.truncated };
      }
      if (action === "descend") {
        deeper.push(entry.path);
      }
      if (action === "emit") {
        files.push(entry.path);
      }
    }
    level = deeper;
  }
  return { files, truncated: walk.truncated };
}
