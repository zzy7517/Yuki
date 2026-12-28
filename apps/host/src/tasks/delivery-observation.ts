import { createHash } from "node:crypto";
import { isValidBranchRef } from "@yuki/reposcan/workspace-ops";
import type { WorkspacePullRequestView } from "@yuki/client-contracts";
import type { TaskWorkspace } from "./task-workspace";
import type { Observation, Target } from "./delivery-policy";

function digest(...fields: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

/** Stable across commits, not across a change of worker, checkout or repository. */
export function binding(o: Observation): string {
  return digest(
    o.taskId,
    o.directoryId,
    o.machineId,
    o.path,
    o.executor,
    o.repo,
    o.remoteName,
    o.branch,
    o.base,
  );
}

export function snapshot(
  o: Observation,
  previous?: string,
  session?: string,
): string {
  return digest(
    binding(o),
    previous,
    session,
    o.pr?.url,
    o.pr?.state,
    o.pr?.baseSha,
    o.headSha,
    o.remoteSha,
    o.worktree,
  );
}

export function badge({
  url,
  number,
  state,
  title,
}: WorkspacePullRequestView): WorkspacePullRequestView {
  return { url, number, state, ...(title !== undefined ? { title } : {}) };
}

export interface InspectionError {
  error: "changed" | "unavailable";
  pr?: WorkspacePullRequestView;
}
export type Inspection = Observation | InspectionError;

export async function inspect(
  panel: TaskWorkspace,
  target: Target,
  executor: string,
  previousHead?: string,
): Promise<Inspection> {
  const { taskId, directoryId, branch } = target;
  const where = await panel.where(taskId, directoryId, { probe: false });
  if (where.readOnly === true) {
    return { error: "changed" };
  }
  const result = await panel.review(where, branch, true);
  if (result.error !== undefined || result.delivery === undefined) {
    return {
      error: result.error === "branch_changed" ? "changed" : "unavailable",
      ...(result.details === null ? {} : { pr: badge(result.details) }),
    };
  }
  const { delivery, details: pr } = result;
  const { remoteName, defaultBranch, headSha, remoteSha } = delivery;
  const chosen =
    where.explicitBase === true && where.base !== null
      ? where.base
      : (where.defaultBranch ?? defaultBranch);
  const remotePrefix = `${remoteName}/`;
  const ref = chosen.replace(/^refs\/remotes\//u, "");
  const base =
    pr?.baseBranch ??
    (ref.startsWith(remotePrefix)
      ? ref.slice(remotePrefix.length)
      : ref.replace(/^refs\/heads\//u, ""));
  if (
    !isValidBranchRef(base) ||
    /^(?:HEAD|[0-9a-f]{7,64})$/iu.test(base) ||
    !isValidBranchRef(branch) ||
    [base, defaultBranch, "main", "master"].includes(branch)
  ) {
    return {
      error: "changed",
      ...(pr === null ? {} : { pr: badge(pr) }),
    };
  }
  const ancestor = async (sha: string): Promise<boolean> => {
    if (sha === headSha) {
      return true;
    }
    const check = await where.machine.git(
      ["merge-base", "--is-ancestor", sha, headSha],
      where.path,
      "checking PR branch ancestry",
      3000,
    );
    return check.ok;
  };
  if (previousHead !== undefined && !(await ancestor(previousHead))) {
    return { error: "changed" };
  }
  const canPublish = remoteSha === null || (await ancestor(remoteSha));
  let hasChanges = delivery.worktree !== "clean";
  if (pr === null && !hasChanges) {
    const comparison = await where.machine.git(
      [
        "rev-list",
        "--max-count=1",
        `refs/remotes/${remoteName}/${base}..${headSha}`,
        "--",
      ],
      where.path,
      "checking unpublished commits",
      3000,
    );
    hasChanges = comparison.ok && comparison.stdout.trim().length > 0;
  }
  return {
    taskId,
    directoryId,
    branch,
    ...delivery,
    base,
    pr,
    executor,
    machineId: where.machineId,
    path: where.path,
    canPublish,
    hasChanges,
  };
}
