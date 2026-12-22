/**
 * Safe branch synchronization (`rebase` or `merge`) against a remote comparison target.
 * Runs exclusively via `where.machine.git` so local worktrees, LayerFS mounts, and SSH remote
 * checkouts obey the exact same clean-tree guard and verified atomic conflict-abort rollback rules.
 */
import type {
  TaskWorkspaceSyncBranchResult,
  WorkspaceSyncStrategy,
} from "@yuki/client-contracts";
import { selectAutomaticComparisonTarget } from "@yuki/reposcan/workspace-ops";
import { NO_AUTHOR } from "../git";
import { Refusal } from "../wire";
import { isValidBranchRef, remoteRefs } from "./workspace-comparison";
import { requireRepository, rowsOf, type Checkout } from "./workspace-git";

const SYNC_TIMEOUT_MS = 60_000;
const REMOTE_PREFIX = "refs/remotes/";
const CONFLICT_HINT = /CONFLICT|could not apply|Automatic merge failed/i;
const CONTROL = /[\u0000-\u001f\u007f]/;
const IS_SSH_COMMAND = /^(?:\S*\/)?ssh(?:\s|$)/;
const IN_PROGRESS_REFS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_HEAD",
] as const;

type SyncCheckout = Checkout & {
  base: string | null;
  defaultBranch?: string | null;
  explicitBase?: boolean;
};

function isExitOne(reply: {
  ok: false;
  exitCode?: number;
  said: string;
}): boolean {
  if (reply.exitCode === 1) return true;
  return reply.said.endsWith("(exit 1)");
}

async function verifyRef(
  where: Checkout,
  ref: string,
): Promise<string | undefined> {
  const reply = await where.machine.git(
    ["rev-parse", "--verify", "--quiet", ref],
    where.path,
    `checking ${ref}`,
  );
  if (!reply.ok) return undefined;
  const oid = reply.stdout.trim();
  return oid === "" ? undefined : oid;
}

async function hasRebaseInProgress(where: Checkout): Promise<boolean> {
  if ((await verifyRef(where, "REBASE_HEAD")) !== undefined) return true;
  // Covers both `.git/rebase-merge` and `.git/rebase-apply` (works identically over SSH).
  const patch = await where.machine.git(
    ["rebase", "--show-current-patch"],
    where.path,
    "checking rebase state",
  );
  return patch.ok;
}

async function isAncestor(
  where: Checkout,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const reply = await where.machine.git(
    [
      "--no-replace-objects",
      "merge-base",
      "--is-ancestor",
      ancestor,
      descendant,
    ],
    where.path,
    "checking branch ancestry",
  );
  if (reply.ok) return true;
  if (isExitOne(reply)) return false;
  throw new Refusal("git_failed", `git would not answer: ${reply.said}`, {
    detail: reply.said.slice(0, 300),
  });
}

async function ensureCleanWorktree(where: Checkout): Promise<void> {
  // Check the entire repository worktree (never scoped to `.` for subdirectory projects).
  const dirtyReply = await where.machine.git(
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    where.path,
    "checking whether the workspace is clean",
  );
  if (!dirtyReply.ok) {
    throw new Refusal(
      "git_failed",
      `git would not answer: ${dirtyReply.said}`,
      { detail: dirtyReply.said.slice(0, 300) },
    );
  }
  if (dirtyReply.stdout !== "") {
    throw new Refusal(
      "dirty_workspace",
      "Workspace has uncommitted changes. Commit or discard them before syncing the branch",
    );
  }
}

async function listUnmergedPaths(where: Checkout): Promise<string[]> {
  const reply = await where.machine.git(
    ["diff", "--name-only", "--diff-filter=U", "-z"],
    where.path,
    "listing conflicted files",
  );
  if (!reply.ok) return [];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const entry of reply.stdout.split("\0")) {
    if (entry !== "" && !seen.has(entry)) {
      seen.add(entry);
      paths.push(entry);
    }
  }
  return paths;
}

async function sshFetchArgs(where: Checkout): Promise<string[]> {
  const reply = await where.machine.git(
    ["config", "--get", "--", "core.sshCommand"],
    where.path,
    "reading core.sshCommand",
  );
  const configured = reply.ok ? reply.stdout.trim() : "";
  if (configured === "") return ["-c", "core.sshCommand=ssh -o BatchMode=yes"];
  if (IS_SSH_COMMAND.test(configured) && !/BatchMode\s*=/.test(configured))
    return ["-c", `core.sshCommand=${configured} -o BatchMode=yes`];
  return [];
}

async function fetchSingleRemoteTarget(
  where: Checkout,
  target: string,
): Promise<void> {
  const remotesReply = await where.machine.git(
    ["--no-replace-objects", "remote"],
    where.path,
    "listing remotes",
  );
  if (!remotesReply.ok) {
    throw new Refusal(
      "fetch_failed",
      "Could not fetch the remote branch before syncing",
      { detail: remotesReply.said.slice(0, 300) },
    );
  }
  const remotes = rowsOf(remotesReply.stdout)
    .filter(
      (name) => name !== "" && !name.startsWith("-") && !CONTROL.test(name),
    )
    .sort((left, right) => right.length - left.length);
  const remote = remotes.find((name) => target.startsWith(`${name}/`));
  const branch = remote ? target.slice(remote.length + 1) : "";
  if (!remote || !branch || !isValidBranchRef(branch)) {
    throw new Refusal("bad_args", "Invalid remote target branch");
  }
  const refspec = `+refs/heads/${branch}:${REMOTE_PREFIX}${remote}/${branch}`;
  const sshArgs = await sshFetchArgs(where);
  const fetched = await where.machine.git(
    [
      "--no-replace-objects",
      ...sshArgs,
      "-c",
      "credential.interactive=never",
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-prune",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--refmap=",
      "--",
      remote,
      refspec,
    ],
    where.path,
    `fetching ${target}`,
    SYNC_TIMEOUT_MS,
  );
  if (!fetched.ok) {
    throw new Refusal(
      "fetch_failed",
      "Could not fetch the remote branch before syncing",
      { detail: fetched.said.slice(0, 300) },
    );
  }
}

export async function syncCheckoutBranch(
  where: SyncCheckout,
  options: {
    readonly strategy: WorkspaceSyncStrategy;
    readonly savedComparison: unknown;
    readonly target?: string | undefined;
    readonly fetchRemote?: boolean | undefined;
  },
): Promise<Omit<TaskWorkspaceSyncBranchResult, "status">> {
  await requireRepository(where);

  // 1. Refuse detached HEAD or unborn branches before touching anything.
  const branchReply = await where.machine.git(
    ["symbolic-ref", "--quiet", "--short", "HEAD"],
    where.path,
    "reading current branch",
  );
  if (!branchReply.ok || branchReply.stdout.trim() === "") {
    throw new Refusal(
      "detached_head",
      "Cannot sync while HEAD is detached. Switch to a branch first",
    );
  }
  const beforeHead = await verifyRef(where, "HEAD^{commit}");
  if (beforeHead === undefined) {
    throw new Refusal("no_head", "Current branch has no commits yet");
  }

  // 2. Refuse if another Git operation is already in progress.
  for (const ref of IN_PROGRESS_REFS) {
    if ((await verifyRef(where, ref)) !== undefined) {
      throw new Refusal(
        "git_in_progress",
        "Another Git operation is already in progress in this workspace",
      );
    }
  }
  if (await hasRebaseInProgress(where)) {
    throw new Refusal(
      "git_in_progress",
      "Another Git operation is already in progress in this workspace",
    );
  }

  // 3. Enforce strictly clean working tree across the whole repository.
  await ensureCleanWorktree(where);

  // 4. Resolve the remote comparison target.
  const available = await remoteRefs(where);
  const requested = options.target?.trim();
  const target =
    requested && requested !== ""
      ? requested
      : typeof options.savedComparison === "string"
        ? options.savedComparison
        : selectAutomaticComparisonTarget(available, {
            defaultBranch: where.defaultBranch,
            base: where.base,
            explicitBase: where.explicitBase,
          });
  if (!target) {
    throw new Refusal(
      "no_target",
      "No remote comparison branch is available to sync from",
    );
  }
  if (requested && (!requested.includes("/") || !isValidBranchRef(requested))) {
    throw new Refusal("bad_args", "Unknown remote branch");
  }

  // 5. Fetch the single target branch so we sync against the latest remote tip.
  if (options.fetchRemote !== false) {
    await fetchSingleRemoteTarget(where, target);
    // Re-check cleanliness after the network fetch to close any TOCTOU window.
    await ensureCleanWorktree(where);
  }

  const targetRef = `${REMOTE_PREFIX}${target}`;
  const targetOid = await verifyRef(where, `${targetRef}^{commit}`);
  if (targetOid === undefined) {
    throw new Refusal("missing_target", "Target remote branch is unavailable");
  }

  // 6. Verify common ancestry (distinguish exit 1 unrelated histories from real git/SSH failures).
  const baseReply = await where.machine.git(
    ["--no-replace-objects", "merge-base", "--all", targetOid, beforeHead],
    where.path,
    "finding common ancestor",
  );
  if (!baseReply.ok) {
    if (isExitOne(baseReply)) {
      throw new Refusal(
        "unrelated_histories",
        "Current branch and target branch do not share a common history",
      );
    }
    throw new Refusal("git_failed", `git would not answer: ${baseReply.said}`, {
      detail: baseReply.said.slice(0, 300),
    });
  }
  if (rowsOf(baseReply.stdout).length === 0) {
    throw new Refusal(
      "unrelated_histories",
      "Current branch and target branch do not share a common history",
    );
  }

  // 7. Already contains target -> no-op.
  if (await isAncestor(where, targetOid, beforeHead)) {
    return {
      outcome: "up_to_date",
      strategy: options.strategy,
      target,
      beforeHead,
      afterHead: beforeHead,
    };
  }

  // 8. Strictly behind target -> clean fast-forward regardless of rebase/merge choice.
  if (await isAncestor(where, beforeHead, targetOid)) {
    const ff = await where.machine.git(
      ["merge", "--ff-only", "--", targetOid],
      where.path,
      `fast-forwarding to ${target}`,
      SYNC_TIMEOUT_MS,
    );
    if (!ff.ok) {
      throw new Refusal("git_failed", `git would not answer: ${ff.said}`, {
        detail: ff.said.slice(0, 300),
      });
    }
    const afterHead = await verifyRef(where, "HEAD^{commit}");
    if (afterHead === undefined) {
      throw new Refusal(
        "git_failed",
        "Could not verify HEAD after fast-forwarding the branch",
      );
    }
    return {
      outcome: "synced",
      strategy: "fast_forward",
      target,
      beforeHead,
      afterHead,
    };
  }

  // 9. Diverged -> run rebase or merge with verified atomic abort on any conflict.
  if (options.strategy === "rebase") {
    const rebased = await where.machine.git(
      ["-c", "rebase.autoStash=false", "rebase", "--", targetOid],
      where.path,
      `rebasing onto ${target}`,
      SYNC_TIMEOUT_MS,
    );
    if (rebased.ok) {
      const afterHead = await verifyRef(where, "HEAD^{commit}");
      if (afterHead === undefined) {
        throw new Refusal(
          "git_failed",
          "Could not verify HEAD after rebasing the branch",
        );
      }
      return {
        outcome: "synced",
        strategy: "rebase",
        target,
        beforeHead,
        afterHead,
      };
    }
    const conflicts = await listUnmergedPaths(where);
    const rebaseInProgress =
      conflicts.length > 0 || (await hasRebaseInProgress(where));
    if (rebaseInProgress) {
      const abort = await where.machine.git(
        ["rebase", "--abort"],
        where.path,
        "aborting conflicted rebase",
        SYNC_TIMEOUT_MS,
      );
      if (!abort.ok) {
        where.warn(`[taskWorkspace] rebase --abort: ${abort.said}`);
        throw new Refusal(
          "git_failed",
          `Could not abort the conflicted rebase cleanly: ${abort.said}`,
          { detail: abort.said.slice(0, 300) },
        );
      }
    }
    const restoredHead = await verifyRef(where, "HEAD^{commit}");
    if (restoredHead !== beforeHead) {
      throw new Refusal(
        "git_failed",
        "Could not verify that HEAD was restored after rebase failure",
      );
    }
    if (NO_AUTHOR.test(rebased.said)) {
      throw new Refusal(
        "git_identity_missing",
        "Git has no author configured on that machine",
      );
    }
    if (conflicts.length > 0 || CONFLICT_HINT.test(rebased.said)) {
      return {
        outcome: "conflict",
        strategy: "rebase",
        target,
        beforeHead,
        afterHead: restoredHead,
        ...(conflicts.length > 0 ? { conflicts } : {}),
      };
    }
    throw new Refusal("git_failed", `git would not answer: ${rebased.said}`, {
      detail: rebased.said.slice(0, 300),
    });
  }

  // strategy === "merge"
  const merged = await where.machine.git(
    ["-c", "merge.autoStash=false", "merge", "--no-edit", "--", targetOid],
    where.path,
    `merging ${target}`,
    SYNC_TIMEOUT_MS,
  );
  if (merged.ok) {
    const afterHead = await verifyRef(where, "HEAD^{commit}");
    if (afterHead === undefined) {
      throw new Refusal(
        "git_failed",
        "Could not verify HEAD after merging the branch",
      );
    }
    return {
      outcome: "synced",
      strategy: "merge",
      target,
      beforeHead,
      afterHead,
    };
  }
  const conflicts = await listUnmergedPaths(where);
  const mergeInProgress =
    (await verifyRef(where, "MERGE_HEAD")) !== undefined ||
    conflicts.length > 0;
  if (mergeInProgress) {
    const abort = await where.machine.git(
      ["merge", "--abort"],
      where.path,
      "aborting conflicted merge",
      SYNC_TIMEOUT_MS,
    );
    if (!abort.ok) {
      where.warn(`[taskWorkspace] merge --abort: ${abort.said}`);
      throw new Refusal(
        "git_failed",
        `Could not abort the conflicted merge cleanly: ${abort.said}`,
        { detail: abort.said.slice(0, 300) },
      );
    }
  }
  const restoredHead = await verifyRef(where, "HEAD^{commit}");
  if (restoredHead !== beforeHead) {
    throw new Refusal(
      "git_failed",
      "Could not verify that HEAD was restored after merge failure",
    );
  }
  if (NO_AUTHOR.test(merged.said)) {
    throw new Refusal(
      "git_identity_missing",
      "Git has no author configured on that machine",
    );
  }
  if (conflicts.length > 0 || CONFLICT_HINT.test(merged.said)) {
    return {
      outcome: "conflict",
      strategy: "merge",
      target,
      beforeHead,
      afterHead: restoredHead,
      ...(conflicts.length > 0 ? { conflicts } : {}),
    };
  }
  throw new Refusal("git_failed", `git would not answer: ${merged.said}`, {
    detail: merged.said.slice(0, 300),
  });
}
