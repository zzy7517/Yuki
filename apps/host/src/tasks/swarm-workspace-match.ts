import { realpathSync } from "node:fs";
import path from "node:path";
import type { PathFlavor } from "@yuki/client-contracts";
import type { MachineOf } from "../machine-work";
import { isPathWithin } from "../swarms/store";

const SWARM_GIT_MATCH_TIMEOUT_MS = 5000;

interface MatchDirectory {
  readonly id: string;
  readonly machineId: string;
  readonly path: string;
}

interface MatchTaskWorkspace {
  readonly directoryId: string;
  readonly path: string | null;
}

function tryRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

function comparablePath(target: string, isPrimary: boolean): string {
  return isPrimary ? tryRealpath(target) : target;
}

/**
 * Find the project directory in `directories` that owns `candidatePath` (either directly via
 * project checkout path or via one of the task's allocated worktree paths). Prefers the longest
 * matching root so nested directories resolve accurately.
 */
function matchPathToDirectoryId(
  candidatePath: string,
  directories: readonly MatchDirectory[],
  taskWorkspaces: readonly MatchTaskWorkspace[],
  isPrimary: boolean,
  flavor: PathFlavor,
): string | undefined {
  const trimmed = candidatePath.trim();
  if (trimmed === "") {
    return undefined;
  }
  const allowedIds = new Set(directories.map((dir) => dir.id));
  const candidate = comparablePath(trimmed, isPrimary);
  let bestId: string | undefined = undefined;
  let bestLen = -1;
  const consider = (directoryId: string, rootPath: string | null): void => {
    if (
      !allowedIds.has(directoryId) ||
      rootPath === null ||
      rootPath.trim() === ""
    ) {
      return;
    }
    const root = comparablePath(rootPath.trim(), isPrimary);
    if (isPathWithin(candidate, root, flavor) && root.length > bestLen) {
      bestId = directoryId;
      bestLen = root.length;
    }
  };
  for (const dir of directories) {
    consider(dir.id, dir.path);
  }
  for (const ws of taskWorkspaces) {
    consider(ws.directoryId, ws.path);
  }
  return bestId;
}

async function resolveGitCommonDirRoot(
  machine: ReturnType<MachineOf>,
  swarmCwd: string,
  isPrimary: boolean,
  pathMod: path.PlatformPath,
): Promise<string | undefined> {
  try {
    const commonReply = await machine.git(
      ["rev-parse", "--git-common-dir"],
      swarmCwd,
      "swarm workspace common dir",
      SWARM_GIT_MATCH_TIMEOUT_MS,
    );
    if (!commonReply.ok) {
      return undefined;
    }
    const rawCommon = commonReply.stdout.trim();
    if (rawCommon === "") {
      return undefined;
    }
    const resolvedCommon = pathMod.resolve(swarmCwd, rawCommon);
    const ownGitDir = pathMod.resolve(swarmCwd, ".git");
    if (
      comparablePath(resolvedCommon, isPrimary) ===
      comparablePath(ownGitDir, isPrimary)
    ) {
      return undefined;
    }
    return pathMod.dirname(resolvedCommon);
  } catch {
    return undefined;
  }
}

async function resolveGitOriginUrl(
  machine: ReturnType<MachineOf>,
  swarmCwd: string,
): Promise<string | undefined> {
  try {
    const originReply = await machine.git(
      ["config", "--get", "remote.origin.url"],
      swarmCwd,
      "swarm workspace origin",
      SWARM_GIT_MATCH_TIMEOUT_MS,
    );
    if (!originReply.ok) {
      return undefined;
    }
    const rawOrigin = originReply.stdout.trim();
    return rawOrigin === "" ? undefined : rawOrigin;
  } catch {
    return undefined;
  }
}

/**
 * Resolve which project directory in `directories` owns a Swarm worker's checkout (`cwd`).
 *
 * 1. Direct path containment against each project directory and owning task's worktree paths
 *    (handles `inherit` in a project dir, subdir, or task worktree with zero subprocesses).
 * 2. For `share` worktrees (`git rev-parse --git-common-dir`) and `branch` clones
 *    (`git config --get remote.origin.url`), inspect git metadata on the target machine to map
 *    back to the originating project directory or task worktree.
 */
export async function matchSwarmDirectoryId(input: {
  readonly swarmCwd: string;
  readonly directories: readonly MatchDirectory[];
  readonly taskWorkspaces: readonly MatchTaskWorkspace[];
  readonly primaryId: string;
  readonly machineOf: MachineOf;
}): Promise<string | undefined> {
  if (input.directories.length === 0) {
    return undefined;
  }
  const firstDir = input.directories[0];
  if (firstDir === undefined) {
    return undefined;
  }
  if (input.directories.length === 1) {
    return firstDir.id;
  }
  const isPrimary = firstDir.machineId === input.primaryId;
  const flavor: PathFlavor = isPrimary && path.sep === "\\" ? "win32" : "posix";
  const match = (candidate: string): string | undefined =>
    matchPathToDirectoryId(
      candidate,
      input.directories,
      input.taskWorkspaces,
      isPrimary,
      flavor,
    );
  const direct = match(input.swarmCwd);
  if (direct !== undefined) {
    return direct;
  }

  const machine = input.machineOf(firstDir.machineId);
  const pathMod = flavor === "win32" ? path.win32 : path.posix;

  const commonRoot = await resolveGitCommonDirRoot(
    machine,
    input.swarmCwd,
    isPrimary,
    pathMod,
  );
  if (commonRoot !== undefined) {
    const fromCommon = match(commonRoot);
    if (fromCommon !== undefined) {
      return fromCommon;
    }
  }

  const originUrl = await resolveGitOriginUrl(machine, input.swarmCwd);
  return originUrl === undefined ? undefined : match(originUrl);
}
