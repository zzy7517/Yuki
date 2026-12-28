import type { ProjectRecord, DirectoryRecord } from "./project-records";
import { Refusal } from "@yuki/host-core/wire";
import type { Repository } from "./git";
import {
  type RustAccelerationMode,
  RUST_ACCELERATION_MODES,
} from "@yuki/client-contracts";
import { isValidBranchRef, taskNumberFromBranch } from "@yuki/reposcan";

/**
 * A key to compare a path on an SSH host by, by the host's own rules and not this machine's
 * (`compareKey`, orca's for this machine, goes by the shape of a path and knows nothing of the
 * host it is on): a POSIX path, without a trailing slash but a root's, its case folded only
 * when the host's system is macOS's, where a file system usually folds it. A host that has not
 * said what it is, or said something else, is read as case-sensitive.
 */
export function remoteKey(raw: string, os: string | null | undefined): string {
  const value = raw.normalize("NFC");
  const path = value === "/" ? value : value.replace(/\/+$/u, "");
  return os === "darwin" ? path.toLowerCase() : path;
}

/** Unified primary working directory of a project across `local` and `git` modes. */
export function effectivePrimaryOf(
  project:
    | Pick<ProjectRecord, "mode" | "directories" | "primary" | "checkouts">
    | undefined,
  machineId?: string | null,
): DirectoryRecord | undefined {
  if (project === undefined) {
    return undefined;
  }
  if (project.mode !== "git") {
    const dirs = project.directories;
    if (machineId === undefined || machineId === null) {
      return project.primary ?? dirs[0];
    }
    return dirs.find((one) => one.machineId === machineId);
  }
  const checkouts = project.checkouts;
  if (machineId !== undefined && machineId !== null) {
    return checkouts.find((one) => one.machineId === machineId)?.directory;
  }
  return checkouts[0]?.directory;
}

/**
 * An agent that runs on another machine than the project does: refused, in a sentence a page
 * shows (`agent_other_machine`, the third phase). Whoever is to work in a project is to run on
 * the machine it is on, as the worktree of its tasks and the sessions of its conversations are there.
 */
export const agentOtherMachine = (
  agent: { id: string; name: string },
  machineId: string | null,
): Refusal =>
  new Refusal(
    "agent_other_machine",
    `${agent.name} runs on another machine than this project does: whoever is to work in a project is to run on the machine it is on.`,
    {
      agentId: agent.id,
      ...(machineId !== null && machineId !== "" ? { machineId } : {}),
    },
  );

/**
 * A directory of another machine than the project's: refused, in a sentence a page shows
 * (`directory_other_machine`). A project's directories are all on its own machine, since one
 * member's session has one directory to start in and a task of the project makes its worktrees
 * there.
 */
export const directoryOtherMachine = (
  directory: { id: string; path: string },
  machineId: string | null,
): Refusal =>
  new Refusal(
    "directory_other_machine",
    `${directory.path} is on another machine than this project: a project's directories are all to be on one machine.`,
    {
      directoryId: directory.id,
      ...(machineId !== null && machineId !== "" ? { machineId } : {}),
    },
  );

export const machineCheckoutMissing = (
  project: { id: string; name: string },
  machineId: string,
  missingRepoIds: readonly string[],
): Refusal =>
  new Refusal(
    "machine_checkout_missing",
    `${project.name} does not have a bound checkout on that machine yet. Bind an existing directory or clone the repository there first.`,
    {
      projectId: project.id,
      machineId,
      missingRepoIds: missingRepoIds.join(","),
    },
  );

/**
 * What is kept of what git said. Asked, its word is kept. Not asked (there is no git to run),
 * a repository its markers vouch for is kept as one; nothing is kept of the rest, and it is
 * asked again when the host starts.
 */
export const keptOf = (found: Repository): boolean | null =>
  found.asked || found.repository ? found.repository : null;

export function isRustAccelerationMode(
  value: string,
): value is RustAccelerationMode {
  return RUST_ACCELERATION_MODES.some((mode) => mode === value);
}

export function requireEditable(project: ProjectRecord): void {
  if (project.kind === "agent_home") {
    throw new Refusal("not_your_home", "An agent's home directory is private");
  }
}

export function validateBranch(
  branch: string | null | undefined,
): string | null {
  if (branch === undefined || branch === null) {
    return null;
  }
  const trimmed = branch.trim();
  if (trimmed === "") {
    return null;
  }
  if (
    !isValidBranchRef(trimmed) ||
    trimmed === "HEAD" ||
    taskNumberFromBranch(trimmed) !== undefined
  ) {
    throw new Refusal("invalid_branch", "Enter a valid Git branch name.");
  }
  return trimmed;
}
