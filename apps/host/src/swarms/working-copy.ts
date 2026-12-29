/**
 * Swarm working copies (`inherit` / `share` / `branch`) across local and SSH machines,
 * built on Setsuna's unified `MachineOf` abstraction (`apps/host/src/machine-work.ts`).
 */
import type {
  MachinePlaceOp,
  MachinePlaceResults,
  SwarmWorkspaceStrategy,
} from "@yuki/client-contracts";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, normalize, posix, resolve, sep, win32 } from "node:path";
import type { BloodTasksClient } from "../tasks/blood-tasks-client";
import type { Machine } from "../machine-work";
import { SwarmError, type SwarmWorkingCopyResult } from "./types";

export type { SwarmWorkspaceStrategy } from "@yuki/client-contracts";
export type { SwarmWorkingCopyResult } from "./types";

/** Timeout for lightweight Git repository discovery probes (`rev-parse`, `symbolic-ref`). */
export const SWARM_GIT_PROBE_TIMEOUT_MS = 15_000;

/** Timeout for working copy creation and removal commands (`worktree`, `clone`, `checkout`). */
export const SWARM_GIT_CREATE_TIMEOUT_MS = 120_000;

export type SwarmWorkingCopyErrorCode =
  | "no_cwd"
  | "not_a_repo"
  | "bad_workspace"
  | "git_failed";

/** Refusal thrown when a swarm working copy cannot be validated or created. */
export class SwarmWorkingCopyError extends SwarmError {
  override readonly code: SwarmWorkingCopyErrorCode;

  constructor(
    status: number,
    code: SwarmWorkingCopyErrorCode,
    message: string,
    params?: Record<string, string | number>,
  ) {
    super(status, code, message, params);
    this.name = "SwarmWorkingCopyError";
    this.code = code;
  }
}

/** Optional hook to customize a generated branch name (e.g. adding a configured prefix). */
export type SwarmBranchPrefixHook = (
  repoRoot: string,
  generated: string,
) => string;

/** Narrow slice of `Machine` required to prepare and roll back swarm working copies. */
export interface SwarmWorkingCopyMachine {
  readonly rules: Machine["rules"];
  readonly place: (
    op: Extract<MachinePlaceOp, { op: "mkdir" }>,
  ) => Promise<MachinePlaceResults["mkdir"]>;
  readonly git: Machine["git"];
  readonly discard: Machine["discard"];
  readonly directoryIdentity?: Machine["directoryIdentity"];
}

/** Resolves a machine ID to its working-copy operations (`MachineOf` satisfies this directly). */
export type SwarmWorkingCopyMachineOf = (
  machineId: string,
) => SwarmWorkingCopyMachine;

export interface PrepareSwarmWorkingCopyInput {
  readonly swarmId: string;
  readonly memberName: string;
  readonly machineId: string;
  readonly baseCwd: string;
  readonly workspace: string;
  readonly branchPrefix?: SwarmBranchPrefixHook | undefined;
}

export interface PrepareSwarmWorkingCopyDeps {
  readonly bloodTasks?:
    | Pick<BloodTasksClient, "swarmReadDirIdentity">
    | undefined;
  readonly dataDir: string;
  readonly primaryMachineId: string;
  readonly machineOf: SwarmWorkingCopyMachineOf;
  readonly branchPrefix?: SwarmBranchPrefixHook | undefined;
}

/** Type guard for the three supported Swarm working copy strategies. */
export function isSwarmWorkspaceStrategy(
  value: string,
): value is SwarmWorkspaceStrategy {
  return value === "inherit" || value === "share" || value === "branch";
}

/** Compute the short prompt label and generated unique branch name for a swarm member. */
export function swarmBranchNames(
  swarmId: string,
  memberName: string,
): { readonly short: string; readonly generated: string } {
  const short = `swarm/${memberName}`;
  const suffix = swarmId.slice(3, Math.min(9, swarmId.length));
  return {
    short,
    generated: `${short}-${suffix}`,
  };
}

/** Compute the branch name shown in a worker's prompt (`short` for default, verbatim for custom). */
export function swarmPromptBranch(
  actual: string,
  swarmId: string,
  memberName: string,
): string {
  const { short, generated } = swarmBranchNames(swarmId, memberName);
  return actual === "" || actual === generated ? short : actual;
}

function isSafePathSegment(value: string): boolean {
  return (
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0")
  );
}

function normalizeGitRoot(raw: string, flavor: "posix" | "win32"): string {
  const trimmed = raw.replace(/[\r\n]+$/u, "");
  return flavor === "win32" ? trimmed.replaceAll("/", "\\") : trimmed;
}

function normalizeComparablePath(
  raw: string,
  flavor: "posix" | "win32",
): string {
  const trimmed = raw.replace(/[\r\n]+$/u, "");
  if (flavor === "win32") {
    const normalized = win32.normalize(trimmed.replaceAll("/", "\\"));
    const stripped =
      normalized.length > 3 && normalized.endsWith("\\")
        ? normalized.replace(/\\+$/u, "")
        : normalized;
    return stripped.toLowerCase();
  }
  const normalized = posix.normalize(trimmed);
  return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}

async function canonicalizeComparablePath(
  raw: string,
  isPrimary: boolean,
  flavor: "posix" | "win32",
): Promise<string> {
  const normalizedInput = normalizeGitRoot(raw, flavor);
  if (!isPrimary) {
    return normalizeComparablePath(normalizedInput, "posix");
  }
  const resolved = resolve(normalizedInput);
  try {
    const real = await realpath(resolved);
    return normalizeComparablePath(real, flavor);
  } catch {
    return normalizeComparablePath(normalize(resolved), flavor);
  }
}

function parseRepoPrefix(raw: string): string[] {
  const stripped = raw.replace(/[\r\n]+$/u, "").replace(/\/+$/u, "");
  if (stripped === "" || stripped === ".") {
    return [];
  }
  return stripped
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAlreadyExistsError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  if ("code" in error && (error.code === "EEXIST" || error.code === "exists")) {
    return true;
  }
  if (
    "failure" in error &&
    typeof error.failure === "object" &&
    error.failure !== null &&
    "code" in error.failure &&
    error.failure.code === "exists"
  ) {
    return true;
  }
  if (
    "problem" in error &&
    typeof error.problem === "object" &&
    error.problem !== null &&
    "code" in error.problem &&
    error.problem.code === "exists"
  ) {
    return true;
  }
  return false;
}

async function bestEffortDiscard(
  machine: SwarmWorkingCopyMachine,
  path: string,
): Promise<void> {
  try {
    await machine.discard(path);
  } catch {
    // Best-effort cleanup of a newly created clone.
  }
}

async function ensureRemoteDirSegments(
  machine: SwarmWorkingCopyMachine,
  baseDir: string,
  segments: readonly string[],
): Promise<string> {
  let current = posix.normalize(baseDir);
  for (const segment of segments) {
    try {
      await machine.place({ op: "mkdir", parent: current, name: segment });
    } catch (error: unknown) {
      if (!isAlreadyExistsError(error)) {
        throw new SwarmWorkingCopyError(
          400,
          "git_failed",
          `failed to create remote working copy directory ${posix.join(current, segment)}: ${errorMessage(error)}`,
        );
      }
    }
    current = posix.join(current, segment);
  }
  return current;
}

/**
 * Prepare a swarm worker's working copy on the target machine (`primary` or remote SSH).
 *
 * - `inherit`: returns `{ cwd: baseCwd }` directly without touching git or disk.
 * - `share`: creates (or reuses) a Git worktree on a member branch preserving relative subdirs.
 * - `branch`: creates (or reuses) an independent local Git clone (`--no-hardlinks`) on a member
 *   branch preserving relative subdirs.
 *
 * A `cleanup` callback is returned ONLY when this call freshly created the checkout so callers
 * can roll back partial launch failures without deleting pre-existing directories.
 */
export async function prepareSwarmWorkingCopy(
  input: PrepareSwarmWorkingCopyInput,
  deps: PrepareSwarmWorkingCopyDeps,
): Promise<SwarmWorkingCopyResult> {
  if (!isSwarmWorkspaceStrategy(input.workspace)) {
    throw new SwarmWorkingCopyError(
      400,
      "bad_workspace",
      "--workspace is inherit, share or branch",
    );
  }
  const workspace: SwarmWorkspaceStrategy = input.workspace;

  if (workspace === "inherit") {
    return { cwd: input.baseCwd };
  }

  const baseCwd = input.baseCwd.trim();
  if (baseCwd === "") {
    throw new SwarmWorkingCopyError(
      400,
      "no_cwd",
      "a separate working copy needs a folder; the coordinator has none",
    );
  }

  if (
    !isSafePathSegment(input.swarmId) ||
    !isSafePathSegment(input.memberName)
  ) {
    throw new SwarmWorkingCopyError(
      400,
      "git_failed",
      "swarmId and memberName must be valid single directory names",
    );
  }

  const isPrimary = input.machineId === deps.primaryMachineId;
  const machine = deps.machineOf(input.machineId);

  const topReply = await machine.git(
    ["rev-parse", "--show-toplevel"],
    baseCwd,
    "swarm repo root",
    SWARM_GIT_PROBE_TIMEOUT_MS,
  );
  if (!topReply.ok) {
    if (topReply.why === "refused") {
      throw new SwarmWorkingCopyError(
        400,
        "not_a_repo",
        `${baseCwd} is not in a git repository, so it has no working copy to share; leave --workspace off`,
      );
    }
    throw new SwarmWorkingCopyError(
      400,
      "git_failed",
      topReply.said !== ""
        ? topReply.said
        : "failed to inspect git repository root",
    );
  }

  const pathFlavor: "posix" | "win32" =
    isPrimary && sep === "\\" ? "win32" : "posix";
  const repoRoot = normalizeGitRoot(topReply.stdout, pathFlavor);
  if (repoRoot === "") {
    throw new SwarmWorkingCopyError(
      400,
      "not_a_repo",
      `${baseCwd} is not in a git repository, so it has no working copy to share; leave --workspace off`,
    );
  }

  const prefixReply = await machine.git(
    ["rev-parse", "--show-prefix"],
    baseCwd,
    "swarm repo prefix",
    SWARM_GIT_PROBE_TIMEOUT_MS,
  );
  if (!prefixReply.ok) {
    if (prefixReply.why === "refused") {
      throw new SwarmWorkingCopyError(
        400,
        "not_a_repo",
        `${baseCwd} is not in a git repository, so it has no working copy to share; leave --workspace off`,
      );
    }
    throw new SwarmWorkingCopyError(
      400,
      "git_failed",
      prefixReply.said !== ""
        ? prefixReply.said
        : "failed to inspect repository subdirectory",
    );
  }
  const relSegments = parseRepoPrefix(prefixReply.stdout);

  let remoteHome = "";
  let workParent = "";
  let dest = "";
  if (isPrimary) {
    workParent = join(deps.dataDir, "swarms", input.swarmId, "work");
    dest = join(workParent, input.memberName);
  } else {
    const rules = await machine.rules();
    remoteHome = rules.home.trim();
    if (remoteHome === "") {
      throw new SwarmWorkingCopyError(
        400,
        "git_failed",
        "remote machine home directory is unavailable",
      );
    }
    workParent = posix.join(
      posix.normalize(remoteHome),
      ".yuki-remote",
      "swarms",
      input.swarmId,
      "work",
    );
    dest = posix.join(workParent, input.memberName);
  }

  let effectiveCwd = dest;
  if (relSegments.length > 0) {
    effectiveCwd = isPrimary
      ? join(dest, ...relSegments)
      : posix.join(dest, ...relSegments);
  }

  // Reuse an existing checkout directory only when it is itself a git work tree root with a valid
  // HEAD, avoiding false positives inside enclosing repositories and supporting detached HEADs.
  const existingTopReply = await machine.git(
    ["rev-parse", "--show-toplevel"],
    dest,
    "swarm existing root",
    SWARM_GIT_PROBE_TIMEOUT_MS,
  );
  if (existingTopReply.ok && existingTopReply.stdout.trim() !== "") {
    const [existingRoot, expectedRoot] = await Promise.all([
      canonicalizeComparablePath(
        existingTopReply.stdout,
        isPrimary,
        pathFlavor,
      ),
      canonicalizeComparablePath(dest, isPrimary, pathFlavor),
    ]);
    if (existingRoot === expectedRoot) {
      const existingHeadReply = await machine.git(
        ["rev-parse", "--verify", "HEAD"],
        dest,
        "swarm existing head",
        SWARM_GIT_PROBE_TIMEOUT_MS,
      );
      if (existingHeadReply.ok) {
        const existingBranchReply = await machine.git(
          ["symbolic-ref", "--short", "HEAD"],
          dest,
          "swarm existing branch",
          SWARM_GIT_PROBE_TIMEOUT_MS,
        );
        const actualBranch = existingBranchReply.ok
          ? existingBranchReply.stdout.trim()
          : "";
        return {
          cwd: effectiveCwd,
          workdir: effectiveCwd,
          ...(actualBranch !== "" ? { branch: actualBranch } : {}),
          promptBranch: swarmPromptBranch(
            actualBranch,
            input.swarmId,
            input.memberName,
          ),
        };
      }
    }
  }

  const { generated } = swarmBranchNames(input.swarmId, input.memberName);
  const branchHook = input.branchPrefix ?? deps.branchPrefix;
  const rawCustomized =
    branchHook !== undefined ? branchHook(repoRoot, generated) : "";
  const branch = rawCustomized !== "" ? rawCustomized : generated;
  if (branch.startsWith("-") || /[\s\0]/u.test(branch)) {
    throw new SwarmWorkingCopyError(
      400,
      "git_failed",
      `invalid swarm branch name: ${branch}`,
    );
  }
  const promptBranch = swarmPromptBranch(
    branch,
    input.swarmId,
    input.memberName,
  );

  if (isPrimary) {
    try {
      await mkdir(workParent, { recursive: true });
    } catch (error: unknown) {
      throw new SwarmWorkingCopyError(
        400,
        "git_failed",
        `failed to create working copy parent directory ${workParent}: ${errorMessage(error)}`,
      );
    }
  } else {
    await ensureRemoteDirSegments(machine, remoteHome, [
      ".yuki-remote",
      "swarms",
      input.swarmId,
      "work",
    ]);
  }

  // Git accepts an existing empty directory. Reserve it ourselves so an unrelated
  // directory at the same path never becomes ours just because a command failed.
  const identity = async (): Promise<string | null> => {
    if (!isPrimary) {
      return machine.directoryIdentity?.(dest) ?? null;
    }
    if (deps.bloodTasks !== undefined) {
      const info = await deps.bloodTasks.swarmReadDirIdentity(dest);
      return info?.key ?? null;
    }
    const info = await lstat(dest, { bigint: true });
    return info.isDirectory() ? `${info.dev}:${info.ino}` : null;
  };
  const reserve = async (): Promise<() => Promise<boolean>> => {
    try {
      await machine.place({
        op: "mkdir",
        parent: workParent,
        name: input.memberName,
      });
      const owned = await identity();
      if (owned === null) {
        throw new Error("Cannot verify working copy directory");
      }
      return async () => (await identity().catch(() => null)) === owned;
    } catch (error) {
      throw new SwarmWorkingCopyError(400, "git_failed", errorMessage(error));
    }
  };

  if (workspace === "share") {
    const stillOwned = await reserve();
    const addReply = await machine.git(
      ["worktree", "add", "-b", branch, "--", dest, "HEAD"],
      repoRoot,
      "swarm worktree add",
      SWARM_GIT_CREATE_TIMEOUT_MS,
    );
    if (!addReply.ok) {
      if (await stillOwned()) {
        await bestEffortDiscard(machine, dest);
      }
      throw new SwarmWorkingCopyError(
        400,
        "git_failed",
        addReply.said !== "" ? addReply.said : "failed to create git worktree",
      );
    }
    const cleanup = async (): Promise<void> => {
      if (!(await stillOwned())) {
        return;
      }
      try {
        const removed = await machine.git(
          ["worktree", "remove", "--force", "--", dest],
          repoRoot,
          "swarm worktree remove",
          SWARM_GIT_CREATE_TIMEOUT_MS,
        );
        if (!removed.ok) {
          return;
        }
      } catch {
        return;
      }
      try {
        await machine.git(
          ["branch", "-D", "--", branch],
          repoRoot,
          "swarm worktree branch delete",
          SWARM_GIT_CREATE_TIMEOUT_MS,
        );
      } catch {
        // Best-effort rollback of the freshly created worktree branch.
      }
    };
    return {
      cwd: effectiveCwd,
      workdir: effectiveCwd,
      branch,
      promptBranch,
      cleanup,
    };
  }

  // `workspace === "branch"`: independent local clone without hardlinks + new branch
  // pinned to `repoRoot`'s exact HEAD commit (critical when `repoRoot` is a linked task
  // git worktree whose branch differs from the main checkout's HEAD).
  const headReply = await machine.git(
    ["rev-parse", "--verify", "HEAD"],
    repoRoot,
    "swarm repo head",
    SWARM_GIT_PROBE_TIMEOUT_MS,
  );
  if (!headReply.ok) {
    throw new SwarmWorkingCopyError(
      400,
      "git_failed",
      headReply.said !== ""
        ? headReply.said
        : "failed to resolve HEAD commit for working copy",
    );
  }
  const headSha = headReply.stdout.trim();
  if (headSha === "") {
    throw new SwarmWorkingCopyError(
      400,
      "git_failed",
      "failed to resolve HEAD commit for working copy",
    );
  }

  const stillOwned = await reserve();
  const cleanup = async (): Promise<void> => {
    if (await stillOwned()) {
      await bestEffortDiscard(machine, dest);
    }
  };
  const cloneReply = await machine.git(
    ["clone", "--local", "--no-hardlinks", "--", repoRoot, dest],
    workParent,
    "swarm clone",
    SWARM_GIT_CREATE_TIMEOUT_MS,
  );
  if (!cloneReply.ok) {
    await cleanup();
    throw new SwarmWorkingCopyError(
      400,
      "git_failed",
      cloneReply.said !== "" ? cloneReply.said : "failed to clone repository",
    );
  }

  const checkoutReply = await machine.git(
    ["checkout", "-b", branch, headSha],
    dest,
    "swarm checkout",
    SWARM_GIT_CREATE_TIMEOUT_MS,
  );
  if (!checkoutReply.ok) {
    await cleanup();
    throw new SwarmWorkingCopyError(
      400,
      "git_failed",
      checkoutReply.said !== ""
        ? checkoutReply.said
        : `failed to create branch "${branch}"`,
    );
  }

  return {
    cwd: effectiveCwd,
    workdir: effectiveCwd,
    branch,
    promptBranch,
    cleanup,
  };
}
