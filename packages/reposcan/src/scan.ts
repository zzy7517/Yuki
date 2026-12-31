/*
 * The git repositories inside a directory, for adding several projects at once
 * (`projects.scanNested`, the third phase's). The directory asked of is read by its markers and
 * not by what is a project already: what comes back is where the repositories are, and the
 * caller makes projects of them.
 *
 * The rules are orca's (stablyai/orca, MIT, at the commit in `scripts/vendor/ORCA_COMMIT`; its
 * notice is kept whole in `scripts/vendor/orca-LICENSE`), its scan of a folder before it is
 * imported as a group (`src/main/project-groups/nested-repo-discovery.ts` and
 * `nested-repo-scan-rules.ts`):
 *
 * - breadth-first, so the bounded walk is spent on near siblings before a deep branch;
 * - a link is not followed: a linked directory is neither a repository nor looked into, however
 *   it points (as `readdir` tells it, with no `stat` of each child);
 * - a repository, once found, is not looked into: what it holds (`vendor/`, a submodule, a
 *   worktree of it) is its own to manage, and is nobody's project by way of this scan;
 * - the folders that are never a project's own are not looked into (`node_modules`, `dist`, ...)
 *   nor a version control system's own (`.git`, `.svn`, ...), and a hidden directory is looked
 *   into only directly under the one asked of: `.dotfiles` is a project, `~/.config/x` is not
 *   somebody's repository to add;
 * - the walk is bounded: it reads the directory asked of and those up to `MAX_DEPTH` below it,
 *   and stops at `MAX_REPOSITORIES`.
 *
 * Changed: git is not asked at all, here or of the directory asked of. Whether a directory is a
 * repository is read of the markers (`markers.ts` in this package, `markedRepository`: a `.git` that is a
 * repository's, or a bare repository), which is what orca reads below the chosen folder, as "a
 * git process for each would be the whole cost"; the directory asked of is in a repository by
 * `markerRoot`, which walks up as git would. No `.gitignore` is read: orca skips what one in a
 * folder it opened names, and a rule (`build`, `*`) would hide repositories nobody meant to
 * hide. The macOS `Library` is passed over, as the search passes over it (`@yuki/places`); orca's
 * scan does not. And the walk says so when its depth stopped it (`truncated`: a directory was
 * left unopened), which orca's says only of its count; the count is orca's rule, that it stopped
 * with something left unopened. The order within a folder is this host's (`byName`: whatever the
 * case, the raw name settling a tie), not `localeCompare`'s, which is the machine's.
 *
 * A package of its own (`packages/reposcan`) because two programs scan by these rules: the host
 * on its own machine (`projects.scanNested`), and the remote program on a machine reached over
 * ssh (`yuki-server remote-daemon`, `repos.scan`).
 */
import type { NestedRepository, NestedScan } from "@yuki/client-contracts";
import { readdir } from "node:fs/promises";
import { pathOrder } from "@yuki/native";
import { Walk } from "./walk";
import { join } from "node:path";
import { markerRoot, markedRepository } from "./markers";

/**
 * How far down the walk reads: the directories up to this many below the one asked of. A
 * repository is found at one below that too, as it lies directly in the deepest one read (orca's
 * `DEFAULT_MAX_DEPTH`).
 */
export const MAX_DEPTH = 3;
/** The most repositories a scan names (orca's `DEFAULT_MAX_REPOS`). */
export const MAX_REPOSITORIES = 100;

/** Never looked into: build output, caches, IDE/tool state, and vendored/package stores that hold no projects. */
export const SKIPPED_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "out",
  "target",
  "venv",
  ".venv",
  "coverage",
  ".cache",
  "vendor",
  "__pycache__",
  ".turbo",
  ".parcel-cache",
  ".nsh",
  ".eta",
  ".yuki",
  ".idea",
]);

/** A version control system's own directory: its parent is the repository (orca's `VCS_METADATA_DIRS`). */
export const VCS_METADATA_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".svn",
  ".hg",
  ".jj",
  ".sl",
  ".repo",
  "CVS",
]);

/** Single shared ignore table across repository scanning, dependency discovery, and project file walks. */
export const SKIPPED_PROJECT_DIRS: ReadonlySet<string> = new Set([
  ...SKIPPED_DIRS,
  ...VCS_METADATA_DIRS,
]);

/**
 * Whether a directory is passed over without being opened, by its name, how far below the one
 * asked of it is (`depth`: its parent's), and the machine's system.
 */
const passedOver = (name: string, depth: number, os: string): boolean =>
  SKIPPED_PROJECT_DIRS.has(name) ||
  // The macOS `Library` is millions of entries of nobody's code, as the search knows it too.
  (name === "Library" && os === "darwin") ||
  (depth > 0 && name.startsWith("."));

/**
 * The repositories inside `path`, an absolute path on this machine as its rules wrote it. `os`
 * is the machine's system (`process.platform`), which a test says for it.
 *
 * The directory asked of is in a repository (its own, or one above it): `itself` is true, it is
 * the project (`projects.add` makes the root of it one), and nothing below is looked at. Else
 * the walk is as the header says. `truncated` is true when the walk stopped at its depth (a
 * directory was left unopened) or at its count (with something left unopened), so the list may
 * not be everything; a directory that could not be read is passed over as orca's is, and says
 * nothing.
 */
export async function scanNested(
  path: string,
  os = process.platform,
): Promise<NestedScan> {
  if ((await markerRoot(path)) !== null) {
    return { itself: true, repositories: [], truncated: false };
  }
  const walk = new Walk("discover", MAX_REPOSITORIES, 0, MAX_DEPTH);
  const repositories: NestedRepository[] = [];
  const queue = [{ path, depth: 0 }];
  for (const folder of queue) {
    if (walk.next("directoryRead") === "stop") {
      break;
    }
    const entries = await readdir(folder.path, { withFileTypes: true }).catch(
      () => [],
    );
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.isSymbolicLink())
      .map((e) => e.name);
    for (const index of pathOrder(dirs, true)) {
      const name = dirs[index];
      if (name === undefined) {
        throw new Error("Missing directory");
      }
      const kind = passedOver(name, folder.depth, os) ? "ignored" : "unknown";
      const action = walk.next(kind, folder.depth);
      if (action === "stop") {
        return { itself: false, repositories, truncated: walk.truncated };
      }
      if (action !== "probe") {
        continue;
      }
      const child = join(folder.path, name);
      const result = walk.next(
        (await markedRepository(child)) ? "probedFile" : "probedDirectory",
        folder.depth,
      );
      if (result === "emit") {
        repositories.push({ path: child, name });
      }
      if (result === "descend") {
        queue.push({ path: child, depth: folder.depth + 1 });
      }
    }
  }
  return { itself: false, repositories, truncated: walk.truncated };
}

/** Whatever the case, the order a person reads; the raw name settles a tie (as `@yuki/places`). */
export function byName(left: string, right: string): number {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a !== b) {
    return a < b ? -1 : 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}
