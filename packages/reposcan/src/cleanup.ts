/*
 * What a task's worktree holds, and taking it away as a cleanup asks: the rules both programs
 * apply — the host on its own machine (`apps/host/src/tasks/cleanup.ts`) and the remote program
 * on a machine reached over ssh (`apps/remote/src/daemon/services.ts`) — beside the making of one
 * (`worktree.ts`), whose one rule of a finished task's worktree (`removeWorktree` there) is these
 * with nothing asked for.
 *
 * The model is orca's workspace cleanup (stablyai/orca, MIT, at the commit in `scripts/vendor/ETA_COMMIT`;
 * `src/shared/workspace-cleanup/`, and `worktree-at-risk-local-files.ts` and
 * `worktree-branch-removal.ts` under `src/main/git/worktrees/removal/` there): a worktree is
 * asked what it holds before anything is done to it (`WorktreeFacts`), and what would be lost
 * with it is said first. Three things are read that `git status` alone does not say:
 *
 * - **Whether its work has landed.** `ahead` is the commits on its HEAD that its base has not: the
 *   base a task named, else the project checkout's HEAD. When `rev-list` still counts commits, a
 *   merge that leaves the base tree unchanged or a matching tree in recent base history
 *   also proves the work landed. When requested by `deleteBranch`,
 *   git's safe delete (`-d`) runs for ancestry merges, and a branch proved landed via squash/rebase
 *   goes with `-D` only after confirming no other worktree has it checked out.
 * - **What is not committed**, by kind: staged, unstaged and untracked. The worktree of a task
 *   that is finished goes when there is none (`removed`), and is `kept` when there is, unless the
 *   caller says to discard it (`discardChanges`: git is asked with `--force`; a locked worktree is
 *   for git to refuse all the same, and is never forced twice here).
 * - **Ignored files at risk** (`atRisk`): what `git worktree remove` deletes without a word, since
 *   git ignores it — `.env`, a local config — where the project's checkout has no identical copy
 *   of the file. What a fresh checkout makes again is never at risk (`node_modules`, build output,
 *   caches: `REGENERABLE`), nor is a link, which is unlinked and not followed. A check cut short
 *   by its budget or its time is said incomplete, and an incomplete one counts as at risk: the
 *   doubt keeps the worktree. orca's rule, with its lists.
 * - **Directory size** (`sizeBytes`): `du` of the directory, started beside the git
 *   questions so a large tree does not stretch the scan by its own alone. Null when `du` is not
 *   there, times out, or the platform has no cheap way to ask (Windows).
 *
 * What is not here is what a fact means for a worktree — whose task it is, whether a run is going
 * in it, what the user's rules are — which is the host's (`apps/host/src/tasks/cleanup.ts`); and
 * how a git process is started, which is the runner's (`GitRunner`, as for `worktree.ts`).
 *
 * A worktree no task claims any more (its task was deleted while its machine was away, say) is a
 * leftover: found under the worktrees' root by name (`leftoverWorktrees`), read and taken away
 * from within itself (`inspectWorktree` and `takeAwayWorktree` with no `projectPath`). One whose
 * repository is gone git cannot speak of at all: it is plain files under Yuki's own root, and
 * goes as those when the user insists (`removeDeadWorktree`), by the name of its directory alone.
 */
import type { LayerMountSlots } from "@yuki/client-contracts";
import {
  hasLayer,
  isBrokenMount,
  isBrokenMountError,
  layerMountedPaths,
  layerMountSnapshot,
  removeDeadLayer,
  takeLayer,
} from "./layerfs";
import { runCommand } from "./commands";
import { lstat, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import {
  parseLegacyWorktreeDir,
  parseWorktreeDir,
  taskNumberIn,
} from "./branches";
import { CLEANUP_STATUS_ARGS, cleanupBaseRef } from "./git";
import { layerOverlaySizes } from "./layerfs/storage";
import { byName } from "./scan";
import { failed, type GitRunner, taskBranchExists } from "./worktree-git";
import { isDirectory } from "./worktree";

/** How long `du` may take on one worktree before the size is given up on; the scan still finishes. */
const SIZE_TIMEOUT_MS = 60_000;

import { atRiskFiles, type AtRiskFiles, type Ask } from "./ignored-files";
import type { TakingInput, WorktreeTaking } from "./worktree-types";
export {
  type AtRiskFiles,
  AT_RISK_SAMPLE,
  keptForIgnoredFiles,
} from "./ignored-files";
export type { TakingInput, WorktreeTaking } from "./worktree-types";

/** What a worktree holds, read of its machine. */
export interface WorktreeFacts {
  /**
   * `present`: the directory is there and git reads it as a work tree. `missing`: there is no
   * directory at the path. `unreadable`: there is one, and git would not say of it — no git on the
   * machine, a question that ran out of time, or a repository gone, as a leftover's may be.
   */
  state: "present" | "missing" | "unreadable";
  /** The branch it is on; null on a detached HEAD, and when git did not say. */
  branch: string | null;
  head: string | null;
  /** Work not committed, by kind; null when git did not say. */
  changed: { staged: number; unstaged: number; untracked: number } | null;
  /**
   * The commits on HEAD that its base has not: the base named, else the project checkout's HEAD
   * (and the checkout's again when the base named a task's branch that is gone, `baseThere`).
   * Null when there is none to measure against (no checkout, any other base that is not in the
   * repository) or git did not say. None is every commit of it in the base.
   */
  ahead: number | null;
  /** Ignored files the project's checkout has no copy of; null when the directory is not there. */
  atRisk: AtRiskFiles | null;
  /**
   * Directory size (apparent on Linux, including shared files); null when it is missing, or when `du` could not say (no
   * binary, a timeout, Windows).
   */
  sizeBytes: number | null;
  /** What git said when it did not answer as asked, for the log; null when it always did. */
  said: string | null;
}

/** What a worktree is asked of: its `path`, and the project's checkout when one claims it. */
export interface InspectInput {
  readonly path: string;
  /**
   * The project's checkout: where the base is read when the task named none, and whose copies of
   * the ignored files are looked for. Left out, every ignored file counts as at risk and nothing
   * is measured.
   */
  readonly projectPath?: string | undefined;
  /** The branch or commit the task's worktree starts at, as it named it; absent or blank is the checkout's HEAD. */
  readonly base?: string | null | undefined;
}

export async function inspectWorktree(
  runner: GitRunner,
  input: InspectInput,
): Promise<WorktreeFacts> {
  const nothing = {
    branch: null,
    head: null,
    changed: null,
    ahead: null,
    atRisk: null,
    sizeBytes: null,
  } as const;
  if (await isBrokenMount(input.path)) {
    return {
      state: "unreadable",
      ...nothing,
      said: "The workspace mount is unresponsive (I/O error)",
    };
  }
  if (!(await isDirectory(input.path))) {
    return { state: "missing", ...nothing, said: null };
  }
  /** The last thing git said where it did not answer as asked. */
  let said: string | null = null;
  const ask: Ask = async (args, cwd, what) => {
    const answer = await runner.ask(args, cwd, what);
    if (answer.ok) {
      return answer.stdout;
    }
    said = answer.said;
    return null;
  };
  const { path } = input;
  // Start `du` beside the git questions: a large tree walks while status and ahead run.
  const sizing = directorySizeBytes(path);
  const inside = await ask(
    ["rev-parse", "--is-inside-work-tree"],
    path,
    "could not read the worktree (rev-parse --is-inside-work-tree)",
  );
  if (inside === null || inside.trim() !== "true") {
    return {
      state: "unreadable",
      ...nothing,
      sizeBytes: await sizing,
      said: said ?? "the directory is not in a work tree",
    };
  }
  const on = await ask(
    ["branch", "--show-current"],
    path,
    "could not read the current worktree branch",
  );
  const head = await ask(
    ["rev-parse", "HEAD"],
    path,
    "could not read the worktree (rev-parse HEAD)",
  );
  const status = await ask(
    CLEANUP_STATUS_ARGS,
    path,
    "could not read the worktree (status --porcelain)",
  );
  const checkout = (await hasDirectory(input.projectPath))
    ? input.projectPath
    : undefined;
  const ahead = await aheadOf(runner, input, checkout, ask, head?.trim());
  const atRisk = await atRiskFiles(runner, { path, checkout }, ask);
  return {
    state: "present",
    branch: on === null || on.trim() === "" ? null : on.trim(),
    head: head === null ? null : head.trim(),
    changed: status === null ? null : countChanges(status),
    ahead,
    atRisk,
    sizeBytes: await sizing,
    said,
  };
}

/**
 * Apparent bytes under `path`, via `du`. Linux: `du -sb`. macOS has no `-b`, so `-sk` and ×1024.
 * Never throws: a missing `du`, a timeout, or Windows is null so the rest of the scan still lands.
 */
async function directorySizeBytes(path: string): Promise<number | null> {
  if (process.platform === "win32") {
    return null;
  }
  const darwin = process.platform === "darwin";
  try {
    const { stdout } = await runCommand(
      "du",
      darwin ? ["-sk", path] : ["-sb", path],
      {
        timeout: SIZE_TIMEOUT_MS,
        // One line of output; keep a little headroom for a long path.
        maxBuffer: 64 * 1024,
      },
    );
    const first = stdout.trim().split(/\s+/u)[0];
    const n = Number.parseInt(first ?? "", 10);
    if (!Number.isFinite(n) || n < 0) {
      return null;
    }
    return darwin ? n * 1024 : n;
  } catch {
    return null;
  }
}

const hasDirectory = async (path: string | undefined): Promise<boolean> =>
  path !== undefined && (await isDirectory(path));

/**
 * A base that names a task's branch may be gone — taken with
 * its worktree once its work landed (`deleteBranch`), or by hand — and is then the checkout's
 * HEAD, where that work is now: the same reading `worktree.ts` makes of a base in making a
 * worktree, so a branch that went because it landed does not leave the worktree that started from
 * it forever "not landed", and a removal asked to take its branch is not refused on the name.
 * Without a checkout there is nothing to read in its place.
 */
async function baseThere(
  runner: GitRunner,
  input: Pick<InspectInput, "base" | "path">,
  checkout: string | undefined,
): Promise<string | null> {
  const base = input.base?.trim() ?? "";
  // Without the project checkout, HEAD would compare the task to itself.
  if (base === "" || base === "HEAD" || base === "@") {
    return checkout === undefined ? null : "HEAD";
  }
  if (checkout === undefined || taskNumberIn(base) === undefined) {
    return cleanupBaseRef(runner, checkout ?? input.path, base);
  }
  try {
    return (await taskBranchExists(runner, checkout, base))
      ? `refs/heads/${base}`
      : "HEAD";
  } catch {
    return null;
  }
}

/**
 * The commits on HEAD that its base has not (`baseThere`), or null when there is none to measure
 * against, or git did not say. Returns `0` when every commit is an ancestor of the base or when
 * the branch's work is proved to have landed via rebase or squash merge.
 */
async function aheadOf(
  runner: GitRunner,
  input: InspectInput,
  checkout: string | undefined,
  ask: Ask,
  head: string | undefined,
): Promise<number | null> {
  const base = await baseThere(runner, input, checkout);
  if (base === null) {
    return null;
  }
  const commit = await ask(
    ["rev-parse", "--verify", "--quiet", `${base}^{commit}`],
    checkout ?? input.path,
    "could not read the worktree's base (rev-parse --verify)",
  );
  if (commit === null || commit.trim() === "") {
    return null;
  }
  const baseCommit = commit.trim();
  // A merged task may have never fetched the newer base. Compare in the checkout
  // when it already has both objects, without fetching into either repository.
  const inProject =
    checkout &&
    head &&
    (await hasLayer(input.path)) &&
    (
      await runner.ask(
        ["cat-file", "-e", `${head}^{commit}`],
        checkout,
        "looking for the task commit",
      )
    ).ok;
  const cwd = inProject ? checkout : input.path;
  const tip = inProject ? head : "HEAD";
  const count = await ask(
    ["rev-list", "--count", `${baseCommit}..${tip}`],
    cwd,
    "could not read the worktree's base (rev-list --count)",
  );
  if (count === null || !/^\d+$/u.test(count.trim())) {
    return null;
  }
  const n = Number(count.trim());
  if (n === 0) {
    return 0;
  }
  return (await landedInBase(runner, cwd, baseCommit, tip)) ? 0 : n;
}

/**
 * Prove that `headRef`'s changes have already landed in `baseCommit` via rebase or squash merge.
 * Conservative: returns `true` only on an exact tree or 3-way merge-tree proof, and `false` on
 * any error, doubt, or empty-only branch.
 */
async function landedInBase(
  runner: GitRunner,
  cwd: string,
  baseCommit: string,
  headRef: string,
): Promise<boolean> {
  // Shallow clones lack full commit history: stay conservative and preserve the branch
  // unless direct ancestry already proved 0 unmerged commits.
  const shallow = await runner.ask(
    ["rev-parse", "--is-shallow-repository"],
    cwd,
    "could not check shallow repository state",
  );
  if (!shallow.ok || shallow.stdout.trim() === "true") {
    return false;
  }

  // git cherry ignores whitespace even in string literals. Compare actual trees.
  const mb = await runner.ask(
    ["merge-base", baseCommit, headRef],
    cwd,
    "could not read merge-base",
  );
  if (!mb.ok || mb.stdout.trim() === "") {
    return false;
  }
  const mergeBase = mb.stdout.trim();

  const [headTree, baseTree, mergeBaseTree] = await Promise.all([
    runner.ask(
      ["rev-parse", "--verify", "--quiet", `${headRef}^{tree}`],
      cwd,
      "could not read branch tree",
    ),
    runner.ask(
      ["rev-parse", "--verify", "--quiet", `${baseCommit}^{tree}`],
      cwd,
      "could not read base tree",
    ),
    runner.ask(
      ["rev-parse", "--verify", "--quiet", `${mergeBase}^{tree}`],
      cwd,
      "could not read merge-base tree",
    ),
  ]);
  if (
    !headTree.ok ||
    !baseTree.ok ||
    !mergeBaseTree.ok ||
    headTree.stdout.trim() === "" ||
    baseTree.stdout.trim() === "" ||
    mergeBaseTree.stdout.trim() === ""
  ) {
    return false;
  }
  // Empty-only branch (no net tree change from merge-base): leave it to ancestry, not a squash proof.
  if (headTree.stdout.trim() === mergeBaseTree.stdout.trim()) {
    return false;
  }

  // 3-way merge-tree proof: catches multi-commit squash merges (including with conflict tweaks)
  //    when merging `headRef` into `baseCommit` produces `baseCommit`'s exact tree.
  const merged = await runner.ask(
    ["merge-tree", "--write-tree", "--no-messages", baseCommit, headRef],
    cwd,
    "could not simulate merge (merge-tree)",
  );
  if (merged.ok) {
    const first = merged.stdout.split("\n")[0]?.trim() ?? "";
    if (first === baseTree.stdout.trim()) {
      return true;
    }
  }

  // A later edit can conflict with a previously landed squash. Accept an exact
  // tree in recent base history, keeping the branch if the check is inconclusive.
  const history = await runner.ask(
    ["log", "--max-count=256", "--format=%T", `${mergeBase}..${baseCommit}`],
    cwd,
    "could not read previous base trees",
  );
  return (
    history.ok && history.stdout.split("\n").includes(headTree.stdout.trim())
  );
}

/** Whether any live worktree currently has `branch` checked out. Conservative: true on git failure. */
async function branchCheckedOutElsewhere(
  runner: GitRunner,
  cwd: string,
  branch: string,
): Promise<boolean> {
  const listed = await runner.ask(
    ["worktree", "list", "--porcelain"],
    cwd,
    "could not list worktrees (worktree list --porcelain)",
  );
  if (!listed.ok) {
    return true;
  }
  const needle = `branch refs/heads/${branch}`;
  return listed.stdout.split("\n").some((line) => line.trim() === needle);
}

/**
 * What `git status --porcelain` says, counted: a change staged (its first mark), one not (its
 * second), and a file git does not track (`??`). A path with a newline in it is quoted by git, so
 * a line is still one entry.
 */
export function countChanges(status: string): {
  staged: number;
  unstaged: number;
  untracked: number;
} {
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  for (const line of status.split("\n")) {
    if (line === "") {
      continue;
    }
    const first = line.charAt(0);
    const second = line.charAt(1);
    if (first === "?") {
      untracked += 1;
    } else {
      // `!` is a file ignored, when git is asked to list them (it is not here).
      if (first !== "!" && first !== " ") {
        staged += 1;
      }
      if (first !== "!" && second !== " ") {
        unstaged += 1;
      }
    }
  }
  return { staged, unstaged, untracked };
}

/* ------------------------------------------------------------------ taking away */

/**
 * Take a worktree away, as `TakingInput` asks: one with work not committed goes only when the
 * caller says to discard it, and the branch stays unless the caller asks for it and it has landed.
 * Nothing else is forced: git's own refusal (a locked worktree, a submodule) is the failure.
 */
export async function takeAwayWorktree(
  runner: GitRunner,
  input: TakingInput,
): Promise<WorktreeTaking> {
  if (await isBrokenMount(input.path)) {
    const layer = await takeLayer(runner, input);
    if (layer) {
      return layer;
    }
    throw new Error("The workspace mount is unresponsive (I/O error)");
  }
  if (!(await isDirectory(input.path))) {
    return { result: "absent" };
  }
  const ask = async (
    args: readonly string[],
    cwd: string,
    what = "could not remove the worktree",
  ): Promise<string> => {
    const answer = await runner.ask(args, cwd, what);
    if (answer.ok) {
      return answer.stdout;
    }
    throw failed(runner, answer);
  };
  const checkout = (await hasDirectory(input.projectPath))
    ? input.projectPath
    : undefined;
  const at = checkout ?? input.path;
  const status = await ask(CLEANUP_STATUS_ARGS, input.path);
  if (status.trim() !== "" && input.discardChanges !== true) {
    return { result: "kept", why: "uncommitted" };
  }
  const layer = await takeLayer(runner, input);
  if (layer) {
    return layer;
  }
  await ask(
    [
      // Git checks again inside worktree remove. Protect files created since our check.
      "-c",
      "status.showUntrackedFiles=normal",
      "worktree",
      "remove",
      ...(input.discardChanges === true ? ["--force"] : []),
      input.path,
    ],
    at,
  );
  const branch = input.branch?.trim() ?? "";
  if (
    input.deleteBranch !== true ||
    branch === "" ||
    branch.startsWith("-") ||
    checkout === undefined
  ) {
    return { result: "removed", branch: "none" };
  }
  // The branch is asked of once the worktree is gone: nothing that goes wrong from here undoes
  // that, so a branch that cannot be read as landed is kept, and the removal is not a failure.
  const base = await baseThere(runner, input, checkout);
  const commit =
    base === null
      ? undefined
      : await runner.ask(
          ["rev-parse", "--verify", "--quiet", `${base}^{commit}`],
          at,
          "could not read the worktree's base (rev-parse --verify)",
        );
  const baseCommit = commit?.ok === true ? commit.stdout.trim() : "";
  const branchRef = `refs/heads/${branch}`;
  const ahead =
    baseCommit !== ""
      ? await runner.ask(
          ["rev-list", "--count", `${baseCommit}..${branchRef}`],
          at,
          "could not read the worktree's base (rev-list --count)",
        )
      : undefined;
  if (ahead?.ok !== true) {
    return { result: "removed", branch: "kept" };
  }
  const byAncestry = ahead.stdout.trim() === "0";
  if (!byAncestry) {
    const landed = await landedInBase(runner, at, baseCommit, branchRef);
    if (!landed) {
      return { result: "removed", branch: "kept" };
    }
    if (await branchCheckedOutElsewhere(runner, at, branch)) {
      return { result: "removed", branch: "kept" };
    }
    const deleted = await runner.ask(
      ["branch", "-D", "--", branch],
      at,
      "could not delete the worktree's branch",
    );
    return deleted.ok
      ? { result: "removed", branch: "deleted" }
      : { result: "removed", branch: "kept" };
  }
  // Not merged by git's own measure, or another worktree's: kept, and no failure of the removal.
  const deleted = await runner.ask(
    ["branch", "-d", "--", branch],
    at,
    "could not delete the worktree's branch",
  );
  return deleted.ok
    ? { result: "removed", branch: "deleted" }
    : { result: "removed", branch: "kept" };
}

/** What became of taking a finished task's worktree away: it went, it is kept for work not committed, or there was none. */
export type WorktreeRemoval = "removed" | "kept" | "absent";

/**
 * Take a task's worktree away once the task is finished, archived or deleted, with nothing asked
 * for beyond that: uncommitted work is left where it is (`kept`) and the branch always stays (it
 * holds the commits, and a task brought back makes its worktree again from it). A question git
 * does not answer is thrown (`WorktreeFailure`): the files are only tidied, so it is for the
 * caller to say how little is made of it. Changed from the rule this was: a project checkout that
 * is gone no longer makes the worktree `absent` — git is asked from within it, so it goes.
 */
export async function removeWorktree(
  runner: GitRunner,
  input: { readonly projectPath: string; readonly path: string },
): Promise<WorktreeRemoval> {
  return (await takeAwayWorktree(runner, input)).result;
}

/* -------------------------------------------------------------------- leftovers */

/** A worktree directory under the worktrees' root that no task's path names. */
export interface Leftover {
  readonly path: string;
  /**
   * The project's id, when the directory is the older `<root>/<project id>/task-<N>`.
   * Empty for `task-<N>` directly under the root: the name does not carry the id.
   */
  readonly projectId: string;
  /** The task's number, as the directory's name says (`task-<N>`). */
  readonly number: number;
}

/** The directories directly under `dir`, by name: not a link, which could lead out of the root. */
async function directoriesIn(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names.sort()) {
    const entry = await lstat(join(dir, name)).catch((error: unknown) =>
      isBrokenMountError(error) ? ("broken" as const) : undefined,
    );
    if (entry === "broken" || entry?.isDirectory() === true) {
      out.push(name);
    }
  }
  return out;
}

/**
 * The worktrees under `root` (`<root>/task-<N>`, and the older `<root>/<project id>/task-<N>`)
 * that no path in `claimed` names, as a host names the worktrees its tasks have there. Their
 * tasks are gone, or their projects;
 * nothing is done to one until it is read (`inspectWorktree`) and the user asks
 * (`takeAwayWorktree`, `removeDeadWorktree`).
 */
export async function leftoverWorktrees(
  root: string,
  claimed: Iterable<string>,
): Promise<Leftover[]> {
  const taken = new Set([...claimed].map((one) => resolve(one)));
  const out: Leftover[] = [];
  for (const name of await directoriesIn(root)) {
    const flat = parseWorktreeDir(name);
    if (flat !== undefined) {
      const path = join(root, name);
      if (!taken.has(resolve(path))) {
        out.push({ path, projectId: "", number: flat.number });
      }
      continue;
    }
    for (const child of await directoriesIn(join(root, name))) {
      const legacy = parseLegacyWorktreeDir(child);
      if (legacy === undefined) {
        continue;
      }
      const path = join(root, name, child);
      if (taken.has(resolve(path))) {
        continue;
      }
      out.push({ path, projectId: name, number: legacy.number });
    }
  }
  return out.sort((left, right) => byName(left.path, right.path));
}

export interface WorktreeInventory {
  readonly leftovers: readonly Leftover[];
  readonly layerOverlays?: Record<string, number | null>;
  /** Workspace paths currently occupying a host-sandbox LayerFS mount slot. */
  readonly layerMounted?: Record<string, boolean>;
  /** Live LayerFS host-sandbox mount slot usage and capacity on this machine. */
  readonly layerSlots?: LayerMountSlots;
}

/** Only the settings scan requests this inventory. Cleanup never needs storage metadata. */
export async function worktreeInventory(
  root: string,
  claimed: readonly string[],
): Promise<WorktreeInventory> {
  const leftovers = await leftoverWorktrees(root, claimed);
  const paths = [...claimed, ...leftovers.map((one) => one.path)];
  const [layerOverlays, snapshot] = await Promise.all([
    layerOverlaySizes(root, paths).catch(() => null),
    layerMountSnapshot(root).catch(() => undefined),
  ]);
  const layerMounted =
    snapshot !== undefined
      ? await layerMountedPaths(root, paths, snapshot).catch(() => undefined)
      : undefined;
  return {
    leftovers,
    ...(layerOverlays !== null && Object.keys(layerOverlays).length > 0
      ? { layerOverlays }
      : {}),
    ...(layerMounted !== undefined && Object.keys(layerMounted).length > 0
      ? { layerMounted }
      : {}),
    ...(snapshot !== undefined ? { layerSlots: snapshot.slots } : {}),
  };
}

/**
 * A leftover whose repository is gone, taken away as plain files: git has nothing to say of it,
 * so nothing is checked and everything in it is lost. A directory named as a worktree, directly
 * under `root` or under one project's directory of it, goes this way: it is Yuki's own, made by a run.
 */
export async function removeDeadWorktree(
  root: string,
  path: string,
): Promise<void> {
  const within = resolve(path);
  const base = resolve(root);
  const name = basename(within);
  const parent = dirname(within);
  const flat = parent === base && parseWorktreeDir(name) !== undefined;
  const nested =
    dirname(parent) === base && parseLegacyWorktreeDir(name) !== undefined;
  if (!flat && !nested) {
    throw new Error(`not a worktree of ${root}: ${path}`);
  }
  if (await removeDeadLayer(within)) {
    return;
  }
  await rm(within, { recursive: true, force: true });
}
