import { taskNumberFromBranch } from "@yuki/reposcan";
import { prepareGitRemoteBase, projectDefaultBranch } from "../git-remotes";
import type { Machine } from "../machine-work";
import type { DirectoryRecord, ProjectRecord } from "../projects";
import { conflictingBranches } from "./branch-name";
import type { Worktree } from "./workspace";

interface WorktreeRequest {
  project: Pick<ProjectRecord, "mode" | "checkouts" | "repos">;
  directory: DirectoryRecord;
  number: number;
  primary: boolean;
  branchName?: string;
  baseTaskNumber?: number;
  reservedBranches?: readonly string[];
  base: string | null;
  previous: { path: string | null; branch: string | null } | undefined;
  upstreamMachine: (taskNumber: string) => string | null | undefined;
}

type RemoteBase = { kind: "upstream" | "explicit"; branch: string };

function remoteBaseFor(
  {
    base,
    previous,
    directory,
    upstreamMachine,
    baseTaskNumber,
  }: WorktreeRequest,
  remoteName: string,
): RemoteBase | undefined {
  // Reopening a worktree or a known branch needs no fetch. The machine itself
  // resolves an unspecified base, including its one fetch and offline fallback.
  if (
    (previous?.path !== null && previous?.path !== undefined) ||
    (previous?.branch !== null && previous?.branch !== undefined) ||
    base === null
  ) {
    return undefined;
  }

  const taskNumber = baseTaskNumber ?? taskNumberFromBranch(base) ?? 0;
  if (taskNumber > 0) {
    const upstream = upstreamMachine(String(taskNumber));
    if (
      upstream !== null &&
      upstream !== undefined &&
      upstream !== directory.machineId
    ) {
      return { kind: "upstream", branch: base };
    }
    if (baseTaskNumber !== undefined) {
      return undefined;
    }
  }

  const prefix = `${remoteName}/`;
  return base.startsWith(prefix)
    ? { kind: "explicit", branch: base.slice(prefix.length) }
    : undefined;
}

function fetchFailure(
  remote: RemoteBase,
  remoteName: string,
  error: unknown,
): string {
  if (remote.kind === "explicit") {
    return error instanceof Error
      ? error.message
      : `Could not fetch requested base branch ${remoteName}/${remote.branch}.`;
  }

  const detail = error instanceof Error ? error.message : String(error);
  return /not found on remote|does not exist on remote|couldn't find remote ref/iu.test(
    detail,
  )
    ? `Upstream task branch ${remote.branch} was created on another machine and is not pushed to remote ${remoteName}. Push it first, or run this task on that machine.`
    : `Could not fetch upstream task branch ${remote.branch} from remote ${remoteName}: ${detail}`;
}

/** Resolve the base just before preparing one directory, on its execution machine. */
export async function prepareRunWorktree(
  machine: Pick<Machine, "git" | "worktree">,
  request: WorktreeRequest,
): Promise<
  | { kind: "ready"; worktree: Worktree; base: string | null }
  | { kind: "fetch_failed"; message: string }
  | { kind: "worktree_failed"; error: unknown }
> {
  const { project, directory, previous } = request;
  if (
    request.baseTaskNumber !== undefined &&
    request.base === null &&
    (previous === undefined ||
      (previous.path === null && previous.branch === null))
  ) {
    return {
      kind: "fetch_failed",
      message: `Upstream task #${request.baseTaskNumber} has no recorded branch for this repository. Check the base and retry.`,
    };
  }
  const checkout =
    project.mode === "git"
      ? project.checkouts.find((item) => item.directoryId === directory.id)
      : undefined;
  const repo = checkout
    ? project.repos.find((item) => item.id === checkout.repoId)
    : undefined;
  const remoteName = (checkout?.remoteName ?? "") || "origin";
  const defaultBranch = projectDefaultBranch(repo, directory);
  const remote = repo && remoteBaseFor(request, remoteName);
  let base = request.base;
  if (remote) {
    try {
      const resolved = await prepareGitRemoteBase(machine.git, {
        checkoutPath: directory.path,
        remoteName,
        defaultBranch,
        wantedBranch: remote.branch,
      });
      base = resolved.baseRef;
    } catch (error) {
      return {
        kind: "fetch_failed",
        message: fetchFailure(remote, remoteName, error),
      };
    }
  }

  try {
    const name = previous?.branch ?? request.branchName;
    const reservedBranches =
      name === undefined
        ? []
        : conflictingBranches(name, request.reservedBranches ?? []);
    const worktree = await machine.worktree({
      projectPath: directory.path,
      projectId: directory.id,
      number: request.number,
      ...(request.branchName !== undefined
        ? { branchName: request.branchName }
        : {}),
      ...(reservedBranches.length > 0 ? { reservedBranches } : {}),
      ...(!remote && request.baseTaskNumber !== undefined
        ? { baseTaskNumber: request.baseTaskNumber }
        : {}),
      base,
      defaultBranch,
      ...(checkout ? { remoteName } : {}),
      known: previous?.branch ?? null,
      primary: request.primary,
      place: previous?.path ?? null,
    });
    return { kind: "ready", worktree, base };
  } catch (error) {
    return { kind: "worktree_failed", error };
  }
}
