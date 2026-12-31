/*
 * What the filesystem says of a git repository, without git being asked: a key to compare paths
 * by, where the repository of a directory is by its markers, and whether a directory is one.
 *
 * The rules are orca's (stablyai/orca, MIT, at the commit in `scripts/vendor/ORCA_COMMIT`; its
 * notice is kept whole in `scripts/vendor/orca-LICENSE`): the reading of the markers is a port
 * of its `repo-git-marker-scan.ts` (in `src/main/project-groups/`), function for function:
 * `markerRoot` of `scanGitMarkerSync`, `markerAbove` of `scanGitMarkerAncestorsSync`,
 * `insideDotGit` of `isInsideDotGitMarker`, `sameEntry` of `pathsReferToSameEntry`,
 * `worktreeMarker` of `scanWorktreeMarkerSync`, `gitDirectoryNamed` of `parseGitdirFile` (with
 * the payload and path helpers it calls, from orca's `shared/git/metadata`, written in),
 * `isGitDirectory` of `hasValidGitDirectorySync`, `isCommonGitDirectory` of
 * `hasValidCommonGitDirectorySync`, `isBareRepository` of `hasValidBareRepoMarkerSync`,
 * `configValue` of `normalizeGitConfigValue`; and `compareKey` is its
 * `normalizeRuntimePathForComparison`. Async where it is sync; the WSL paths its path helpers
 * translate are left out.
 *
 * A package of its own, with the scan of a folder (`scan.ts`), because two programs read the
 * same markers by the same rules: the host on its own machine (`apps/host/src/git.ts`), and the
 * remote daemon on a machine reached over ssh (`yuki-server remote-daemon`).
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/** A Windows drive or UNC root: the paths whose case folds. */
const windowsLike = (value: string): boolean =>
  /^[A-Za-z]:[\\/]/u.test(value) ||
  value.startsWith(String.raw`\\`) ||
  value.startsWith("//");

const collapse = (value: string): string =>
  value.includes("//") ? value.replaceAll(/\/+/gu, "/") : value;

/** One kind of separator, a UNC root kept (`\\server\share`, `//server/share`). */
const separators = (value: string): string => {
  const normalized = collapse(
    value.includes("\\") ? value.replaceAll("\\", "/") : value,
  );
  return value.startsWith(String.raw`\\`) || value.startsWith("//")
    ? `//${normalized.replace(/^\/+/u, "")}`
    : normalized;
};

/** Without a trailing slash; a root's own is kept (`/`, `C:\`). */
const noTrailing = (value: string): string =>
  !value.endsWith("/") || value === "/" || /^[A-Za-z]:\/$/u.test(value)
    ? value
    : value.replace(/\/+$/u, "");

/**
 * A key to compare paths by: orca's `normalizeRuntimePathForComparison` without its WSL aliases.
 * Comparison keys only, never real paths.
 */
export function compareKey(raw: string): string {
  const value = raw.normalize("NFC");
  const windows = windowsLike(value);
  const normalized = noTrailing(windows ? separators(value) : collapse(value));
  return windows ? normalized.toLowerCase() : normalized;
}
/** The path with its links followed; null when there is nothing there to follow. */
export const realPath = async (path: string): Promise<string | null> => {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
};
/**
 * Two paths are one entry (a link and what it points at), by what the filesystem says of them:
 * orca's `pathsReferToSameEntry`.
 */
function sameEntry(left: string, right: string): boolean {
  try {
    const a = statSync(left);
    const b = statSync(right);
    if (a.ino !== 0 && a.dev === b.dev && a.ino === b.ino) {
      return true;
    }
    return (
      compareKey(realpathSync.native(left)) ===
      compareKey(realpathSync.native(right))
    );
  } catch {
    return false;
  }
}
type Marker = "absent" | "invalid" | { valid: string };

/**
 * Where the repository is by the filesystem's own account, for when git cannot say: the nearest
 * directory from `path` up that holds one (orca's `scanGitMarkerSync`). A path that is a link is
 * read both ways, as it is spelled and as it points; the spelling typed is kept when the two
 * agree, and the link's target decides when they do not.
 */
export async function markerRoot(path: string): Promise<string | null> {
  const target = await realPath(path);
  if (target === null || target === path) {
    return found(await markerAbove(path));
  }
  const typed = await markerAbove(path);
  const real = await markerAbove(target);
  return typeof typed === "object" &&
    typeof real === "object" &&
    sameEntry(typed.valid, real.valid)
    ? typed.valid
    : found(real);
}

const found = (marker: Marker): string | null =>
  typeof marker === "object" ? marker.valid : null;

/** From `path` up: a `.git` that is a repository's, or a directory that itself is one (bare). */
async function markerAbove(path: string): Promise<Marker> {
  for (const candidate of ancestors(path)) {
    // A `.git` that is above `path` only because `path` is inside it is not `path`'s repository.
    if (!insideDotGit(candidate, path)) {
      const worktree = await worktreeMarker(candidate);
      if (worktree !== "absent") {
        return worktree;
      }
    }
    if (isBareRepository(candidate)) {
      return { valid: candidate };
    }
  }
  return "absent";
}

function* ancestors(path: string): Generator<string> {
  let current = path;
  for (;;) {
    yield current;
    const up = dirname(current);
    if (up === current) {
      return;
    }
    current = up;
  }
}

/** Whether `path` is inside the `.git` of `root`. */
function insideDotGit(root: string, path: string): boolean {
  const rest = relative(root, path);
  if (rest === "" || rest.startsWith("..") || isAbsolute(rest)) {
    return false;
  }
  const first = rest.split(/[\\/]+/u)[0];
  if (first === ".git") {
    return true;
  }
  if (first?.toLowerCase() !== ".git") {
    return false;
  }
  // A case-insensitive filesystem's `.GIT` is the same entry.
  return sameEntry(join(root, first), join(root, ".git"));
}

/** The `.git` of a work tree: a repository's directory, or a file naming one elsewhere. */
function worktreeMarker(worktree: string): Marker {
  const dotGit = join(worktree, ".git");
  let marker: ReturnType<typeof statSync>;
  try {
    marker = statSync(dotGit);
  } catch {
    return "absent";
  }
  if (marker.isDirectory()) {
    return isGitDirectory(dotGit) ? { valid: worktree } : "invalid";
  }
  if (!marker.isFile()) {
    return "invalid";
  }
  let named: string | null;
  try {
    named = gitDirectoryNamed(worktree, readFileSync(dotGit, "utf8"));
  } catch {
    return "invalid";
  }
  return named !== null && isGitDirectory(named)
    ? { valid: worktree }
    : "invalid";
}

/**
 * The first line of a `.git` file, `gitdir: <path>`, as git's `read_gitfile_gently` reads it:
 * the padding around the path is taken off, and a relative path is from the work tree's root.
 */
function gitDirectoryNamed(base: string, content: string): string | null {
  const payload = /^gitdir:([^\n]*)/iu.exec(content)?.[1];
  if (payload === undefined) {
    return null;
  }
  const value = payload.replaceAll(/^[\t\v\f\r ]+|[\t\v\f\r ]+$/gu, "");
  return value === "" ? null : resolve(base, value);
}

/** A git directory: the common one (HEAD, objects, refs), or a linked worktree's, which names its common one. */
function isGitDirectory(gitDir: string): boolean {
  if (isCommonGitDirectory(gitDir)) {
    return true;
  }
  try {
    if (
      !statSync(join(gitDir, "HEAD")).isFile() ||
      !statSync(join(gitDir, "commondir")).isFile()
    ) {
      return false;
    }
    const named = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    return named !== "" && isCommonGitDirectory(resolve(gitDir, named));
  } catch {
    return false;
  }
}

function isCommonGitDirectory(gitDir: string): boolean {
  try {
    return (
      statSync(join(gitDir, "HEAD")).isFile() &&
      statSync(join(gitDir, "objects")).isDirectory() &&
      statSync(join(gitDir, "refs")).isDirectory()
    );
  } catch {
    return false;
  }
}

/**
 * Whether a directory has a valid git work-tree `.git` marker (either a real git directory with
 * HEAD/objects/refs or a `.git` file pointing to one). Stricter than checking whether `.git`
 * merely exists, so an empty or corrupt `.git` is never reused as an existing checkout.
 */
export function isWorktreeCheckout(path: string): boolean {
  return typeof worktreeMarker(path) === "object";
}

/**
 * Whether a directory is the root of a repository, by the markers alone and without git being
 * asked: its `.git` is a repository's (a checkout's, a linked worktree's, a submodule's), or the
 * directory is itself a bare repository. For a walk that asks it of many directories
 * (`nested.ts`), where a git process for each would be the whole cost.
 */
export async function markedRepository(path: string): Promise<boolean> {
  return isWorktreeCheckout(path) || isBareRepository(path);
}

/** A directory that is itself a repository with no work tree, as its markers and its config say (orca's `hasValidBareRepoMarkerSync`). */
function isBareRepository(path: string): boolean {
  if (!isCommonGitDirectory(path)) {
    return false;
  }
  // A config that says `bare = false` is a work tree's `.git`, not a bare repository.
  try {
    const config = readFileSync(join(path, "config"), "utf8");
    let core = false;
    for (const line of config.split(/\r?\n/u)) {
      const section = /^\s*\[([^\]]+)\]/u.exec(line);
      if (section !== null) {
        core = section[1]!.trim().toLowerCase() === "core";
        continue;
      }
      const bare = /^\s*bare\s*=\s*(.*?)\s*$/iu.exec(line);
      if (core && bare !== null) {
        return !["", "false", "no", "off", "0"].includes(
          configValue(bare[1]!).toLowerCase(),
        );
      }
    }
  } catch {
    return false;
  }
  return true;
}

/** A config value as git reads it: a comment after it gone, its quotes off, a quote it escaped put back (orca's `normalizeGitConfigValue`). */
function configValue(raw: string): string {
  const unescaped = stripInlineComment(raw)
    .trim()
    .replaceAll(String.raw`\"`, '"');
  const quoted =
    unescaped.length >= 2 &&
    ((unescaped.startsWith('"') && unescaped.endsWith('"')) ||
      (unescaped.startsWith("'") && unescaped.endsWith("'")));
  return quoted ? unescaped.slice(1, -1) : unescaped;
}

/** What comes before a `#` or `;` that is outside quotes (orca's `stripGitConfigInlineComment`). */
function stripInlineComment(value: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" || char === ";") {
      return value.slice(0, i);
    }
  }
  return value;
}
