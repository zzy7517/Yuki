import { isAbsolute } from "node:path";
import {
  type GitRunner,
  depsRoot,
  createLayerGuard,
  captureSnapshot,
  verifyAndRestoreIfMutated,
  isWorkspaceSnapshot,
  checkpointWorkspace,
  layerGuide,
  manageLayer,
  parseLayerPackages,
  setLayerMaxWorkspaces,
  unmountLayer,
  inspectWorktree,
  worktreeInventory,
  listWorktrees,
  prepareDeps,
  prepareWorktree,
  removeDeadWorktree,
  takeAwayWorktree,
  WorktreeFailure,
} from "@yuki/reposcan";
import {
  ErrorCode,
  type ParamsOf,
  type ReplyOf,
  type WorktreeMethod,
} from "@yuki/remote-protocol";
import { badRequest, Refused } from "./errors";
import {
  directory,
  rpcGroup,
  type Call,
  type Handling,
  type Transport,
} from "./rpc";

export interface WorktreeDeps {
  readonly git: GitRunner;
  readonly root: string;
  readonly warn: (message: string) => void;
}

/** A directory the call may name: absent is undefined, and anything else is the directory's own complaint. */
function maybeDirectory(raw: unknown, name: string): string | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  return directory(raw, name);
}

/** A switch the call may set: absent is false. */
const flag = (raw: unknown): boolean => raw === true;

function handle<M extends WorktreeMethod>(
  run: (params: ParamsOf<M>) => Promise<ReplyOf<M>>,
): (call: Call<M>) => Promise<void> {
  return async ({ params, reply }) => {
    try {
      reply(await run(params));
    } catch (error) {
      if (error instanceof WorktreeFailure) {
        throw new Refused(ErrorCode.runtime_error, error.message, {
          code: "worktree_failed",
          said: error.said,
        });
      }
      throw error;
    }
  };
}

export function worktreeHandlers(
  transport: Transport,
  { git, root, warn }: WorktreeDeps,
): Record<WorktreeMethod, Handling> {
  const layerGuard = createLayerGuard();
  const rootOf = (requested: unknown): string =>
    typeof requested === "string" && isAbsolute(requested) ? requested : root;

  return rpcGroup<WorktreeMethod>(transport, {
    "worktree.create": handle(async (params) => {
      const projectPath = directory(params.projectPath, "projectPath");
      const projectId = String(params.projectId ?? "");
      const made = await prepareWorktree(git, {
        projectPath,
        projectId,
        number: Number(params.number),
        ...(typeof params.branchName === "string"
          ? { branchName: params.branchName }
          : {}),
        ...(Array.isArray(params.reservedBranches) &&
        params.reservedBranches.every((name) => typeof name === "string")
          ? { reservedBranches: params.reservedBranches }
          : {}),
        ...(typeof params.baseTaskNumber === "number" &&
        Number.isSafeInteger(params.baseTaskNumber) &&
        params.baseTaskNumber > 0
          ? { baseTaskNumber: params.baseTaskNumber }
          : {}),
        root: rootOf(params.root),
        ...(params.base === undefined || params.base === null
          ? {}
          : { base: String(params.base) }),
        ...(typeof params.remoteName === "string"
          ? { remoteName: params.remoteName }
          : {}),
        ...(params.defaultBranch === undefined || params.defaultBranch === null
          ? {}
          : { defaultBranch: String(params.defaultBranch) }),
        ...(params.known === undefined || params.known === null
          ? {}
          : { known: String(params.known) }),
        ...(params.primary === false ? { primary: false } : {}),
        ...(typeof params.place === "string" && params.place !== ""
          ? { place: params.place }
          : {}),
      });
      // A dependency install failure is logged and leaves installation to the executor.
      await prepareDeps({
        projectPath,
        worktreePath: made.cwd,
        cacheRoot: depsRoot(root),
        projectId,
        warn,
      });
      return made;
    }),
    "worktree.remove": handle(async (params) => {
      const taken = await takeAwayWorktree(git, {
        projectPath: maybeDirectory(params.projectPath, "projectPath"),
        path: directory(params.path, "path"),
        ...(params.branch === undefined || params.branch === null
          ? {}
          : { branch: String(params.branch) }),
        ...(params.base === undefined || params.base === null
          ? {}
          : { base: String(params.base) }),
        discardChanges: flag(params.discardChanges),
        deleteBranch: flag(params.deleteBranch),
        keepIgnoredFiles: flag(params.keepIgnoredFiles),
      });
      if (taken.result === "kept" && taken.why === "ignored-files") {
        return { result: "kept", why: "ignored-files" };
      }
      // Return branch details only for a requested deletion.
      return taken.result === "removed" && params.deleteBranch === true
        ? taken
        : { result: taken.result };
    }),
    "worktree.layerGuide": handle(async (params) => {
      return layerGuide(root, parseLayerPackages(params.packages), layerGuard);
    }),
    "worktree.layerfs": handle(async (params) => {
      const action: unknown = params.action;
      if (action !== "status" && action !== "install" && action !== "disable") {
        throw badRequest("Unknown LayerFS action");
      }
      return manageLayer(
        root,
        action,
        parseLayerPackages(params.packages),
        undefined,
        undefined,
        layerGuard,
      );
    }),
    "worktree.captureSnapshot": handle(async (params) => {
      return captureSnapshot(directory(params.path, "path"), root);
    }),
    "worktree.verifySnapshot": handle(async (params) => {
      if (!isWorkspaceSnapshot(params.snapshot)) {
        throw badRequest("Invalid workspace snapshot");
      }
      return {
        mutated: await verifyAndRestoreIfMutated(
          directory(params.path, "path"),
          params.snapshot,
          root,
        ),
      };
    }),
    "worktree.layerLimit": handle(async (params) => {
      const maxWorkspaces = params.maxWorkspaces;
      if (
        typeof maxWorkspaces !== "number" ||
        !Number.isInteger(maxWorkspaces)
      ) {
        throw badRequest("maxWorkspaces must be an integer");
      }
      return setLayerMaxWorkspaces(root, maxWorkspaces);
    }),
    "worktree.unmountLayer": handle(async (params) => {
      return unmountLayer(directory(params.path, "path"), rootOf(params.root));
    }),
    "worktree.checkpoint": handle(async (params) => {
      const saved = await checkpointWorkspace(
        directory(params.path, "path"),
        root,
      );
      return { saved };
    }),
    "worktree.list": handle(async (params) => {
      return {
        worktrees: await listWorktrees(
          git,
          directory(params.projectPath, "projectPath"),
          rootOf(params.root),
        ),
      };
    }),
    "worktree.inspect": handle(async (params) => {
      return inspectWorktree(git, {
        path: directory(params.path, "path"),
        projectPath: maybeDirectory(params.projectPath, "projectPath"),
        ...(params.base === undefined || params.base === null
          ? {}
          : { base: String(params.base) }),
      });
    }),
    "worktree.leftovers": handle(async (params) => {
      return worktreeInventory(
        rootOf(params.root),
        Array.isArray(params.claimed)
          ? params.claimed.filter(
              (one): one is string => typeof one === "string",
            )
          : [],
      );
    }),
    "worktree.removeDead": handle(async (params) => {
      const path = directory(params.path, "path");
      const read = await inspectWorktree(git, { path });
      if (read.state !== "unreadable") {
        throw badRequest(
          read.state === "missing"
            ? "there is no such directory"
            : "git reads this worktree: it is not removed as plain files",
        );
      }
      await removeDeadWorktree(rootOf(params.root), path);
      return { removed: true };
    }),
  });
}
