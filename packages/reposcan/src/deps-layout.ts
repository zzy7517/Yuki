import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * How long an install may take before it is given up on. Nothing waits on it: the run goes on. Said
 * here for the host too: a worktree made on a machine reached over ssh has its dependencies put in
 * before the program answers (`yuki-server remote-daemon`, `worktree.create`), so the host's wait for that answer
 * is longer than its usual one for a request — by this, and more.
 */
export const DEPS_INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * How deep a lockfile is looked for. A package manager's own tree is never entered
 * (`node_modules`), nor git's, so this only has to cover a monorepo's `apps/<name>` and the like.
 */
export const FIND_DEPTH = 4;

/**
 * Which manager a lockfile is, and what it runs. In the order they are looked for, so a directory
 * with more than one is read by the first — a project keeping a stale `package-lock.json` beside
 * its `pnpm-lock.yaml` is a pnpm project.
 */
export const INSTALLS = [
  { lockfile: "pnpm-lock.yaml", command: "pnpm install" },
  { lockfile: "yarn.lock", command: "yarn install" },
  { lockfile: "bun.lock", command: "bun install" },
  { lockfile: "bun.lockb", command: "bun install" },
  { lockfile: "package-lock.json", command: "npm install" },
  { lockfile: "npm-shrinkwrap.json", command: "npm install" },
] as const;

/**
 * What a kept tree is made from: the files that decide what an install produces. `package.json` is
 * here beside the lockfiles, since a lockfile that was not updated still describes what a manifest
 * asks for, and the two together are what the tree is a function of.
 */
export const BUILT_FROM = [
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "package.json",
] as const;

/** What a directory's path is folded with inside its entry's name, and escaped by, doubled. */
const FOLDED = "+";

/** What a directory's name is parted from its lockfiles' by. */
export const SPLIT = "@";

/** Where a directory's dependencies go: every package manager this host reads agrees on this. */
export const DEPENDENCIES = "node_modules";

/** A place a project installs dependencies: the directory, and what installs them. */
export interface InstallPoint {
  /** Relative to the project, `.` for the project itself. */
  readonly directory: string;
  /** The command, run in that directory. */
  readonly command: string;
  /** The lockfile it was read of. */
  readonly lockfile: string;
}

/** What became of a worktree's dependencies. */
export type DepsOutcome =
  /** No lockfile, or nothing could be kept: the executor installs as it always did. */
  | { readonly kind: "none" }
  /** What the project installs was already kept, and cloned into the worktree. */
  | { readonly kind: "cloned"; readonly directories: number }
  /** The host installed it, and kept what came out for the tasks after. */
  | { readonly kind: "installed"; readonly directories: number }
  /** Nothing was cloned and nothing was kept; the log has the reason. */
  | { readonly kind: "failed"; readonly said: string };

export interface DepsInput {
  /** Populate a shared snapshot from completed cache entries without running project scripts. */
  readonly cachedOnly?: boolean;
  /** The project's own directory: the checkout the worktree was made of. */
  readonly projectPath: string;
  /** The worktree the task works in: where the dependencies go. */
  readonly worktreePath: string;
  /** Where kept trees live, on the worktrees' own filesystem (`<worktrees dir>/.deps`). */
  readonly cacheRoot: string;
  /** Which project, so two projects of one repository do not share a tree they cannot. */
  readonly projectId: string;
  readonly warn: (message: string) => void;
  readonly timeoutMs?: number | undefined;
}

/** A project directory as one name: nothing for the project itself, `app+front` for one below it. */
export function directorySegment(directory: string): string {
  if (directory === ".") {
    return "";
  }
  return directory
    .split(sep)
    .map((one) => one.split(FOLDED).join(FOLDED + FOLDED))
    .join(FOLDED);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Where a project's kept trees live under the worktrees directory. */
export const depsRoot = (worktreesDir: string): string =>
  join(worktreesDir, ".deps");

/** Whether a directory a lockfile was found in is one the worktree may have dependencies in. */
export function insideWorktree(
  worktreePath: string,
  directory: string,
): boolean {
  if (directory === ".") {
    return true;
  }
  if (directory === "") {
    return false;
  }
  const root = resolve(worktreePath);
  const back = relative(root, resolve(root, directory));
  return (
    back !== "" &&
    back !== ".." &&
    !back.startsWith(`..${sep}`) &&
    !isAbsolute(back)
  );
}

/** A failure as one sentence for the log, without what reads of a stack. */
export function said(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
